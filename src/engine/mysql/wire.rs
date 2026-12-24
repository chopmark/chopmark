// Chopmark's MySQL client (PLAN 6.11): the wire protocol, only the subset
// Chopmark needs, and a refusal for everything else.
//
// What it speaks: the connection phase (Handshake v10, SSLRequest,
// HandshakeResponse41, caching_sha2_password: auth.rs), COM_QUERY with text
// results, COM_PING and COM_QUIT. Nothing else is ever sent: no prepared
// statements (their binary results would make Chopmark render values itself),
// no COM_SET_OPTION (which could turn multi-statements on), no COM_CHANGE_USER,
// no COM_RESET_CONNECTION.
//
// How values stay the server's (PLAN 6.2, row 1): a cell is the bytes the
// server sent for it, `Option<Vec<u8>>`, None only for NULL (0xFB) and Some of
// an empty vector for the empty string. Nothing here turns bytes into text,
// numbers or dates. Each column comes with its type, flags, decimals and
// collation id (63 means binary), as the server described it.
//
// What the server sends is checked before it is kept:
//   - every packet's sequence id must be the next one; anything else ends the
//     connection;
//   - a packet's length is read from its 3-byte header and checked against the
//     budget before its body is read; packets of 0xFFFFFF bytes are joined with
//     the next, and the running total is checked at each header, so a 16 MiB
//     chain cannot grow past the budget;
//   - every packet is parsed whole: a length-encoded length that runs past the
//     packet, a field missing, or bytes left over end the connection;
//   - a result's column count, its rows, each row's size and the result's size
//     are held to the caller's budgets while they arrive (Stop: close at once;
//     Cut: read on and keep nothing more);
//   - a LOCAL INFILE request (0xFB) ends the connection with nothing sent; the
//     client never sets CLIENT_LOCAL_FILES, so a real server never asks;
//   - multi-statements and multi-results are never asked for; a reply that says
//     more results follow (SERVER_MORE_RESULTS_EXISTS) ends the connection;
//   - bytes that follow the end of a reply end the connection.
// A conversation that went wrong is never continued: the socket is dropped.
//
// One command at a time (audit M1-2): a connection carries "a command is in
// flight" from before the first byte of a command is written until its reply
// has been read whole. A call whose future was dropped leaves the flag set, and
// the next call on that connection closes it and fails: no reply is ever taken
// for another command's. Between commands, a non-blocking read checks that the
// server sent nothing unasked (audit M1-7); anything ends the connection.
//
// Transactions (PLAN 6.2 rows 29 and 31; audit M1-1, M1-4): the client keeps
// what the server's status flags say. `start_transaction` refuses unless the
// server says autocommit is on and no transaction is open; from then on every
// reply must show the transaction open, autocommit on, and read only exactly
// when it was started so; any surprise closes the connection
// (`TransactionEnded`). An ERR inside the transaction leaves it in doubt (MySQL
// may have rolled the whole of it back, as after a deadlock, or committed
// earlier work implicitly before a statement failed); the next reply with the
// right flags, or a `DO 0` the client sends itself, settles that. `commit`
// sends COMMIT only for a transaction every reply showed open with nothing
// failed, and it consumes the connection. `commit` and `rollback` answer with a
// `TxOutcome` whose three values say exactly what the caller may conclude:
// Committed, NotCommitted (certain), or Unknown (recovery decides).
//
// Cancel (PLAN 6.4): `KILL QUERY <id>` or `KILL CONNECTION <id>` from a new
// connection of the same account, which may kill its own threads without any
// privilege. The id is the one the handshake gave, confirmed with
// CONNECTION_ID() right after the login (the handshake carries 32 bits).
//
// TLS (audit M1-3): the client builds its own configuration (tls.rs) and takes
// none from outside.

use super::auth::{self, Channel, Handshake, Login, LoginError, LoginPath, Step};
use super::tls::VerifiedTls;
use super::url::{MySqlUrl, Place, Secret, TlsCheck, TlsMode, fixed_address, wipe};
use bytes::{Buf, BytesMut};
use std::fmt;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

/// The largest physical packet; a payload this long continues in the next packet.
pub const MAX_PHYSICAL: usize = 0x00FF_FFFF;
/// The default for the largest logical packet (one row, or one reply) Chopmark reads:
/// MySQL's own default max_allowed_packet.
pub const DEFAULT_MAX_PACKET: usize = 64 * 1024 * 1024;
/// The largest column definition accepted. MySQL's names are at most 256 characters.
pub const MAX_COLUMN_DEFINITION: usize = 64 * 1024;
/// How much of an error message is kept.
pub const ERROR_KEEP: usize = 64 * 1024;
/// The largest reply to COMMIT accepted (an OK is 7 bytes; an ERR is cut to ERROR_KEEP).
pub const MAX_COMMIT_REPLY: usize = ERROR_KEEP + 1024;
/// What every row counts against the byte budgets beyond its cells: its slot in the
/// result, twice over for the result's growth (audit M1-6).
pub const ROW_COST: u64 = 2 * std::mem::size_of::<Vec<Cell>>() as u64;
/// What every cell counts beyond its value's bytes: the cell itself, NULL included.
pub const CELL_COST: u64 = std::mem::size_of::<Cell>() as u64;
/// The longest a cancelled read's KILL may take, from connecting to the server's answer; past
/// it the agent is told the KILL was not confirmed, and the watch goes on.
pub const KILL_WAIT: Duration = Duration::from_secs(5);
/// How often, in the first two seconds, Chopmark asks whether a killed thread is gone; then
/// 25 times less often, for as long as MySQL lists it (ruling R3-1: no time cap).
const STOP_POLL: Duration = Duration::from_millis(10);
/// The collation id that marks binary data (BINARY, VARBINARY, BLOB, BIT, and any
/// expression of that kind): its bytes need not be text in any character set.
pub const BINARY_COLLATION: u16 = 63;
/// How much is asked of the socket per read.
const READ_CHUNK: usize = 64 * 1024;
/// A read buffer left larger than this after a long packet is given back.
const KEEP_READ_BUFFER: usize = 1024 * 1024;
/// A row packet at least this long is read into a buffer of its own, so that its largest
/// value can keep that buffer instead of being copied.
const OWN_BUFFER: usize = 64 * 1024;

mod command {
    pub const QUIT: u8 = 0x01;
    pub const QUERY: u8 = 0x03;
    pub const PING: u8 = 0x0E;
}

/// Server status flags (MySQL's SERVER_STATUS_flags_enum).
pub mod status {
    pub const IN_TRANS: u16 = 0x0001;
    pub const AUTOCOMMIT: u16 = 0x0002;
    pub const MORE_RESULTS_EXISTS: u16 = 0x0008;
    pub const NO_GOOD_INDEX_USED: u16 = 0x0010;
    pub const NO_INDEX_USED: u16 = 0x0020;
    pub const CURSOR_EXISTS: u16 = 0x0040;
    pub const LAST_ROW_SENT: u16 = 0x0080;
    pub const DB_DROPPED: u16 = 0x0100;
    pub const NO_BACKSLASH_ESCAPES: u16 = 0x0200;
    pub const METADATA_CHANGED: u16 = 0x0400;
    pub const QUERY_WAS_SLOW: u16 = 0x0800;
    pub const PS_OUT_PARAMS: u16 = 0x1000;
    pub const IN_TRANS_READONLY: u16 = 0x2000;
    pub const SESSION_STATE_CHANGED: u16 = 0x4000;
}

/// Column types (MySQL's enum_field_types), as column definitions carry them.
pub mod column_type {
    pub const DECIMAL: u8 = 0;
    pub const TINY: u8 = 1;
    pub const SHORT: u8 = 2;
    pub const LONG: u8 = 3;
    pub const FLOAT: u8 = 4;
    pub const DOUBLE: u8 = 5;
    pub const NULL: u8 = 6;
    pub const TIMESTAMP: u8 = 7;
    pub const LONGLONG: u8 = 8;
    pub const INT24: u8 = 9;
    pub const DATE: u8 = 10;
    pub const TIME: u8 = 11;
    pub const DATETIME: u8 = 12;
    pub const YEAR: u8 = 13;
    pub const NEWDATE: u8 = 14;
    pub const VARCHAR: u8 = 15;
    pub const BIT: u8 = 16;
    pub const TIMESTAMP2: u8 = 17;
    pub const DATETIME2: u8 = 18;
    pub const TIME2: u8 = 19;
    pub const TYPED_ARRAY: u8 = 20;
    pub const VECTOR: u8 = 242;
    pub const INVALID: u8 = 243;
    pub const BOOL: u8 = 244;
    pub const JSON: u8 = 245;
    pub const NEWDECIMAL: u8 = 246;
    pub const ENUM: u8 = 247;
    pub const SET: u8 = 248;
    pub const TINY_BLOB: u8 = 249;
    pub const MEDIUM_BLOB: u8 = 250;
    pub const LONG_BLOB: u8 = 251;
    pub const BLOB: u8 = 252;
    pub const VAR_STRING: u8 = 253;
    pub const STRING: u8 = 254;
    pub const GEOMETRY: u8 = 255;
}

/// Column flags.
pub mod column_flag {
    pub const NOT_NULL: u16 = 1;
    pub const PRI_KEY: u16 = 2;
    pub const UNIQUE_KEY: u16 = 4;
    pub const MULTIPLE_KEY: u16 = 8;
    pub const BLOB: u16 = 16;
    pub const UNSIGNED: u16 = 32;
    pub const ZEROFILL: u16 = 64;
    pub const BINARY: u16 = 128;
    pub const ENUM: u16 = 256;
    pub const AUTO_INCREMENT: u16 = 512;
    pub const TIMESTAMP: u16 = 1024;
    pub const SET: u16 = 2048;
    pub const NO_DEFAULT_VALUE: u16 = 4096;
    pub const ON_UPDATE_NOW: u16 = 8192;
    pub const NUM: u16 = 32768;
}

// ---- values and packets ------------------------------------------------------

/// A cell: the server's bytes for a value, or NULL. Nothing else, anywhere.
pub type Cell = Option<Vec<u8>>;

/// The size of a row as the byte budgets count it: what it takes in memory, ROW_COST,
/// then CELL_COST and the value's bytes for every cell (audit M1-6).
pub fn row_size(cells: &[Cell]) -> u64 {
    ROW_COST + cells.iter().map(|c| CELL_COST + c.as_ref().map_or(0, |v| v.len() as u64)).sum::<u64>()
}

/// The status flags of an OK packet.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StatusFlags(pub u16);

impl StatusFlags {
    /// A transaction is open (SERVER_STATUS_IN_TRANS).
    pub fn in_transaction(self) -> bool {
        self.0 & status::IN_TRANS != 0
    }
    /// The session is in autocommit mode (SERVER_STATUS_AUTOCOMMIT).
    pub fn autocommit(self) -> bool {
        self.0 & status::AUTOCOMMIT != 0
    }
    /// The open transaction is read only (SERVER_STATUS_IN_TRANS_READONLY).
    pub fn read_only_transaction(self) -> bool {
        self.0 & status::IN_TRANS_READONLY != 0
    }
    /// Another result follows (SERVER_MORE_RESULTS_EXISTS): never accepted.
    pub fn more_results(self) -> bool {
        self.0 & status::MORE_RESULTS_EXISTS != 0
    }
}

/// An OK packet (also the end of a result set, with header 0xFE).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OkPacket {
    /// With CLIENT_FOUND_ROWS (always set), the rows an UPDATE matched.
    pub affected_rows: u64,
    pub last_insert_id: u64,
    pub status: StatusFlags,
    pub warnings: u16,
    /// The human-readable text after the fields ("Rows matched: 1 ..."), as sent.
    pub info: Vec<u8>,
}

/// An ERR packet.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ServerError {
    pub code: u16,
    /// Five characters; "HY000" when the server sent none (only before the login).
    pub sql_state: String,
    /// At most ERROR_KEEP bytes, control characters other than tab and newline replaced.
    pub message: String,
}

impl ServerError {
    /// Errors after which MySQL closes the connection.
    pub fn ends_connection(&self) -> bool {
        // Too many connections, shutdown, aborted or broken network reads and writes,
        // a killed connection or session, the client interaction timeout.
        matches!(self.code, 1040 | 1053 | 1152 | 1153 | 1154 | 1155 | 1156 | 1157 | 1158 | 1159 | 1160 | 1161 | 1927 | 3169 | 4031)
    }
}

impl fmt::Display for ServerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} (MySQL error {}, SQLSTATE {})", self.message, self.code, self.sql_state)
    }
}

/// A column definition (Protocol::ColumnDefinition41). Names are the server's bytes, in
/// character_set_results (utf8mb4 once the adapter has set it).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Column {
    pub schema: Vec<u8>,
    pub table: Vec<u8>,
    pub org_table: Vec<u8>,
    pub name: Vec<u8>,
    pub org_name: Vec<u8>,
    /// The collation id of the column's values (the protocol calls it character_set);
    /// 63 (`BINARY_COLLATION`) means binary.
    pub collation: u16,
    pub length: u32,
    pub column_type: u8,
    pub flags: u16,
    pub decimals: u8,
}

impl Column {
    /// Binary data: its bytes need not be text.
    pub fn is_binary(&self) -> bool {
        self.collation == BINARY_COLLATION
    }
}

/// A result set.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResultSet {
    pub columns: Vec<Column>,
    pub rows: Vec<Vec<Cell>>,
    /// The OK packet that ended it: its status flags and warning count.
    pub end: OkPacket,
    /// True when rows were left out because they did not fit the budget (Cut only).
    pub cut: bool,
}

/// The reply to a query.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Reply {
    /// An OK packet: a statement that returns no rows.
    Done(OkPacket),
    Rows(ResultSet),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WireError {
    /// An ERR packet. After one as the first packet of a reply the connection stays
    /// open (unless `ends_connection`); after one in the middle of a result it is closed.
    Server(ServerError),
    /// The conversation broke: closed, reset, timed out, garbled, out of sequence, or
    /// more than was asked for. The connection is closed.
    Lost(String),
    /// Chopmark refused to send something, or refused what the server offered or asked.
    /// When the server was refused, the connection is closed.
    Refused(String),
    /// More than a budget allows arrived (Stop). The connection is closed.
    TooLarge(String),
    /// An OK said no transaction is open while one Chopmark started should be: something
    /// ended it (an implicit commit, a rollback after a deadlock). The connection is closed.
    TransactionEnded(String),
}

impl WireError {
    /// True when the connection can no longer be used.
    pub fn conversation_lost(&self) -> bool {
        match self {
            WireError::Server(e) => e.ends_connection(),
            WireError::Lost(_) | WireError::TooLarge(_) | WireError::TransactionEnded(_) => true,
            WireError::Refused(_) => false,
        }
    }

    /// The server's error code, for an ERR packet.
    pub fn code(&self) -> Option<u16> {
        match self {
            WireError::Server(e) => Some(e.code),
            _ => None,
        }
    }
}

impl fmt::Display for WireError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            WireError::Server(e) => e.fmt(f),
            WireError::Lost(m) | WireError::Refused(m) | WireError::TooLarge(m) | WireError::TransactionEnded(m) => f.write_str(m),
        }
    }
}

fn lost(e: std::io::Error) -> WireError {
    match e.kind() {
        std::io::ErrorKind::UnexpectedEof => WireError::Lost("The connection to MySQL ended unexpectedly.".into()),
        _ => WireError::Lost(format!("The connection to MySQL was lost: {e}")),
    }
}

/// Characters that do not show, or that change how the text around them shows, by the
/// product's own tables (`unicode_tables::UNSEEN`, which the pages use; design 22.7): every
/// control character (newline and tab included, so that server text cannot start a line of
/// its own), format characters, separators, every space but the plain one, private use, and
/// the blank symbols. Audit M1-8, M3-13.
pub fn hidden(c: char) -> bool {
    c.is_control() || crate::page::unseen_characters(c.encode_utf8(&mut [0; 4])).contains(&c)
}

/// Every character of `text` that `hidden` names, and every Cyrillic or Greek letter of a
/// word that also holds Latin letters (what the pages flag as a look-alike), replaced.
fn shown_safely(text: &str) -> String {
    let mixed = crate::page::mixed_alphabet_letters(text);
    let mut chars = text.chars().peekable();
    let mut out = String::with_capacity(text.len());
    // A letter is replaced only inside a word that mixes alphabets: the pages' own rule,
    // applied word by word so that a word wholly in one alphabet is left as it is.
    let mut word = String::new();
    let flush = |word: &mut String, out: &mut String| {
        let marked = crate::page::mixed_alphabet_letters(word);
        out.extend(word.chars().map(|c| if marked.contains(&c) { '\u{FFFD}' } else { c }));
        word.clear();
    };
    while let Some(c) = chars.next() {
        if hidden(c) {
            flush(&mut word, &mut out);
            out.push('\u{FFFD}');
        } else if !mixed.is_empty() && c.is_alphanumeric() {
            word.push(c);
        } else {
            flush(&mut word, &mut out);
            out.push(c);
        }
    }
    flush(&mut word, &mut out);
    out
}

/// Bytes as text for a message: UTF-8 (invalid sequences replaced), every character that
/// does not show replaced (`hidden`), at most `max_chars` characters.
pub fn printable(bytes: &[u8], max_chars: usize) -> String {
    let text = String::from_utf8_lossy(bytes);
    let cut: String = text.chars().take(max_chars).collect();
    let mut out = shown_safely(&cut);
    if text.chars().nth(max_chars).is_some() {
        out.push('…');
    }
    out
}

/// A server's message: UTF-8 (invalid sequences replaced), every character that does not
/// show replaced (newlines too), cut to ERROR_KEEP bytes.
fn message_text(bytes: &[u8]) -> String {
    let cut = bytes.len() > ERROR_KEEP;
    let text = String::from_utf8_lossy(&bytes[..bytes.len().min(ERROR_KEEP)]);
    let mut out = shown_safely(&text);
    if cut {
        out.push_str(&format!("… (cut: the server's message was {} bytes; Chopmark kept the first {ERROR_KEEP})", bytes.len()));
    }
    out
}

// ---- parsing -----------------------------------------------------------------

/// Reads a packet's fields in order; every read checks the bounds first.
pub struct Reader<'a> {
    bytes: &'a [u8],
    at: usize,
}

/// A length-encoded integer, or the NULL marker 0xFB (rows only).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LenEnc {
    Int(u64),
    Null,
}

impl<'a> Reader<'a> {
    pub fn new(bytes: &'a [u8]) -> Reader<'a> {
        Reader { bytes, at: 0 }
    }

    pub fn left(&self) -> usize {
        self.bytes.len() - self.at
    }

    pub fn is_done(&self) -> bool {
        self.at == self.bytes.len()
    }

    pub fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        if n > self.left() {
            return Err(format!("a field of {n} bytes runs past the end of the packet ({} bytes left)", self.left()));
        }
        let out = &self.bytes[self.at..self.at + n];
        self.at += n;
        Ok(out)
    }

    pub fn u8(&mut self) -> Result<u8, String> {
        Ok(self.take(1)?[0])
    }

    pub fn u16(&mut self) -> Result<u16, String> {
        let b = self.take(2)?;
        Ok(u16::from_le_bytes([b[0], b[1]]))
    }

    pub fn u24(&mut self) -> Result<u32, String> {
        let b = self.take(3)?;
        Ok(u32::from_le_bytes([b[0], b[1], b[2], 0]))
    }

    pub fn u32(&mut self) -> Result<u32, String> {
        let b = self.take(4)?;
        Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    pub fn u64(&mut self) -> Result<u64, String> {
        let b = self.take(8)?;
        let mut a = [0u8; 8];
        a.copy_from_slice(b);
        Ok(u64::from_le_bytes(a))
    }

    /// A length-encoded integer: < 0xFB itself; 0xFC, 0xFD, 0xFE then 2, 3 or 8 bytes;
    /// 0xFB is NULL; 0xFF is not a length.
    pub fn lenenc(&mut self) -> Result<LenEnc, String> {
        match self.u8()? {
            n @ 0..=0xFA => Ok(LenEnc::Int(n as u64)),
            0xFB => Ok(LenEnc::Null),
            0xFC => Ok(LenEnc::Int(self.u16()? as u64)),
            0xFD => Ok(LenEnc::Int(self.u24()? as u64)),
            0xFE => Ok(LenEnc::Int(self.u64()?)),
            _ => Err("0xFF where a length-encoded integer was due".into()),
        }
    }

    /// A length-encoded integer that may not be NULL.
    pub fn lenenc_int(&mut self) -> Result<u64, String> {
        match self.lenenc()? {
            LenEnc::Int(n) => Ok(n),
            LenEnc::Null => Err("NULL (0xFB) where a number was due".into()),
        }
    }

    /// A length-encoded string; its length is checked against what is left before use.
    pub fn lenenc_bytes(&mut self) -> Result<&'a [u8], String> {
        let n = self.lenenc_int()?;
        if n > self.left() as u64 {
            return Err(format!("a string said to be {n} bytes long runs past the end of the packet ({} bytes left)", self.left()));
        }
        self.take(n as usize)
    }

    /// A string ended by a NUL (the NUL is read and not returned).
    pub fn nul_terminated(&mut self) -> Result<&'a [u8], String> {
        let rest = &self.bytes[self.at..];
        let end = rest.iter().position(|b| *b == 0).ok_or("a string has no terminating NUL")?;
        self.at += end + 1;
        Ok(&rest[..end])
    }

    /// Everything that is left.
    pub fn rest(&mut self) -> &'a [u8] {
        let out = &self.bytes[self.at..];
        self.at = self.bytes.len();
        out
    }
}

/// An OK packet (header 0x00, or 0xFE at the end of a result set). Without
/// CLIENT_SESSION_TRACK (never set) the info text is the rest of the packet.
pub fn parse_ok(p: &[u8]) -> Result<OkPacket, String> {
    let mut r = Reader::new(p);
    let header = r.u8()?;
    if header != 0x00 && header != 0xFE {
        return Err(format!("an OK packet with header {header:#04x}"));
    }
    let affected_rows = r.lenenc_int()?;
    let last_insert_id = r.lenenc_int()?;
    let status = StatusFlags(r.u16()?);
    let warnings = r.u16()?;
    let rest = r.rest();
    // The protocol page gives the text as string<EOF>; MySQL 26.10 sends it with a
    // length in front. A length that covers exactly the rest is taken off; otherwise the
    // rest is the text. The text is never interpreted.
    let mut text = Reader::new(rest);
    let info = match text.lenenc_bytes() {
        Ok(inner) if text.is_done() && !rest.is_empty() => inner,
        _ => rest,
    };
    if info.len() > ERROR_KEEP {
        return Err(format!("an OK packet whose text is {} bytes long", info.len()));
    }
    Ok(OkPacket { affected_rows, last_insert_id, status, warnings, info: info.to_vec() })
}

/// An ERR packet: 0xFF, the code, '#' and the SQLSTATE (required once logged in), the
/// message.
pub fn parse_err(p: &[u8], state_required: bool) -> Result<ServerError, String> {
    let mut r = Reader::new(p);
    if r.u8()? != 0xFF {
        return Err("an ERR packet that does not start with 0xFF".into());
    }
    let code = r.u16()?;
    if code == 0xFFFF {
        return Err("a progress report (error code 0xFFFF), which MySQL never sends".into());
    }
    let sql_state = if r.left() >= 6 && p[r.at] == b'#' {
        r.take(1)?;
        let state = r.take(5)?;
        if !state.iter().all(|b| b.is_ascii_alphanumeric()) {
            return Err("an ERR packet whose SQLSTATE is not five letters and digits".into());
        }
        String::from_utf8_lossy(state).into_owned()
    } else if state_required {
        return Err("an ERR packet without a SQLSTATE".into());
    } else {
        "HY000".to_string()
    };
    let message = message_text(r.rest());
    Ok(ServerError { code, sql_state, message })
}

/// The first packet of a result set: the column count, alone.
pub fn parse_column_count(p: &[u8]) -> Result<u64, String> {
    let mut r = Reader::new(p);
    let count = r.lenenc_int()?;
    if !r.is_done() {
        return Err(format!("a column count followed by {} more bytes", r.left()));
    }
    if count == 0 {
        return Err("a result set with no columns".into());
    }
    Ok(count)
}

/// Protocol::ColumnDefinition41, whole.
pub fn parse_column(p: &[u8]) -> Result<Column, String> {
    let mut r = Reader::new(p);
    if r.lenenc_bytes()? != b"def" {
        return Err("a column definition whose catalog is not \"def\"".into());
    }
    let schema = r.lenenc_bytes()?.to_vec();
    let table = r.lenenc_bytes()?.to_vec();
    let org_table = r.lenenc_bytes()?.to_vec();
    let name = r.lenenc_bytes()?.to_vec();
    let org_name = r.lenenc_bytes()?.to_vec();
    if r.lenenc_int()? != 0x0C {
        return Err("a column definition whose fixed fields are not 12 bytes".into());
    }
    let collation = r.u16()?;
    let length = r.u32()?;
    let column_type = r.u8()?;
    let flags = r.u16()?;
    let decimals = r.u8()?;
    r.take(2)?;
    if !r.is_done() {
        return Err(format!("a column definition with {} bytes after its last field", r.left()));
    }
    Ok(Column { schema, table, org_table, name, org_name, collation, length, column_type, flags, decimals })
}

/// A text row: exactly `columns` values, each NULL (0xFB) or a length-encoded string,
/// and nothing after them.
pub fn parse_row(p: &[u8], columns: usize) -> Result<Vec<Cell>, String> {
    let mut r = Reader::new(p);
    let mut cells = Vec::with_capacity(columns.min(4096));
    for _ in 0..columns {
        match r.lenenc()? {
            LenEnc::Null => cells.push(None),
            LenEnc::Int(n) => {
                if n > r.left() as u64 {
                    return Err(format!("a value said to be {n} bytes long runs past the end of its row ({} bytes left)", r.left()));
                }
                cells.push(Some(r.take(n as usize)?.to_vec()));
            }
        }
    }
    if !r.is_done() {
        return Err(format!("a row with {} bytes after its {columns} values", r.left()));
    }
    Ok(cells)
}

/// Where each value of a text row lies in its packet (None for NULL), and what the row
/// will count (`row_size`), checked whole before anything is copied (audit M1-6).
pub fn row_spans(p: &[u8], columns: usize) -> Result<(Vec<Option<(usize, usize)>>, u64), String> {
    let mut r = Reader::new(p);
    let mut spans = Vec::with_capacity(columns.min(4096));
    let mut cost = ROW_COST;
    for _ in 0..columns {
        match r.lenenc()? {
            LenEnc::Null => spans.push(None),
            LenEnc::Int(n) => {
                if n > r.left() as u64 {
                    return Err(format!("a value said to be {n} bytes long runs past the end of its row ({} bytes left)", r.left()));
                }
                let start = r.at;
                r.take(n as usize)?;
                spans.push(Some((start, start + n as usize)));
                cost += n;
            }
        }
        cost += CELL_COST;
    }
    if !r.is_done() {
        return Err(format!("a row with {} bytes after its {columns} values", r.left()));
    }
    Ok((spans, cost))
}

/// The cells of a row whose packet is in a buffer of its own: the largest value keeps the
/// buffer (moved to its front), so a value of many megabytes is never held twice.
fn cells_from_owned(mut payload: Vec<u8>, spans: &[Option<(usize, usize)>]) -> Vec<Cell> {
    let largest = spans.iter().enumerate().filter_map(|(i, s)| s.map(|(a, b)| (b - a, i))).max().map(|(_, i)| i);
    let mut cells: Vec<Cell> = spans.iter().enumerate().map(|(i, s)| s.filter(|_| Some(i) != largest).map(|(a, b)| payload[a..b].to_vec())).collect();
    if let Some(i) = largest
        && let Some((a, b)) = spans[i]
    {
        payload.truncate(b);
        payload.drain(..a);
        cells[i] = Some(payload);
    }
    cells
}

/// A logical packet as physical packets: at most 0xFFFFFF bytes each, a payload that
/// fills the last one followed by an empty packet. Returns the bytes and the next
/// sequence id.
pub fn frames(payload: &[u8], first_seq: u8) -> (Vec<u8>, u8) {
    let mut out = Vec::with_capacity(payload.len() + 4 * (payload.len() / MAX_PHYSICAL + 1));
    let mut seq = first_seq;
    let mut rest = payload;
    loop {
        let n = rest.len().min(MAX_PHYSICAL);
        out.extend_from_slice(&(n as u32).to_le_bytes()[..3]);
        out.push(seq);
        seq = seq.wrapping_add(1);
        out.extend_from_slice(&rest[..n]);
        rest = &rest[n..];
        if n < MAX_PHYSICAL {
            return (out, seq);
        }
    }
}

// ---- what became of a transaction ---------------------------------------------

/// What became of a transaction the client started (with `start_transaction`), as far as
/// can be known. `commit` gives any of the three; `rollback` never gives Committed. The
/// three cannot be confused, because what the adapter records, and whether it must ask
/// the database again (recovery, PLAN 6.9), depends on which one it is.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TxOutcome {
    /// The transaction committed. Given only by `commit`, and only when COMMIT was sent
    /// while every reply since START TRANSACTION had come back whole and had shown the
    /// transaction open with autocommit on (and read only exactly when started so), no
    /// statement in it had failed, and the reply to COMMIT was one OK packet, well formed,
    /// saying autocommit on and no transaction open, with no more results, no text, no
    /// rows, no insert id, and nothing after it.
    /// The adapter may record Applied.
    Committed(OkPacket),
    /// Nothing of the transaction is committed, and nothing of it will be. No byte of a
    /// COMMIT for it was written; every reply up to the end came back whole and showed it
    /// open with autocommit on, so no statement in it committed anything implicitly; and
    /// the client then ended it, with ROLLBACK or by closing the connection, which makes
    /// MySQL roll it back. The text says which.
    /// The adapter may record NotApplied without asking the database.
    NotCommitted(String),
    /// The client cannot know. COMMIT may have reached the server and no usable answer
    /// came back; or the server ended the transaction itself (a deadlock rolls all of it
    /// back, but a statement that failed may have committed earlier work implicitly
    /// first); or a statement's reply never came back whole; or a call on the connection
    /// was dropped mid-way. `server_error` is MySQL's own word when there was one (an ERR
    /// in reply to COMMIT, or the ERR after which the transaction was found ended); MySQL
    /// does not promise what it means for the transaction.
    /// The adapter must decide it by recovery (PLAN 6.9), never by guessing.
    Unknown { why: String, server_error: Option<ServerError> },
}

impl TxOutcome {
    fn unknown(why: impl Into<String>) -> TxOutcome {
        TxOutcome::Unknown { why: why.into(), server_error: None }
    }
}

/// What became of COMMIT in an outcome the client cannot know (ruling E8), for the sentences
/// that say why: a reply that never arrived is not one that arrived and was not trusted.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CommitReply {
    /// COMMIT was not sent.
    NotSent,
    /// A reply arrived, and Chopmark does not trust it (an ERR packet, or a reply it cannot be
    /// sure of).
    Untrusted,
    /// COMMIT was sent, or was being written, and no whole reply arrived.
    Lost,
}

/// Why `commit` says the outcome is unknown when it did not send COMMIT.
const NOT_SENT: &str = "COMMIT was not sent";
/// Why it says so of a reply it cannot be sure of.
const NOT_SURE: &str = "the reply to COMMIT was not one Chopmark can be sure of";

/// How `commit` begins when the write of COMMIT itself failed: no reply arrived, but COMMIT may
/// not have reached MySQL either, so it is not called a lost reply (audit M8-8).
const COMMIT_WRITE_FAILED: &str = "the connection failed while COMMIT was being written";

/// Which of the three an unknown outcome of `commit` is, from its own words.
pub fn commit_reply(outcome: &TxOutcome) -> Option<CommitReply> {
    let TxOutcome::Unknown { why, server_error } = outcome else { return None };
    Some(if why.starts_with(NOT_SENT) || why.starts_with("no transaction started by this client") || why.starts_with(COMMIT_WRITE_FAILED) {
        CommitReply::NotSent
    } else if server_error.is_some() || why.starts_with(NOT_SURE) {
        CommitReply::Untrusted
    } else {
        CommitReply::Lost
    })
}

/// Judges one reply packet to COMMIT, and the count of bytes that came after it (already
/// read, or waiting on the socket).
pub fn judge_commit_reply(p: &[u8], bytes_after: usize) -> TxOutcome {
    let unknown = |why: String| TxOutcome::unknown(format!("{NOT_SURE}: {why}"));
    if bytes_after > 0 {
        return unknown(format!("{bytes_after} more bytes followed it"));
    }
    match p.first() {
        Some(0x00) => match parse_ok(p) {
            Ok(ok) if ok.status.in_transaction() => unknown("an OK that says a transaction is still open".into()),
            Ok(ok) if !ok.status.autocommit() => unknown("an OK that says autocommit is off".into()),
            Ok(ok) if ok.status.read_only_transaction() => unknown("an OK that says a read-only transaction is open".into()),
            Ok(ok) if ok.status.more_results() => unknown("an OK that says more results follow".into()),
            Ok(ok) if !ok.info.is_empty() => unknown("an OK with text after its fields".into()),
            Ok(ok) if ok.affected_rows != 0 || ok.last_insert_id != 0 => unknown("an OK that reports rows or an insert id, which COMMIT never does".into()),
            Ok(ok) => TxOutcome::Committed(ok),
            Err(why) => unknown(format!("a garbled OK ({why})")),
        },
        Some(0xFF) => match parse_err(p, true) {
            Ok(e) => TxOutcome::Unknown {
                why: format!("MySQL answered COMMIT with an error ({e}); MySQL does not promise that this means the transaction did not commit"),
                server_error: Some(e),
            },
            Err(why) => unknown(format!("a garbled ERR ({why})")),
        },
        Some(b) => unknown(format!("a packet starting with {b:#04x}, neither OK nor ERR")),
        None => unknown("an empty packet".into()),
    }
}

// ---- the connection -------------------------------------------------------------

/// Time limits.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Timeouts {
    /// From the first connect to the end of the login.
    pub connect: Duration,
    /// For each write.
    pub write: Duration,
    /// From sending a command to the end of its whole reply. There is always one, so no
    /// reply (COMMIT's included) and no cut result can keep the client for ever (audit M1-15).
    pub reply: Duration,
}

impl Default for Timeouts {
    fn default() -> Timeouts {
        Timeouts { connect: Duration::from_secs(10), write: Duration::from_secs(30), reply: Duration::from_secs(60) }
    }
}

/// What to do with rows past a budget.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OverBudget {
    /// Stop reading at once and close the connection (previews, apply, catalog reads).
    Stop,
    /// Read on to the end, keep nothing more, and mark the result as cut (read).
    Cut,
}

/// Limits on what the server may send. A packet or a column count past its limit always
/// stops; rows past theirs stop or are cut, as `over` says.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Budgets {
    /// The largest logical packet (one row, or one OK or ERR).
    pub max_packet: usize,
    pub max_columns: usize,
    pub max_rows: u64,
    /// The largest row, as `row_size` counts it.
    pub max_row_bytes: u64,
    /// The most a result may hold: its column definitions' bytes, then its rows as
    /// `row_size` counts them.
    pub max_result_bytes: u64,
    pub over: OverBudget,
}

impl Default for Budgets {
    fn default() -> Budgets {
        Budgets {
            max_packet: DEFAULT_MAX_PACKET,
            max_columns: 4096,
            max_rows: 1_000_000,
            max_row_bytes: DEFAULT_MAX_PACKET as u64,
            max_result_bytes: DEFAULT_MAX_PACKET as u64,
            over: OverBudget::Stop,
        }
    }
}

/// Where and how to connect, with the TLS configuration built before any connection is
/// made (so a bad CA file is said before anything is sent).
pub struct ConnectSpec {
    url: MySqlUrl,
    tls: Option<VerifiedTls>,
    pub timeouts: Timeouts,
    pub budgets: Budgets,
}

impl fmt::Debug for ConnectSpec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConnectSpec")
            .field("url", &self.url)
            .field("tls", &self.tls.is_some())
            .field("timeouts", &self.timeouts)
            .field("budgets", &self.budgets)
            .finish()
    }
}

impl ConnectSpec {
    /// Checks the address and builds its TLS configuration (reading the CA file now), so
    /// that whatever is wrong is said before any connection is made.
    pub fn new(url: MySqlUrl) -> Result<ConnectSpec, String> {
        let tls = match &url.place {
            Place::Socket { path, peer_uid: None } => {
                return Err(format!(
                    "The address names the socket {path} but not the user id its server must run as (socket-peer-uid). Without it Chopmark cannot tell MySQL from another program that took the socket's path, and a full login sends the password over the socket. Chopmark made no connection."
                ));
            }
            Place::Socket { .. } => None,
            Place::Tls { check, .. } => Some(VerifiedTls::for_check(check)?),
        };
        Ok(ConnectSpec { url, tls, timeouts: Timeouts::default(), budgets: Budgets::default() })
    }

    pub fn url(&self) -> &MySqlUrl {
        &self.url
    }
}

enum Stream {
    /// TCP before TLS: only the handshake is read and the SSLRequest written on it.
    PreTls(TcpStream),
    Tls(Box<tokio_rustls::client::TlsStream<TcpStream>>),
    #[cfg(unix)]
    Unix(tokio::net::UnixStream),
}

/// A logical packet: in the read buffer's memory, or in a buffer of its own.
enum Packet {
    Shared(BytesMut),
    Owned(Vec<u8>),
}

impl std::ops::Deref for Packet {
    type Target = [u8];
    fn deref(&self) -> &[u8] {
        match self {
            Packet::Shared(b) => b,
            Packet::Owned(v) => v,
        }
    }
}

struct Io {
    stream: Option<Stream>,
    rbuf: BytesMut,
    /// The sequence id the next packet must carry, either way.
    seq: u8,
    write_timeout: Duration,
}

impl Io {
    fn new(stream: Stream, write_timeout: Duration) -> Io {
        Io { stream: Some(stream), rbuf: BytesMut::with_capacity(16 * 1024), seq: 0, write_timeout }
    }

    fn close(&mut self) {
        self.stream = None;
        self.rbuf = BytesMut::new();
    }

    async fn read_more(&mut self) -> Result<(), WireError> {
        if self.rbuf.capacity() == self.rbuf.len() {
            self.rbuf.reserve(READ_CHUNK);
        }
        let n = match self.stream.as_mut() {
            Some(Stream::PreTls(s)) => s.read_buf(&mut self.rbuf).await,
            Some(Stream::Tls(s)) => s.read_buf(&mut self.rbuf).await,
            #[cfg(unix)]
            Some(Stream::Unix(s)) => s.read_buf(&mut self.rbuf).await,
            None => return Err(WireError::Lost("The connection to MySQL is closed.".into())),
        };
        match n {
            Ok(0) => {
                self.close();
                Err(WireError::Lost("MySQL closed the connection.".into()))
            }
            Ok(_) => Ok(()),
            Err(e) => {
                self.close();
                Err(lost(e))
            }
        }
    }

    /// Reads until `n` bytes are buffered. A buffer too small for them is replaced by one of
    /// exactly the size needed, never doubled (audit M1-6).
    async fn fill(&mut self, n: usize) -> Result<(), WireError> {
        if self.rbuf.capacity() < n {
            let mut bigger = BytesMut::with_capacity(n.max(16 * 1024));
            bigger.extend_from_slice(&self.rbuf);
            self.rbuf = bigger;
        }
        while self.rbuf.len() < n {
            self.read_more().await?;
        }
        Ok(())
    }

    /// After a long packet, gives a large read buffer back. `grown_to` is what `fill` made room
    /// for: `capacity()` counts only from the read position, which is at the end by now, so it
    /// cannot tell (audit M3-12).
    fn shrink_buffer(&mut self, grown_to: usize) {
        if grown_to > KEEP_READ_BUFFER && self.rbuf.len() <= READ_CHUNK {
            let mut small = BytesMut::with_capacity(16 * 1024);
            small.extend_from_slice(&self.rbuf);
            self.rbuf = small;
        }
    }

    /// The next logical packet. Each physical packet's sequence id must be the next one,
    /// and the total is checked against `max` at each header, before the body is read.
    /// A short packet stays in the read buffer's memory; a long one, and every packet
    /// joined from several, is copied into a buffer of exactly its size.
    async fn read_packet(&mut self, max: usize) -> Result<Packet, WireError> {
        let mut joined: Option<Vec<u8>> = None;
        loop {
            self.fill(4).await?;
            let len = u32::from_le_bytes([self.rbuf[0], self.rbuf[1], self.rbuf[2], 0]) as usize;
            let seq = self.rbuf[3];
            if seq != self.seq {
                let due = self.seq;
                self.close();
                return Err(WireError::Lost(format!(
                    "MySQL sent a packet out of sequence (number {seq} where {due} was due). Chopmark closed the connection."
                )));
            }
            let so_far = joined.as_ref().map_or(0, Vec::len);
            if so_far + len > max {
                self.close();
                return Err(WireError::TooLarge(format!(
                    "MySQL sent a packet of more than the {max} bytes Chopmark accepts here. Chopmark closed the connection without reading it."
                )));
            }
            self.seq = self.seq.wrapping_add(1);
            self.fill(4 + len).await?;
            self.rbuf.advance(4);
            let last = len < MAX_PHYSICAL;
            if last && joined.is_none() && len < OWN_BUFFER {
                return Ok(Packet::Shared(self.rbuf.split_to(len)));
            }
            let mut own = joined.take().unwrap_or_default();
            own.reserve_exact(len);
            own.extend_from_slice(&self.rbuf[..len]);
            self.rbuf.advance(len);
            self.shrink_buffer(4 + len);
            if last {
                return Ok(Packet::Owned(own));
            }
            joined = Some(own);
        }
    }

    /// Reads whatever the server sent while nothing was asked, without waiting. Ok(0):
    /// nothing; Ok(n): n bytes arrived; Err: the server closed the connection, or it failed.
    fn poll_unasked(&mut self) -> Result<usize, WireError> {
        let mut chunk = [0u8; 512];
        let mut buf = tokio::io::ReadBuf::new(&mut chunk);
        let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
        let polled = match self.stream.as_mut() {
            Some(Stream::PreTls(s)) => std::pin::Pin::new(s).poll_read(&mut cx, &mut buf),
            Some(Stream::Tls(s)) => std::pin::Pin::new(s.as_mut()).poll_read(&mut cx, &mut buf),
            #[cfg(unix)]
            Some(Stream::Unix(s)) => std::pin::Pin::new(s).poll_read(&mut cx, &mut buf),
            None => return Err(WireError::Lost("The connection to MySQL is closed.".into())),
        };
        match polled {
            std::task::Poll::Pending => Ok(0),
            std::task::Poll::Ready(Ok(())) if buf.filled().is_empty() => {
                self.close();
                Err(WireError::Lost("MySQL closed the connection.".into()))
            }
            std::task::Poll::Ready(Ok(())) => {
                let n = buf.filled().len();
                self.rbuf.extend_from_slice(buf.filled());
                Ok(n)
            }
            std::task::Poll::Ready(Err(e)) => {
                self.close();
                Err(lost(e))
            }
        }
    }

    async fn write_raw(&mut self, data: &[u8], before_tls: bool) -> Result<(), WireError> {
        let limit = self.write_timeout;
        let write = async {
            match self.stream.as_mut() {
                Some(Stream::PreTls(s)) if before_tls => s.write_all(data).await,
                Some(Stream::PreTls(_)) => Err(std::io::Error::other("Chopmark's client tried to write on TCP before TLS was set up; it refused")),
                Some(Stream::Tls(s)) => match s.write_all(data).await {
                    Ok(()) => s.flush().await,
                    Err(e) => Err(e),
                },
                #[cfg(unix)]
                Some(Stream::Unix(s)) => s.write_all(data).await,
                None => Err(std::io::Error::other("the connection is closed")),
            }
        };
        match tokio::time::timeout(limit, write).await {
            Ok(Ok(())) => Ok(()),
            Ok(Err(e)) => {
                self.close();
                Err(lost(e))
            }
            Err(_) => {
                self.close();
                Err(WireError::Lost(format!("Chopmark could not write to MySQL within {} seconds; it closed the connection.", limit.as_secs())))
            }
        }
    }

    /// Writes one logical packet with the next sequence ids.
    async fn write_packet(&mut self, payload: &[u8]) -> Result<(), WireError> {
        let (data, next) = frames(payload, self.seq);
        self.seq = next;
        self.write_raw(&data, false).await
    }

    /// Writes the password packet, then wipes Chopmark's copy of the bytes.
    async fn write_secret_packet(&mut self, secret: Secret) -> Result<(), WireError> {
        let (mut data, next) = frames(secret.expose(), self.seq);
        self.seq = next;
        let result = self.write_raw(&data, false).await;
        wipe(&mut data);
        result
    }

    /// The SSLRequest: the only packet written before TLS.
    async fn write_ssl_request(&mut self, payload: &[u8]) -> Result<(), WireError> {
        let (data, next) = frames(payload, self.seq);
        self.seq = next;
        self.write_raw(&data, true).await
    }
}

/// The user id of the process serving a Unix socket, read without sending or reading
/// anything, for init to judge and show before the first login (peer.rs), and to record.
#[cfg(unix)]
pub async fn socket_peer_uid(path: &str, timeout: Duration) -> Result<u32, WireError> {
    let stream = match tokio::time::timeout(timeout, tokio::net::UnixStream::connect(path)).await {
        Ok(Ok(s)) => s,
        Ok(Err(e)) => return Err(WireError::Lost(format!("Could not connect to the socket {}: {e}", crate::term::value(path)))),
        Err(_) => return Err(WireError::Lost(format!("Could not connect to the socket {} within {} seconds.", crate::term::value(path), timeout.as_secs()))),
    };
    let cred =
        stream.peer_cred().map_err(|e| WireError::Refused(format!("Chopmark could not learn which user serves the socket {}: {e}. It sent nothing.", crate::term::value(path))))?;
    Ok(cred.uid())
}

/// A TCP connection to the first address of the host that answers. "localhost" is
/// 127.0.0.1 and nothing else, and a literal address is used as written; only another
/// machine's name is asked of the resolver.
async fn tcp_connect(host: &str, port: u16) -> Result<TcpStream, WireError> {
    let failed = |e: std::io::Error| {
        let _ = host;
        let why = match e.kind() {
            std::io::ErrorKind::ConnectionRefused => "nothing is listening there; is MySQL running on that host and port?".to_string(),
            std::io::ErrorKind::TimedOut => "the connection timed out".to_string(),
            _ => e.to_string(),
        };
        // The host is not shown: it may be the tail of a password that holds an unencoded @
        // (audit M3-14).
        WireError::Lost(format!("Could not connect to the address's host on port {port}: {why}"))
    };
    let addresses: Vec<std::net::SocketAddr> = match fixed_address(host) {
        Some(ip) => vec![std::net::SocketAddr::new(ip, port)],
        None => tokio::net::lookup_host((host, port)).await.map_err(failed)?.collect(),
    };
    let mut last = std::io::Error::new(std::io::ErrorKind::NotFound, "the host name has no address");
    for address in addresses {
        let socket = if address.is_ipv4() { tokio::net::TcpSocket::new_v4() } else { tokio::net::TcpSocket::new_v6() };
        let attempt = async {
            let socket = socket?;
            socket.set_keepalive(true)?;
            socket.set_nodelay(true)?;
            socket.connect(address).await
        };
        match attempt.await {
            Ok(stream) => return Ok(stream),
            Err(e) => last = e,
        }
    }
    Err(failed(last))
}

/// The name rustls is given. VERIFY_CA (this machine only) gives the address, so no
/// name is sent; VERIFY_IDENTITY gives the host as written, which the certificate must name.
fn server_name(host: &str, check: &TlsCheck) -> Result<rustls::pki_types::ServerName<'static>, WireError> {
    use rustls::pki_types::ServerName;
    match (check.mode, fixed_address(host)) {
        (TlsMode::VerifyCa, Some(ip)) => Ok(ServerName::IpAddress(ip.into())),
        (TlsMode::VerifyCa, None) => {
            Err(WireError::Refused("The address's host is not this machine, and VERIFY_CA is accepted only for this machine. Chopmark made no connection.".into()))
        }
        (TlsMode::VerifyIdentity, _) => ServerName::try_from(host.to_string())
            .map_err(|_| WireError::Refused("The address's host is not a host name or address that a certificate can name.".into())),
    }
}

/// A plain sentence for a failed TLS handshake.
fn tls_failure(host: &str, port: u16, check: &TlsCheck, error: &std::io::Error) -> String {
    use rustls::{CertificateError, Error};
    // The host is not shown (audit M3-14).
    let _ = host;
    let shown = format!("the address's host, port {port}");
    let roots = match &check.ca_file {
        Some(file) => format!("the CA file {file}"),
        None => "the operating system's trusted certificate authorities".into(),
    };
    match error.get_ref().and_then(|e| e.downcast_ref::<Error>()) {
        Some(Error::InvalidCertificate(CertificateError::UnknownIssuer | CertificateError::BadSignature)) => format!(
            "The certificate of the MySQL server at {shown} was not issued by a certificate authority Chopmark trusts ({roots}). Chopmark did not log in and sent no password."
        ),
        Some(Error::InvalidCertificate(CertificateError::NotValidForName | CertificateError::NotValidForNameContext { .. })) => format!(
            "The certificate of the MySQL server at {shown} does not name the address's host. Chopmark did not log in and sent no password. (MySQL's own certificates name no host; for a server on this machine use ssl-mode=VERIFY_CA with its ca.pem.)"
        ),
        Some(Error::InvalidCertificate(CertificateError::Expired | CertificateError::ExpiredContext { .. })) => {
            format!("The certificate of the MySQL server at {shown} has expired. Chopmark did not log in and sent no password.")
        }
        Some(Error::InvalidCertificate(CertificateError::NotValidYet | CertificateError::NotValidYetContext { .. })) => {
            format!("The certificate of the MySQL server at {shown} is not valid yet. Chopmark did not log in and sent no password.")
        }
        Some(e) => format!("The encrypted connection to MySQL at {shown} could not be set up: {e}. Chopmark did not log in and sent no password."),
        None => format!("The encrypted connection to MySQL at {shown} could not be set up: {error}. Chopmark did not log in and sent no password."),
    }
}

/// Reads the server's first packet: a handshake, or an ERR (too many connections, a
/// blocked host).
async fn read_handshake(io: &mut Io) -> Result<Handshake, WireError> {
    let p = io.read_packet(auth::MAX_LOGIN_PACKET).await?;
    if p.first() == Some(&0xFF) {
        io.close();
        return Err(match parse_err(&p, false) {
            Ok(e) => WireError::Server(e),
            Err(why) => WireError::Lost(format!("MySQL's first packet was a garbled error ({why}). Chopmark closed the connection.")),
        });
    }
    auth::parse_handshake(&p).map_err(|why| {
        io.close();
        WireError::Refused(format!("The server's first packet is not a handshake Chopmark accepts: {why}. Chopmark sent nothing and closed the connection."))
    })
}

/// Whether the transaction to start is read only.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Access {
    ReadWrite,
    ReadOnly,
}

/// The client's own transaction, as the server's replies have shown it.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Tx {
    /// None was started by `start_transaction`, or the last one ended.
    None,
    /// Started; every reply since came back whole and showed it open with autocommit on
    /// (read only exactly when started so), so nothing of it is committed. `failed` is the
    /// last ERR a statement in it got; `in_doubt` is true from an ERR until a reply settles
    /// whether MySQL kept the transaction open.
    Open { read_only: bool, failed: Option<ServerError>, in_doubt: bool },
    /// What became of it can no longer be known. The connection is closed.
    Lost { why: String, server_error: Option<ServerError> },
}

/// One connection, logged in.
pub struct Conn {
    io: Io,
    spec: Arc<ConnectSpec>,
    connection_id: u64,
    server_version: String,
    flags: u32,
    login_path: LoginPath,
    /// From the last OK; None after an ERR, until the next OK.
    status: Option<StatusFlags>,
    /// Set before the first byte of a command is written; cleared once its reply has been
    /// read whole, or the connection closed. Still set at the next call only when a call's
    /// future was dropped mid-way (audit M1-2).
    in_flight: bool,
    tx: Tx,
    budgets: Budgets,
    reply_timeout: Duration,
    /// The run of the server this connection is on, once read (`read_server_run`).
    run: Option<ServerRun>,
    /// One time limit for the whole of a preview or an apply (rulings H3, H4), when one is set.
    time_limit: Option<TimeLimit>,
    /// Set once a command was not sent, or its reply not waited for, because of `time_limit`.
    time_limit_passed: bool,
}

/// The time limit of a preview or an apply (rulings H3, H4): past it the connection sends no further command,
/// and a reply still awaited when it passes is not waited for: the connection is closed.
#[derive(Clone, Copy, Debug)]
pub struct TimeLimit {
    at: std::time::Instant,
    ms: u64,
}

impl TimeLimit {
    /// The limit `ms` milliseconds after `start`.
    pub fn after(start: std::time::Instant, ms: u64) -> TimeLimit {
        TimeLimit { at: start + Duration::from_millis(ms), ms }
    }

    /// The limit as said: "60 seconds", "1.5 seconds".
    pub fn said(&self) -> String {
        time_limit_said(self.ms)
    }

    fn left(&self) -> Duration {
        self.at.saturating_duration_since(std::time::Instant::now())
    }
}

/// How `Conn::commit` begins its answer when it held COMMIT back for the time limit (ruling H4).
pub const COMMIT_PAST_LIMIT: &str = "COMMIT was not sent: the time limit";

/// "60 seconds", "1 second", "2.5 seconds".
pub fn time_limit_said(ms: u64) -> String {
    if ms == 1000 { "1 second".into() } else { format!("{} seconds", ms as f64 / 1000.0) }
}

impl Conn {
    /// Connects, proves the channel (the socket's peer, or the TLS certificate), logs in,
    /// and confirms the connection id, all within the spec's connect time limit.
    pub async fn connect(spec: Arc<ConnectSpec>) -> Result<Conn, WireError> {
        let limit = spec.timeouts.connect;
        match tokio::time::timeout(limit, Self::open(spec.clone())).await {
            Ok(result) => result,
            Err(_) => {
                Err(WireError::Lost(format!("Chopmark could not connect and log in to MySQL ({}) within {} seconds.", spec.url.describe(), limit.as_secs())))
            }
        }
    }

    async fn open(spec: Arc<ConnectSpec>) -> Result<Conn, WireError> {
        let url = &spec.url;
        let write_timeout = spec.timeouts.write;
        let max_packet = spec.budgets.max_packet.min(u32::MAX as usize) as u32;
        let (io, channel, handshake) = match &url.place {
            #[cfg(unix)]
            Place::Socket { path, peer_uid } => {
                let Some(expected) = *peer_uid else {
                    return Err(WireError::Refused(format!(
                        "The address names the socket {path} but not the user id its server must run as. Chopmark made no connection."
                    )));
                };
                let stream =
                    tokio::net::UnixStream::connect(path).await.map_err(|e| WireError::Lost(format!("Could not connect to the socket {}: {e}", crate::term::value(path))))?;
                // Before anything is read or sent (PLAN 6.4).
                let cred = stream.peer_cred().map_err(|e| {
                    WireError::Refused(format!("Chopmark could not learn which user serves the socket {}: {e}. It sent nothing and closed it.", crate::term::value(path)))
                })?;
                if cred.uid() != expected {
                    return Err(WireError::Refused(format!(
                        "The socket {path} is served by a process of user id {}, not {expected}, the user init recorded for MySQL. It may be another program that took the socket's path. Chopmark read and sent nothing, and closed it.",
                        cred.uid()
                    )));
                }
                let mut io = Io::new(Stream::Unix(stream), write_timeout);
                let handshake = read_handshake(&mut io).await?;
                (io, Channel::CheckedSocket, handshake)
            }
            #[cfg(not(unix))]
            Place::Socket { .. } => return Err(WireError::Refused("Unix sockets are not available on this system.".into())),
            Place::Tls { host, port, check } => {
                let config = spec
                    .tls
                    .as_ref()
                    .map(VerifiedTls::config)
                    .ok_or_else(|| WireError::Refused("No TLS configuration was built for this address. Chopmark made no connection.".into()))?;
                let name = server_name(host, check)?;
                let tcp = tcp_connect(host, *port).await?;
                let mut io = Io::new(Stream::PreTls(tcp), write_timeout);
                let handshake = read_handshake(&mut io).await?;
                let flags = auth::client_flags(handshake.capabilities, true, url.database.is_some()).map_err(|why| {
                    io.close();
                    WireError::Refused(why)
                })?;
                // PLAN 6.4: nothing but the handshake may have arrived before TLS.
                if !io.rbuf.is_empty() {
                    io.close();
                    return Err(WireError::Refused(
                        "MySQL sent more than its handshake before TLS was set up. Bytes sent in clear then could be read as if they came over TLS, so Chopmark sent nothing and closed the connection.".into(),
                    ));
                }
                io.write_ssl_request(&auth::ssl_request(flags, max_packet)).await?;
                let Some(Stream::PreTls(tcp)) = io.stream.take() else {
                    return Err(WireError::Lost("The connection closed before TLS was set up.".into()));
                };
                let encrypted =
                    tokio_rustls::TlsConnector::from(config).connect(name, tcp).await.map_err(|e| WireError::Refused(tls_failure(host, *port, check, &e)))?;
                io.stream = Some(Stream::Tls(Box::new(encrypted)));
                (io, Channel::VerifiedTls, handshake)
            }
        };
        Self::login(io, channel, handshake, spec.clone(), max_packet).await
    }

    /// The handshake response and the caching_sha2_password exchange, on a proven channel.
    /// Every packet that carries the scramble, or the password, is wiped once written.
    async fn login(mut io: Io, channel: Channel, handshake: Handshake, spec: Arc<ConnectSpec>, max_packet: u32) -> Result<Conn, WireError> {
        let url = &spec.url;
        let flags = auth::client_flags(handshake.capabilities, channel == Channel::VerifiedTls, url.database.is_some()).map_err(|why| {
            io.close();
            WireError::Refused(why)
        })?;
        let refused = |io: &mut Io, e: LoginError| {
            io.close();
            match e {
                LoginError::Server(e) => WireError::Server(e),
                LoginError::Refused(why) => WireError::Refused(why),
            }
        };
        let mut login = Login::new(&url.user, url.password(), channel);
        let auth_data = match login.first(&handshake) {
            Ok(d) => Secret::new(d),
            Err(e) => return Err(refused(&mut io, e)),
        };
        let response = auth::handshake_response(flags, max_packet, &url.user, auth_data.expose(), url.database.as_deref()).map_err(|why| {
            io.close();
            WireError::Refused(format!("Chopmark could not write its login: {why}."))
        })?;
        drop(auth_data);
        io.write_secret_packet(Secret::new(response)).await?;
        let ok = loop {
            let p = io.read_packet(auth::MAX_LOGIN_PACKET).await?;
            match login.next(&p) {
                Ok(Step::Send(data)) => io.write_secret_packet(Secret::new(data)).await?,
                Ok(Step::SendPassword(secret)) => io.write_secret_packet(secret).await?,
                Ok(Step::Read) => {}
                Ok(Step::Done(ok)) => break ok,
                Err(e) => return Err(refused(&mut io, e)),
            }
        };
        let login_path = login.path().unwrap_or(LoginPath::NoPassword);
        if !io.rbuf.is_empty() {
            io.close();
            return Err(WireError::Lost("MySQL sent more after the login's OK. Chopmark closed the connection.".into()));
        }
        let mut conn = Conn {
            io,
            spec: spec.clone(),
            connection_id: handshake.connection_id as u64,
            server_version: handshake.version(),
            flags,
            login_path,
            status: Some(ok.status),
            in_flight: false,
            tx: Tx::None,
            budgets: spec.budgets,
            reply_timeout: spec.timeouts.reply,
            run: None,
            time_limit: None,
            time_limit_passed: false,
        };
        conn.confirm_connection_id(handshake.connection_id).await?;
        Ok(conn)
    }

    /// The handshake carries the low 32 bits of the connection id; KILL needs all of it.
    async fn confirm_connection_id(&mut self, from_handshake: u32) -> Result<(), WireError> {
        let budgets = self.budgets;
        self.budgets = Budgets { max_packet: 4096, max_columns: 1, max_rows: 1, max_row_bytes: 256, max_result_bytes: 4096, over: OverBudget::Stop };
        let reply = self.exchange(command::QUERY, b"SELECT CONNECTION_ID()").await;
        self.budgets = budgets;
        let id = match reply? {
            Reply::Rows(rs) if rs.rows.len() == 1 && rs.rows[0].len() == 1 => rs.rows[0][0]
                .as_deref()
                .and_then(|b| std::str::from_utf8(b).ok())
                .filter(|t| !t.is_empty() && t.bytes().all(|c| c.is_ascii_digit()))
                .and_then(|t| t.parse::<u64>().ok()),
            _ => None,
        };
        match id {
            Some(id) if id as u32 == from_handshake => {
                self.connection_id = id;
                Ok(())
            }
            _ => {
                self.io.close();
                Err(WireError::Lost("MySQL's CONNECTION_ID() does not match the connection id of its handshake. Chopmark closed the connection.".into()))
            }
        }
    }

    /// MySQL's id for this connection (CONNECTION_ID()), as KILL takes it.
    pub fn connection_id(&self) -> u64 {
        self.connection_id
    }

    /// The version from the handshake ("26.10.0"), made printable.
    pub fn server_version(&self) -> &str {
        &self.server_version
    }

    /// The capability flags Chopmark asked for and the server accepted.
    pub fn capabilities(&self) -> u32 {
        self.flags
    }

    /// Which way the login went.
    pub fn login_path(&self) -> LoginPath {
        self.login_path
    }

    /// The status flags of the last OK; None after an ERR, until the next OK.
    pub fn status(&self) -> Option<StatusFlags> {
        self.status
    }

    /// Whether a transaction is open, as the last OK said; None when not known.
    pub fn in_transaction(&self) -> Option<bool> {
        self.status.map(|s| s.in_transaction())
    }

    /// Whether the session is in autocommit mode, as the last OK said; None when not known.
    pub fn autocommit(&self) -> Option<bool> {
        self.status.map(|s| s.autocommit())
    }

    pub fn budgets(&self) -> Budgets {
        self.budgets
    }

    /// Sets the limits on what the server may send, for the statements that follow.
    pub fn set_budgets(&mut self, budgets: Budgets) {
        self.budgets = budgets;
    }

    /// Sets the deadline for each reply. When it passes, the connection is closed; the
    /// statement may still run in the server until a KILL stops it (`cancel_key`).
    pub fn set_reply_timeout(&mut self, timeout: Duration) {
        self.reply_timeout = timeout;
    }

    /// Sets one time limit for every command from now on (ruling H3): once it has passed no
    /// command is sent (the call fails with `Refused`, the connection stays as it was), and a
    /// reply still awaited when it passes is not waited for (the call fails with `Lost`, the
    /// connection is closed, and the statement may run on in the server until a KILL stops it).
    /// ROLLBACK is never held to it.
    pub fn set_time_limit(&mut self, limit: TimeLimit) {
        self.time_limit = Some(limit);
    }

    /// Takes the time limit off, for what the apply sends once it has stopped (its ROLLBACK and
    /// recovery's reading); `time_limit_passed` still says whether it was reached.
    pub fn lift_time_limit(&mut self) {
        self.time_limit = None;
    }

    /// Whether a command was held back, or a reply given up on, because of the time limit.
    pub fn time_limit_passed(&self) -> bool {
        self.time_limit_passed
    }

    /// Whether the time limit has passed now; if so, it counts as reached.
    pub fn past_time_limit(&mut self) -> bool {
        if self.time_limit.is_some_and(|l| l.left().is_zero()) {
            self.time_limit_passed = true;
        }
        self.time_limit_passed
    }

    /// The time limit set, if any.
    pub fn time_limit(&self) -> Option<TimeLimit> {
        self.time_limit
    }

    /// What is left of the time limit, if one is set (ruling K1: an approval waits for the turn
    /// no longer than this).
    pub fn time_left(&self) -> Option<Duration> {
        self.time_limit.map(|l| l.left())
    }

    /// False once the conversation was lost or ended, or while a call's reply is left
    /// unread because its future was dropped (the next call closes the connection).
    pub fn is_open(&self) -> bool {
        self.io.stream.is_some() && !self.in_flight
    }

    /// What identifies this connection's thread to a second connection of the same account,
    /// which can end it (`Control`). It carries the server's run only after `read_server_run`.
    pub fn cancel_key(&self) -> CancelKey {
        CancelKey { spec: self.spec.clone(), connection_id: self.connection_id, run: self.run }
    }

    /// Reads which run of the server this connection is on, and keeps it for `cancel_key`
    /// (ruling R4-5: read when the connection is opened).
    pub async fn read_server_run(&mut self) -> Result<ServerRun, WireError> {
        let rs = self.select(&format!("SELECT {}", ServerRun::VALUE_SQL)).await?;
        match ServerRun::parse(rs.rows.first().and_then(|r| r.first()).and_then(|c| c.as_deref())) {
            Some(run) => {
                self.run = Some(run);
                Ok(run)
            }
            None => Err(WireError::Refused("MySQL did not say since when it runs (the status value Uptime), so Chopmark could not tell this server's run from another.".into())),
        }
    }

    /// The run read by `read_server_run`.
    pub fn server_run(&self) -> Option<ServerRun> {
        self.run
    }

    /// The client's transaction, if one is open, can no longer be known.
    fn lose(&mut self, why: &str) {
        if let Tx::Open { failed, .. } = &self.tx {
            self.tx = Tx::Lost { why: why.to_string(), server_error: failed.clone() };
        }
    }

    /// Checks the connection can carry a new command: no earlier command's reply left
    /// unread (a dropped call: the connection is closed for good), open, past TLS, and
    /// nothing sent by the server unasked, checked with a read that does not wait.
    fn ready(&mut self) -> Result<(), WireError> {
        if self.in_flight {
            self.in_flight = false;
            self.io.close();
            self.lose("an earlier call on this connection was dropped before its reply had been read whole, so what that command did is not known");
            return Err(WireError::Lost(
                "An earlier call on this connection was dropped before its reply had been read whole. Chopmark never takes one command's reply for another's: it closed the connection.".into(),
            ));
        }
        match self.io.stream {
            None => return Err(WireError::Lost("The connection to MySQL is closed.".into())),
            Some(Stream::PreTls(_)) => {
                self.io.close();
                return Err(WireError::Refused(
                    "Chopmark's client tried to send a command before TLS was set up; it refused and closed the connection.".into(),
                ));
            }
            _ => {}
        }
        if self.io.rbuf.is_empty() && self.io.poll_unasked()? == 0 {
            return Ok(());
        }
        self.io.close();
        Err(WireError::Lost("MySQL sent bytes when nothing was asked of it. Chopmark closed the connection.".into()))
    }

    fn garbled(&mut self, what: &str) -> WireError {
        self.io.close();
        WireError::Lost(format!("MySQL's reply was garbled: {what}. Chopmark closed the connection."))
    }

    /// Bytes after the end of a reply end the connection.
    fn end_of_reply(&mut self) -> Result<(), WireError> {
        if self.io.rbuf.is_empty() {
            return Ok(());
        }
        self.io.close();
        Err(WireError::Lost("MySQL sent more after the end of its reply. Chopmark closed the connection.".into()))
    }

    /// Takes in the status of an OK. Refuses more results. Inside the client's own
    /// transaction, the transaction must still be open, with autocommit on, and read only
    /// exactly when it was started so; any surprise ends the connection (audit M1-1, M1-5).
    /// What the flags cannot show: a COMMIT AND CHAIN, or a procedure that commits and
    /// starts a new transaction, leaves them as they were. `check_statement` refuses those
    /// words, and CALL, PREPARE and EXECUTE, at the start of a statement; the adapter's privileges (no EXECUTE) and the
    /// read tool's wrapper are what stop the rest.
    fn after_ok(&mut self, ok: &OkPacket) -> Result<(), WireError> {
        if ok.status.more_results() {
            self.io.close();
            self.status = None;
            return Err(WireError::Lost(
                "MySQL says more results follow (SERVER_MORE_RESULTS_EXISTS). Chopmark sends one statement at a time and never asks for several results; it closed the connection.".into(),
            ));
        }
        self.status = Some(ok.status);
        if let Tx::Open { read_only, failed, in_doubt } = &mut self.tx {
            let s = ok.status;
            let surprise = if !s.in_transaction() {
                Some("no transaction is open")
            } else if !s.autocommit() {
                Some("autocommit is off")
            } else if s.read_only_transaction() != *read_only {
                Some(if *read_only { "the transaction is no longer read only" } else { "the transaction is read only" })
            } else {
                None
            };
            match surprise {
                None => *in_doubt = false,
                Some(what) => {
                    let why = format!(
                        "MySQL said {what} while the transaction Chopmark started should have been open: something committed it, rolled it back, or changed it (a statement that commits implicitly, a rollback after a deadlock), and the client cannot know which"
                    );
                    self.tx = Tx::Lost { why: why.clone(), server_error: failed.clone() };
                    self.io.close();
                    return Err(WireError::TransactionEnded(format!("{why}. Chopmark closed the connection.")));
                }
            }
        }
        Ok(())
    }

    /// An ERR inside the client's transaction leaves it in doubt.
    fn note_error(&mut self, e: &ServerError) {
        self.status = None;
        if let Tx::Open { failed, in_doubt, .. } = &mut self.tx {
            *failed = Some(e.clone());
            *in_doubt = true;
        }
    }

    fn error_mid_result(&mut self, p: &[u8]) -> WireError {
        match parse_err(p, true) {
            Ok(e) => {
                self.note_error(&e);
                self.io.close();
                WireError::Server(e)
            }
            Err(why) => self.garbled(&format!("an error in the middle of a result ({why})")),
        }
    }

    /// Sends one command and reads its whole reply within the reply deadline.
    async fn exchange(&mut self, command: u8, body: &[u8]) -> Result<Reply, WireError> {
        self.ready()?;
        // Ruling H3: past the time limit nothing more is sent, and no reply is awaited past it.
        let (deadline, limited) = match self.time_limit {
            Some(limit) => {
                let left = limit.left();
                if left.is_zero() {
                    self.time_limit_passed = true;
                    return Err(WireError::Refused(format!(
                        "The time limit of {} (writeTimeoutMs) had passed, so Chopmark sent no further statement.",
                        limit.said()
                    )));
                }
                if left < self.reply_timeout { (left, Some(limit)) } else { (self.reply_timeout, None) }
            }
            None => (self.reply_timeout, None),
        };
        let mut payload = Vec::with_capacity(body.len() + 1);
        payload.push(command);
        payload.extend_from_slice(body);
        self.io.seq = 0;
        self.in_flight = true;
        let run = async {
            self.io.write_packet(&payload).await?;
            self.read_reply().await
        };
        let result = match tokio::time::timeout(deadline, run).await {
            Ok(r) => r,
            Err(_) => {
                self.io.close();
                self.status = None;
                match limited {
                    Some(limit) => {
                        self.time_limit_passed = true;
                        Err(WireError::Lost(format!(
                            "The time limit of {} (writeTimeoutMs) passed while MySQL was still working on a statement. Chopmark closed the connection.",
                            limit.said()
                        )))
                    }
                    None => Err(WireError::Lost(format!("No reply from MySQL within {} seconds. Chopmark closed the connection.", deadline.as_secs_f64()))),
                }
            }
        };
        if result.as_ref().is_err_and(|e| e.conversation_lost()) {
            self.io.close();
        }
        self.in_flight = false;
        if self.io.stream.is_none() {
            let why = match &result {
                Err(e) => format!("the connection ended during a statement in the transaction ({e})"),
                Ok(_) => "the connection ended during a statement in the transaction".to_string(),
            };
            self.lose(&why);
        }
        result
    }

    async fn read_reply(&mut self) -> Result<Reply, WireError> {
        let first = self.io.read_packet(self.budgets.max_packet).await?;
        match first.first().copied() {
            None => Err(self.garbled("an empty packet as a reply")),
            Some(0x00) => {
                let ok = parse_ok(&first).map_err(|why| self.garbled(&why))?;
                self.after_ok(&ok)?;
                self.end_of_reply()?;
                Ok(Reply::Done(ok))
            }
            Some(0xFF) => {
                let e = parse_err(&first, true).map_err(|why| self.garbled(&why))?;
                self.note_error(&e);
                if e.ends_connection() {
                    self.io.close();
                } else {
                    self.end_of_reply()?;
                }
                Err(WireError::Server(e))
            }
            Some(0xFB) => {
                self.io.close();
                Err(WireError::Refused(
                    "MySQL asked Chopmark to send it a file from this machine (a LOAD DATA LOCAL INFILE request). Chopmark never does; it sent nothing and closed the connection.".into(),
                ))
            }
            Some(_) => Ok(Reply::Rows(self.read_rows(&first).await?)),
        }
    }

    async fn read_rows(&mut self, first: &[u8]) -> Result<ResultSet, WireError> {
        let b = self.budgets;
        let count = parse_column_count(first).map_err(|why| self.garbled(&why))?;
        if count > b.max_columns as u64 {
            self.io.close();
            return Err(WireError::TooLarge(format!(
                "MySQL's result has {count} columns, more than the {} Chopmark accepts here. Chopmark closed the connection without reading them.",
                b.max_columns
            )));
        }
        let count = count as usize;
        let mut columns = Vec::with_capacity(count);
        let mut metadata: u64 = 0;
        for _ in 0..count {
            let p = self.io.read_packet(MAX_COLUMN_DEFINITION).await?;
            if p.first() == Some(&0xFF) {
                return Err(self.error_mid_result(&p));
            }
            metadata += p.len() as u64;
            if metadata > b.max_result_bytes {
                self.io.close();
                return Err(WireError::TooLarge(format!(
                    "MySQL's description of its result is larger than the limit of {} bytes. Chopmark stopped reading and closed the connection.",
                    b.max_result_bytes
                )));
            }
            columns.push(parse_column(&p).map_err(|why| self.garbled(&why))?);
        }
        let mut rows: Vec<Vec<Cell>> = Vec::new();
        let mut kept: u64 = metadata;
        let mut cut = false;
        loop {
            let p = self.io.read_packet(b.max_packet).await?;
            match p.first().copied() {
                // The end: an OK with header 0xFE. A row can start with 0xFE only for a
                // first value of 16 MiB or more, which makes the packet longer than this.
                Some(0xFE) if p.len() < MAX_PHYSICAL => {
                    let end = parse_ok(&p).map_err(|why| self.garbled(&format!("the end of a result ({why})")))?;
                    self.after_ok(&end)?;
                    self.end_of_reply()?;
                    return Ok(ResultSet { columns, rows, end, cut });
                }
                Some(0xFF) => return Err(self.error_mid_result(&p)),
                None => return Err(self.garbled("an empty packet where a row was due")),
                Some(_) => {
                    // The whole row is checked, and counted, before any of it is copied.
                    let (spans, size) = row_spans(&p, count).map_err(|why| self.garbled(&why))?;
                    if cut {
                        continue;
                    }
                    let over = if rows.len() as u64 >= b.max_rows {
                        Some(format!("more than {} rows", b.max_rows))
                    } else if size > b.max_row_bytes {
                        Some(format!("a row of {size} bytes, more than the limit of {} for one row", b.max_row_bytes))
                    } else if kept + size > b.max_result_bytes {
                        Some(format!("more than the limit of {} bytes", b.max_result_bytes))
                    } else {
                        None
                    };
                    if let Some(what) = over {
                        match b.over {
                            OverBudget::Stop => {
                                self.io.close();
                                return Err(WireError::TooLarge(format!("MySQL's result has {what}. Chopmark stopped reading and closed the connection.")));
                            }
                            OverBudget::Cut => {
                                cut = true;
                                continue;
                            }
                        }
                    }
                    kept += size;
                    rows.push(match p {
                        Packet::Owned(v) => cells_from_owned(v, &spans),
                        Packet::Shared(b) => spans.iter().map(|s| s.map(|(a, z)| b[a..z].to_vec())).collect(),
                    });
                }
            }
        }
    }

    /// Runs one statement written by Chopmark (text protocol). Transaction control goes
    /// through `start_transaction`, `commit` and `rollback` only.
    pub async fn query(&mut self, sql: &str) -> Result<Reply, WireError> {
        check_statement(sql)?;
        self.exchange(command::QUERY, sql.as_bytes()).await
    }

    /// A statement that returns no rows; its OK packet.
    pub async fn execute(&mut self, sql: &str) -> Result<OkPacket, WireError> {
        match self.query(sql).await? {
            Reply::Done(ok) => Ok(ok),
            Reply::Rows(_) => Err(WireError::Refused("The statement returned rows where Chopmark expected none.".into())),
        }
    }

    /// A statement that returns rows.
    pub async fn select(&mut self, sql: &str) -> Result<ResultSet, WireError> {
        match self.query(sql).await? {
            Reply::Rows(rs) => Ok(rs),
            Reply::Done(_) => Err(WireError::Refused("The statement returned no result where Chopmark expected rows.".into())),
        }
    }

    /// START TRANSACTION READ WRITE or READ ONLY. Refused while a transaction this client
    /// started has not ended. Sent only when the server says autocommit is on and no
    /// transaction is open (after an ERR the client first asks, with `DO 0`); any other
    /// answer closes the connection. Its reply must show the transaction open, autocommit
    /// on, and read only exactly as asked. From here until `commit` or `rollback`, every
    /// reply is checked the same way (`after_ok`).
    pub async fn start_transaction(&mut self, access: Access) -> Result<OkPacket, WireError> {
        if !matches!(self.tx, Tx::None) {
            return Err(WireError::Refused(
                "A transaction this client started has not been ended with commit or rollback; Chopmark does not start another on the same connection.".into(),
            ));
        }
        if self.status.is_none() {
            // After an ERR the flags are unknown: learn them, without starting anything.
            self.exchange(command::QUERY, b"DO 0").await?;
        }
        let Some(s) = self.status else {
            return Err(self.garbled("no status after DO 0"));
        };
        if !s.autocommit() || s.in_transaction() {
            self.io.close();
            return Err(WireError::Refused(format!(
                "MySQL says {} on this connection. Chopmark starts a transaction only with autocommit on and none open (PLAN 6.7); it closed the connection.",
                if !s.autocommit() { "autocommit is off" } else { "a transaction Chopmark did not start is open" }
            )));
        }
        let read_only = access == Access::ReadOnly;
        let sql: &[u8] = if read_only { b"START TRANSACTION READ ONLY" } else { b"START TRANSACTION READ WRITE" };
        let ok = match self.exchange(command::QUERY, sql).await? {
            Reply::Done(ok) => ok,
            Reply::Rows(_) => return Err(self.garbled("rows in reply to START TRANSACTION")),
        };
        let s = ok.status;
        if !s.in_transaction() || !s.autocommit() || s.read_only_transaction() != read_only {
            self.io.close();
            return Err(WireError::TransactionEnded(format!(
                "MySQL answered START TRANSACTION with status {:#06x}, not an open {} transaction with autocommit on. Chopmark closed the connection.",
                s.0,
                if read_only { "read-only" } else { "read-write" }
            )));
        }
        self.tx = Tx::Open { read_only, failed: None, in_doubt: false };
        Ok(ok)
    }

    /// After an ERR inside the transaction, asks with `DO 0` (which changes nothing)
    /// whether MySQL kept the transaction open; its reply's flags settle it (`after_ok`).
    async fn settle(&mut self) {
        if !matches!(self.tx, Tx::Open { in_doubt: true, .. }) {
            return;
        }
        let r = self.exchange(command::QUERY, b"DO 0").await;
        if let (Err(e), Tx::Open { in_doubt: true, .. }) = (&r, &self.tx) {
            let why = format!("after a statement in the transaction failed, Chopmark could not learn whether MySQL kept the transaction open ({e})");
            self.io.close();
            self.lose(&why);
        }
    }

    /// Ends the client's transaction with ROLLBACK, and says what became of it. Never
    /// Committed. NotCommitted whenever every reply had shown the transaction open with
    /// nothing committed: ROLLBACK cannot commit, and if its reply is not a plain OK the
    /// client closes the connection, which makes MySQL roll the transaction back. Unknown
    /// when the server had already ended the transaction (after a deadlock, for example),
    /// when a reply never came back whole, or when no transaction of this client was open.
    /// The connection stays usable only after a plain OK.
    pub async fn rollback(&mut self) -> TxOutcome {
        // ROLLBACK is never held to the time limit (ruling H3): it is how the apply stops.
        let limit = self.time_limit.take();
        let outcome = self.rollback_inner().await;
        self.time_limit = limit;
        outcome
    }

    async fn rollback_inner(&mut self) -> TxOutcome {
        if self.in_flight {
            let _ = self.ready();
        }
        self.settle().await;
        match std::mem::replace(&mut self.tx, Tx::None) {
            Tx::None => TxOutcome::unknown("no transaction started by this client was open on this connection, so ROLLBACK was not sent"),
            Tx::Lost { why, server_error } => {
                self.io.close();
                self.tx = Tx::Lost { why: why.clone(), server_error: server_error.clone() };
                TxOutcome::Unknown { why, server_error }
            }
            Tx::Open { .. } => {
                // Until its reply is read whole: a call dropped meanwhile leaves this, so the next
                // call says ROLLBACK was sent (audit M3-15).
                self.tx = Tx::Lost {
                    why: "ROLLBACK was sent, and the call was dropped before its reply had been read whole".into(),
                    server_error: None,
                };
                let reply = self.exchange(command::QUERY, b"ROLLBACK").await;
                self.tx = Tx::None;
                match reply {
                Ok(Reply::Done(ok)) if !ok.status.in_transaction() && ok.status.autocommit() => {
                    TxOutcome::NotCommitted("MySQL answered ROLLBACK, and every reply before it had shown the transaction open with nothing committed.".into())
                }
                other => {
                    self.io.close();
                    let what = match other {
                        Ok(_) => "an answer other than a plain OK".to_string(),
                        Err(e) => e.to_string(),
                    };
                    TxOutcome::NotCommitted(format!(
                        "Every reply had shown the transaction open with nothing committed, and the client sent nothing after it but ROLLBACK. Its reply was not a plain OK ({what}), so Chopmark closed the connection, which makes MySQL roll the transaction back."
                    ))
                }
                }
            }
        }
    }

    /// Sends COMMIT, if and only if every reply since `start_transaction` showed the
    /// transaction open with autocommit on and no statement in it failed, and says what
    /// became of the transaction (`TxOutcome`). It consumes the connection and closes it
    /// whatever happens (audit M1-7): nothing can be read on it after the reply to COMMIT.
    /// When COMMIT is not sent, the outcome is NotCommitted only if that is certain.
    pub async fn commit(mut self) -> TxOutcome {
        let outcome = self.commit_inner().await;
        self.io.close();
        outcome
    }

    async fn commit_inner(&mut self) -> TxOutcome {
        if self.in_flight {
            let _ = self.ready();
        }
        self.settle().await;
        match &self.tx {
            Tx::None => {
                return TxOutcome::unknown(
                    "no transaction started by this client was open on this connection, so COMMIT was not sent; statements sent outside a transaction were committed as each ran",
                );
            }
            Tx::Lost { why, server_error } => return TxOutcome::Unknown { why: format!("{NOT_SENT}: {why}"), server_error: server_error.clone() },
            Tx::Open { in_doubt: true, failed, .. } => {
                return TxOutcome::Unknown {
                    why: format!("{NOT_SENT}: whether MySQL kept the transaction open is not known"),
                    server_error: failed.clone(),
                };
            }
            Tx::Open { failed: Some(e), .. } => {
                return TxOutcome::NotCommitted(format!(
                    "COMMIT was not sent: a statement in the transaction failed ({e}), and Chopmark does not commit a transaction after a failure. MySQL showed the transaction still open with nothing committed; the connection is closed, which makes MySQL roll it back."
                ));
            }
            Tx::Open { failed: None, in_doubt: false, .. } => {}
        }
        if let Err(e) = self.ready() {
            if let Tx::Lost { why, server_error } = &self.tx {
                return TxOutcome::Unknown { why: format!("{NOT_SENT}: {why}"), server_error: server_error.clone() };
            }
            return TxOutcome::NotCommitted(format!(
                "COMMIT was not sent: {e} Every reply had shown the transaction open with nothing committed, and the connection ended while no command was outstanding, so MySQL rolls the transaction back."
            ));
        }
        match self.status {
            Some(s) if s.in_transaction() && s.autocommit() => {}
            _ => return TxOutcome::unknown(format!("{NOT_SENT}: the last status did not show the transaction open with autocommit on")),
        }
        // Ruling H3: no COMMIT past the apply's time limit. Nothing is outstanding and every
        // reply showed the transaction open, so closing the connection rolls it back.
        if let Some(limit) = self.time_limit
            && limit.left().is_zero()
        {
            self.time_limit_passed = true;
            return TxOutcome::NotCommitted(format!(
                "{COMMIT_PAST_LIMIT} of {} (writeTimeoutMs) had passed. Every reply had shown the transaction open with nothing committed, and the connection is closed while no command is outstanding, which makes MySQL roll the transaction back.",
                limit.said()
            ));
        }
        self.tx = Tx::None;
        self.io.seq = 0;
        self.in_flight = true;
        let deadline = self.reply_timeout;
        let run = async {
            if let Err(e) = self.io.write_packet(b"\x03COMMIT").await {
                return Err(format!("{COMMIT_WRITE_FAILED}, so part or all of it may have reached MySQL ({e})"));
            }
            match self.io.read_packet(MAX_COMMIT_REPLY).await {
                Ok(p) => {
                    // Bytes after the reply, already read or waiting: an end of the
                    // connection right after a plain OK is not one.
                    let after = if self.io.rbuf.is_empty() { self.io.poll_unasked().unwrap_or(0) } else { self.io.rbuf.len() };
                    Ok((p, after))
                }
                Err(e) => Err(format!("no whole reply to COMMIT arrived ({e})")),
            }
        };
        let read = match tokio::time::timeout(deadline, run).await {
            Ok(r) => r,
            Err(_) => Err(format!("no reply to COMMIT arrived within {} seconds", deadline.as_secs_f64())),
        };
        self.in_flight = false;
        match read {
            Ok((p, after)) => judge_commit_reply(&p, after),
            Err(why) => TxOutcome::unknown(why),
        }
    }

    /// COM_PING; its OK (inside the client's transaction, checked as every reply is).
    pub async fn ping(&mut self) -> Result<OkPacket, WireError> {
        match self.exchange(command::PING, b"").await? {
            Reply::Done(ok) => Ok(ok),
            Reply::Rows(_) => Err(self.garbled("rows in reply to a ping")),
        }
    }

    /// Ends the conversation politely (COM_QUIT), waiting at most two seconds.
    pub async fn close(mut self) {
        if self.ready().is_err() {
            return;
        }
        self.io.seq = 0;
        let (data, _) = frames(&[command::QUIT], 0);
        let _ = tokio::time::timeout(Duration::from_secs(2), self.io.write_raw(&data, false)).await;
        self.io.close();
    }

    /// Drops the socket at once, without telling the server.
    pub fn destroy(mut self) {
        self.io.close();
    }
}

/// The first word of a statement, past whitespace and comments. A statement that starts
/// with an executable comment (/*! ... */) or a hint (/*+ ... */) has none: MySQL runs
/// what is inside.
fn first_word(sql: &str) -> Result<String, &'static str> {
    let b = sql.as_bytes();
    let mut i = 0;
    loop {
        // MySQL's white space: tab, line feed, vertical tab, form feed, carriage return and
        // space (audit M3-11; Rust's is_ascii_whitespace leaves out the vertical tab).
        while i < b.len() && matches!(b[i], b'\t' | b'\n' | 0x0b | 0x0c | b'\r' | b' ') {
            i += 1;
        }
        let rest = &b[i..];
        if rest.starts_with(b"/*!") || rest.starts_with(b"/*+") {
            return Err("it starts with an executable comment or a hint, which MySQL runs");
        }
        if rest.starts_with(b"/*") {
            match rest[2..].windows(2).position(|w| w == b"*/") {
                Some(end) => i += 2 + end + 2,
                None => return Err("it starts with a comment that does not end"),
            }
            continue;
        }
        let dash_comment = rest.starts_with(b"--") && rest.get(2).is_none_or(|c| c.is_ascii_whitespace() || c.is_ascii_control());
        if dash_comment || rest.starts_with(b"#") {
            match rest.iter().position(|c| *c == b'\n') {
                Some(end) => i += end + 1,
                None => i = b.len(),
            }
            continue;
        }
        break;
    }
    Ok(b[i..].iter().take_while(|c| c.is_ascii_alphabetic()).map(|c| c.to_ascii_uppercase() as char).collect())
}

/// Refuses what the client never sends: a NUL (values are written as hex by the adapter),
/// transaction control outside its own methods, CALL, PREPARE, EXECUTE and DEALLOCATE (a
/// procedure or a prepared statement can commit and start a new transaction without
/// changing the status flags), HANDLER, and a statement that starts with an executable
/// comment. White space and comments before the first word are skipped as MySQL skips them
/// (audit M1-5, M3-11). A
/// courtesy against mistakes in Chopmark's own SQL; the read tool's boundary is the
/// adapter's wrapper and the accounts' privileges, not this.
fn check_statement(sql: &str) -> Result<(), WireError> {
    if sql.contains('\0') {
        return Err(WireError::Refused("The statement holds a NUL character; Chopmark does not send it.".into()));
    }
    let first = first_word(sql).map_err(|why| WireError::Refused(format!("Chopmark's MySQL client does not send this statement: {why}. Nothing was sent.")))?;
    if matches!(first.as_str(), "BEGIN" | "START" | "COMMIT" | "ROLLBACK" | "XA") {
        return Err(WireError::Refused(format!(
            "Chopmark's MySQL client sends {first} only through its own methods (start_transaction, commit, rollback), which check the server's transaction state. Nothing was sent."
        )));
    }
    // A procedure, or a prepared statement, can commit and start a new transaction without
    // changing the status flags (audit M3-11); HANDLER reads outside the statement's snapshot.
    if matches!(first.as_str(), "CALL" | "PREPARE" | "EXECUTE" | "DEALLOCATE" | "HANDLER") {
        return Err(WireError::Refused(format!("Chopmark's MySQL client never sends {first}. Nothing was sent.")));
    }
    Ok(())
}

// ---- cancel ------------------------------------------------------------------------

/// One run of a MySQL server, as any account can tell it from another (ruling R4-5): the second
/// the server process started in. It is the time the statement began, NOW(), minus the server's
/// Uptime, which MySQL also counts to the time the statement began (measured on 26.10, audit
/// M7-32): so neither a change of the clock nor the time the statement takes to reach that
/// expression moves it (SYSDATE(), read as the expression is reached, did). It needs the
/// session's @@timestamp at its default, which Chopmark's sessions never set. A thread id means
/// something only within one run: after a restart the ids start again, and the same number is
/// another session.
///
/// Two readings on one run are the same number; one second of difference is still taken as one
/// run, for a rounding Chopmark has not seen. So two runs are told apart when their starts are
/// two seconds or more apart; a server that was started, took a connection of Chopmark's, was
/// stopped and was started again within two seconds is the stated limit (docs/NOTES.md).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ServerRun(i64);

impl ServerRun {
    /// The expression that gives the run; performance_schema.global_status is one of the tables
    /// MySQL shows every account.
    pub const VALUE_SQL: &'static str = "(SELECT UNIX_TIMESTAMP(NOW()) - VARIABLE_VALUE FROM performance_schema.global_status WHERE VARIABLE_NAME = 'Uptime')";

    /// From the expression's value as MySQL sends it.
    pub fn parse(cell: Option<&[u8]>) -> Option<ServerRun> {
        let text = std::str::from_utf8(cell?).ok()?;
        let n: f64 = text.trim().parse().ok()?;
        (n.is_finite() && n.abs() < 1e15).then(|| ServerRun(n.round() as i64))
    }

    /// Whether two readings are of one run of the server.
    pub fn same(self, other: ServerRun) -> bool {
        (self.0 - other.0).abs() <= 1
    }
}

/// What identifies a connection's thread in the server (ruling R4-5): its id, the run of the
/// server it was opened on, and how to log in again as the same account (which may see and
/// kill its own threads without any privilege).
#[derive(Clone)]
pub struct CancelKey {
    spec: Arc<ConnectSpec>,
    connection_id: u64,
    run: Option<ServerRun>,
}

impl CancelKey {
    pub fn connection_id(&self) -> u64 {
        self.connection_id
    }

    /// How to log in again as the connection's account.
    pub fn spec(&self) -> Arc<ConnectSpec> {
        self.spec.clone()
    }

    /// The run of the server the connection was opened on; None when it was not read.
    pub fn run(&self) -> Option<ServerRun> {
        self.run
    }
}

/// What became of the KILL that ends a cancelled statement's connection, so that what the
/// agent is told is true (audit M5-42, review R6b-6).
#[derive(Clone, Debug, PartialEq)]
pub enum Killed {
    /// MySQL answered the KILL with OK.
    Done,
    /// MySQL lists no such thread: the connection had already ended. No KILL was needed.
    Gone,
    /// The server was restarted since the connection was opened, so the connection ended with
    /// the old server. No KILL was sent: the id now belongs to no session, or to another one.
    Restarted,
    /// No KILL was written: no connection could be opened, the thread could not be looked up,
    /// or Chopmark cannot show that the thread is its own. Chopmark keeps trying.
    NotSent(String),
    /// Chopmark tried to send the KILL and got no OK for it: the write failed, no answer came in
    /// time, or MySQL refused it. It is sent again while MySQL lists the thread.
    NotConfirmed(String),
}

impl Killed {
    /// Whether the thread is known to be gone.
    pub fn gone(&self) -> bool {
        matches!(self, Killed::Gone | Killed::Restarted)
    }
}

/// What the control connection sees of a thread.
#[derive(Debug, PartialEq)]
enum Seen {
    /// Listed, on the run of the server the thread was opened on: it is that session.
    Listed,
    /// Not listed on that run.
    Gone,
    /// The server now runs another run than the thread's.
    OtherRun,
    /// Could not be asked.
    Unknown(String),
}

/// The control connection's question about a thread: how many threads have this id, never
/// counting the control connection itself (after a restart it can be given the very id it asks
/// about; audit M6-33), and which run of the server answers. An account sees its own threads in
/// information_schema.PROCESSLIST with no privilege.
fn look_sql(id: u64) -> String {
    format!("SELECT COUNT(*), {} FROM information_schema.PROCESSLIST WHERE ID = {id} AND ID <> CONNECTION_ID()", ServerRun::VALUE_SQL)
}

/// What the answer to `look_sql` says of a thread opened on `run`.
fn seen_from(row: Option<&Vec<Cell>>, run: Option<ServerRun>) -> Seen {
    let Some(row) = row else { return Seen::Unknown("MySQL gave no answer about its threads".into()) };
    let listed = match row.first().and_then(|c| c.as_deref()).and_then(|b| std::str::from_utf8(b).ok()).and_then(|t| t.parse::<u64>().ok()) {
        Some(n) => n > 0,
        None => return Seen::Unknown("MySQL's answer about its threads could not be read".into()),
    };
    let Some(now) = ServerRun::parse(row.get(1).and_then(|c| c.as_deref())) else {
        return Seen::Unknown("MySQL did not say since when it runs (its Uptime)".into());
    };
    match run {
        // A thread whose run was never read cannot be shown to be Chopmark's own: it is watched
        // by its id, and never killed.
        None if listed => Seen::Unknown("Chopmark did not read which run of the server the connection was opened on, so it cannot show that the thread is its own".into()),
        None => Seen::Gone,
        Some(r) if !r.same(now) => Seen::OtherRun,
        Some(_) if listed => Seen::Listed,
        Some(_) => Seen::Gone,
    }
}

/// One connection of an account, shared by every cancellation of that account (ruling R3-1):
/// the KILLs and the watch for killed threads go through it one at a time, so cancelling never
/// takes more than one connection however many statements are cancelled at once. It is opened
/// when a cancellation needs it and closed when none is left. The reader's connection limit is
/// the read permits plus 2: one for this, one to spare.
///
/// Every KILL is guarded (ruling R4-5): on the same connection, right before it, Chopmark asks
/// whether the id is listed on the run of the server the thread was opened on. Within one run
/// MySQL gives an id to one session only, and the connection that asked is on that run for as
/// long as it lives, so the KILL cannot reach another session.
pub struct Control {
    spec: Arc<ConnectSpec>,
    conn: tokio::sync::Mutex<Option<Conn>>,
    users: std::sync::atomic::AtomicUsize,
}

impl Control {
    pub fn new(spec: Arc<ConnectSpec>) -> Arc<Control> {
        Arc::new(Control { spec, conn: tokio::sync::Mutex::new(None), users: std::sync::atomic::AtomicUsize::new(0) })
    }

    /// The control connection, opened if there is none; the error when it cannot be.
    async fn connected<'a>(&self, slot: &'a mut Option<Conn>) -> Result<&'a mut Conn, String> {
        if slot.as_ref().is_none_or(|c| !c.is_open()) {
            if let Some(old) = slot.take() {
                old.destroy();
            }
            match tokio::time::timeout(KILL_WAIT, Conn::connect(self.spec.clone())).await {
                Ok(Ok(mut c)) => {
                    c.set_reply_timeout(KILL_WAIT);
                    *slot = Some(c);
                }
                Ok(Err(e)) => return Err(e.to_string()),
                Err(_) => return Err(format!("no connection within {} seconds", KILL_WAIT.as_secs())),
            }
        }
        Ok(slot.as_mut().expect("connected"))
    }

    /// Asks on the control connection what MySQL shows of the thread.
    async fn look_in(&self, slot: &mut Option<Conn>, key: &CancelKey) -> Seen {
        let conn = match self.connected(slot).await {
            Ok(c) => c,
            Err(e) => return Seen::Unknown(e),
        };
        match tokio::time::timeout(KILL_WAIT, conn.select(&look_sql(key.connection_id))).await {
            Ok(Ok(rs)) => seen_from(rs.rows.first(), key.run),
            Ok(Err(e)) => {
                if !matches!(e, WireError::Server(_)) {
                    slot.take().map(Conn::destroy);
                }
                Seen::Unknown(e.to_string())
            }
            Err(_) => {
                slot.take().map(Conn::destroy);
                Seen::Unknown(format!("no answer within {} seconds", KILL_WAIT.as_secs()))
            }
        }
    }

    /// Whether MySQL still lists the thread, on the run it was opened on; None when it could not
    /// be asked.
    pub async fn listed(&self, key: &CancelKey) -> Option<bool> {
        let mut slot = self.conn.lock().await;
        match self.look_in(&mut slot, key).await {
            Seen::Listed => Some(true),
            Seen::Gone | Seen::OtherRun => Some(false),
            Seen::Unknown(_) => None,
        }
    }

    /// Looks the thread up and, only when it is listed on its own run, sends `KILL <id>` (KILL
    /// CONNECTION) on the same connection: it ends the session (MySQL rolls its transaction
    /// back) and stops the statement where MySQL checks for a kill. MySQL does not check inside
    /// one function call or one comparison (audit M4-9, M6-32): such a statement runs on until
    /// that ends, and the thread stays listed until then.
    pub async fn end(&self, key: &CancelKey) -> Killed {
        let mut slot = self.conn.lock().await;
        match self.look_in(&mut slot, key).await {
            Seen::Gone => return Killed::Gone,
            Seen::OtherRun => return Killed::Restarted,
            Seen::Unknown(why) => return Killed::NotSent(why),
            Seen::Listed => {}
        }
        let Some(conn) = slot.as_mut() else { return Killed::NotSent("the control connection closed".into()) };
        let result = tokio::time::timeout(KILL_WAIT, conn.execute(&format!("KILL {}", key.connection_id))).await;
        match result {
            Ok(Ok(_)) => Killed::Done,
            Ok(Err(WireError::Server(e))) if e.code == 1094 => Killed::Gone,
            Ok(Err(e)) => {
                if !matches!(e, WireError::Server(_)) {
                    slot.take().map(Conn::destroy);
                }
                Killed::NotConfirmed(e.to_string())
            }
            Err(_) => {
                slot.take().map(Conn::destroy);
                Killed::NotConfirmed(format!("no answer within {} seconds", KILL_WAIT.as_secs()))
            }
        }
    }

    fn enter(&self) {
        self.users.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }

    async fn leave(&self) {
        if self.users.fetch_sub(1, std::sync::atomic::Ordering::SeqCst) == 1 {
            let mut slot = self.conn.lock().await;
            if self.users.load(std::sync::atomic::Ordering::SeqCst) == 0
                && let Some(c) = slot.take()
            {
                c.close().await;
            }
        }
    }

    /// How many cancellations use the control connection now (for tests).
    pub fn users(&self) -> usize {
        self.users.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// `end`, then a wait of at most `limit` while MySQL still lists the thread on its run,
    /// counted as a use of the control connection, so the connection is closed once no one needs
    /// it (ruling R4-4: the session an apply left, ended once and again in each recovery round).
    /// The KILL's answer, and whether the thread is known to be gone.
    pub async fn end_and_wait(&self, key: &CancelKey, limit: Duration) -> (Killed, bool) {
        // A caller dropped while it waits gives its count back (the connection is then closed by
        // the next one that leaves).
        struct Using<'a>(&'a Control, bool);
        impl Drop for Using<'_> {
            fn drop(&mut self) {
                if !self.1 {
                    self.0.users.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
                }
            }
        }
        self.enter();
        let mut using = Using(self, false);
        let first = self.end(key).await;
        let mut gone = first.gone();
        let until = tokio::time::Instant::now() + limit;
        while !gone && tokio::time::Instant::now() < until {
            tokio::time::sleep(STOP_POLL).await;
            gone = self.listed(key).await == Some(false);
        }
        using.1 = true;
        self.leave().await;
        (first, gone)
    }

    /// Ends a cancelled statement's connection, in a task of its own (review R6b-4): the KILL,
    /// then the permit held until MySQL no longer lists the thread on its run, for as long as
    /// that takes. A caller that is dropped while it waits for the answer loses only the
    /// sentence: the task still sends the KILL, still holds the permit, and still gives the
    /// control connection back. A KILL that got no OK is sent again at each look while the
    /// thread is listed (review R6b-6).
    pub async fn cancel(self: &Arc<Control>, key: CancelKey, permit: Option<tokio::sync::OwnedSemaphorePermit>) -> Killed {
        let (said, hears) = tokio::sync::oneshot::channel();
        self.cancel_in_background(key, permit, Some(said));
        hears.await.unwrap_or_else(|_| Killed::NotSent("the task that sends the KILL ended before it answered".into()))
    }

    /// The same without waiting for the first answer. Must be called inside a tokio runtime.
    pub fn cancel_in_background(self: &Arc<Control>, key: CancelKey, permit: Option<tokio::sync::OwnedSemaphorePermit>, said: Option<tokio::sync::oneshot::Sender<Killed>>) {
        let control = self.clone();
        control.enter();
        tokio::spawn(async move {
            let first = control.end(&key).await;
            let mut confirmed = first == Killed::Done;
            let gone = first.gone();
            if let Some(said) = said {
                let _ = said.send(first);
            }
            let started = tokio::time::Instant::now();
            if !gone {
                loop {
                    // A thread whose KILL was confirmed is usually gone in milliseconds: look often
                    // at first. A KILL that got no OK is sent again four times a second.
                    tokio::time::sleep(if confirmed && started.elapsed() < Duration::from_secs(2) { STOP_POLL } else { STOP_POLL * 25 }).await;
                    if confirmed {
                        if control.listed(&key).await == Some(false) {
                            break;
                        }
                    } else {
                        match control.end(&key).await {
                            Killed::Done => confirmed = true,
                            k if k.gone() => break,
                            _ => {}
                        }
                    }
                }
            }
            drop(permit);
            control.leave().await;
        });
    }
}

/// Holds a permit for database work until the work's statement is known to have stopped
/// (as the Postgres client's guard, design section 22.4). `done` when the work ended and
/// its connection is closed; `cancel` when Chopmark stops waiting: KILL CONNECTION through the
/// account's control connection, then the permit is held in the background until MySQL no
/// longer lists the thread, however long that is (audit M4-9, M5-41: a killed statement can run
/// on); dropped (the request was dropped): the same, all in the background. So at most
/// maxConcurrentDatabaseWork of the agent's statements run at once, stopped or not.
pub struct CancelGuard {
    key: Option<CancelKey>,
    permit: Option<tokio::sync::OwnedSemaphorePermit>,
    control: Arc<Control>,
}

impl CancelGuard {
    pub fn new(key: Option<CancelKey>, permit: Option<tokio::sync::OwnedSemaphorePermit>, control: Arc<Control>) -> CancelGuard {
        CancelGuard { key, permit, control }
    }

    pub fn done(mut self) {
        self.key = None;
    }

    /// The KILL, and what became of it; the permit is then held until the thread is gone. The
    /// work is handed to its own task before anything is awaited, so dropping this call (the
    /// agent's request went away) changes nothing but who hears the answer.
    pub async fn cancel(mut self) -> Killed {
        let permit = self.permit.take();
        match self.key.take() {
            Some(key) => self.control.cancel(key, permit).await,
            None => Killed::Gone,
        }
    }
}

impl Drop for CancelGuard {
    fn drop(&mut self) {
        let Some(key) = self.key.take() else { return };
        let permit = self.permit.take();
        if tokio::runtime::Handle::try_current().is_ok() {
            self.control.cancel_in_background(key, permit, None);
        }
    }
}

#[cfg(test)]
mod watch_tests {
    use super::*;

    fn row(count: &str, run: Option<&str>) -> Vec<Cell> {
        vec![Some(count.as_bytes().to_vec()), run.map(|r| r.as_bytes().to_vec())]
    }

    #[test]
    fn r4_5_a_thread_is_its_id_and_the_run_of_the_server_it_was_opened_on() {
        let run = ServerRun::parse(Some(b"1797596123")).unwrap();
        // MySQL gives the difference of a number and a text as a double.
        assert_eq!(ServerRun::parse(Some(b"1.797596123E9")), Some(run));
        assert_eq!(ServerRun::parse(Some(b"1797596123.0")), Some(run));
        assert_eq!(ServerRun::parse(None), None);
        assert_eq!(ServerRun::parse(Some(b"")), None);
        assert_eq!(ServerRun::parse(Some(b"abc")), None);
        assert_eq!(ServerRun::parse(Some(b"1e300")), None);
        // Two readings on one run differ by at most one second; two seconds is another run.
        assert!(run.same(ServerRun(run.0 + 1)) && run.same(ServerRun(run.0 - 1)) && run.same(run));
        assert!(!run.same(ServerRun(run.0 + 2)) && !run.same(ServerRun(run.0 - 2)));
        // Listed on its own run: it is that session.
        assert_eq!(seen_from(Some(&row("1", Some("1797596123"))), Some(run)), Seen::Listed);
        assert_eq!(seen_from(Some(&row("1", Some("1797596124"))), Some(run)), Seen::Listed);
        assert_eq!(seen_from(Some(&row("0", Some("1797596123"))), Some(run)), Seen::Gone);
        // After a restart the id is another session's, listed or not (audit M6-33): never killed,
        // never waited for.
        assert_eq!(seen_from(Some(&row("1", Some("1797599999"))), Some(run)), Seen::OtherRun);
        assert_eq!(seen_from(Some(&row("0", Some("1797599999"))), Some(run)), Seen::OtherRun);
        // What cannot be read decides nothing.
        assert!(matches!(seen_from(None, Some(run)), Seen::Unknown(_)));
        assert!(matches!(seen_from(Some(&row("x", Some("1797596123"))), Some(run)), Seen::Unknown(_)));
        assert!(matches!(seen_from(Some(&row("1", None)), Some(run)), Seen::Unknown(_)));
        assert!(matches!(seen_from(Some(&vec![]), Some(run)), Seen::Unknown(_)));
        // A thread whose run was never read is not shown to be Chopmark's own: no KILL.
        assert!(matches!(seen_from(Some(&row("1", Some("1797596123"))), None), Seen::Unknown(_)));
        assert_eq!(seen_from(Some(&row("0", Some("1797596123"))), None), Seen::Gone);
    }

    #[test]
    fn r4_5_the_control_connection_never_counts_itself() {
        let sql = look_sql(8);
        assert!(sql.contains("WHERE ID = 8 AND ID <> CONNECTION_ID()"), "{sql}");
        // One statement gives the listing and the run, so both are of one moment on one server.
        assert!(sql.starts_with("SELECT COUNT(*), (SELECT UNIX_TIMESTAMP(NOW()) - VARIABLE_VALUE FROM performance_schema.global_status WHERE VARIABLE_NAME = 'Uptime') FROM information_schema.PROCESSLIST "), "{sql}");
        check_statement(&sql).unwrap();
    }

    #[test]
    fn b2_only_an_ok_counts_as_a_kill_that_arrived() {
        assert!(Killed::Gone.gone() && Killed::Restarted.gone());
        for k in [Killed::Done, Killed::NotSent("e".into()), Killed::NotConfirmed("e".into())] {
            assert!(!k.gone(), "{k:?}");
        }
    }

    /// A request dropped while the KILL is awaited (review R6b-4): the task that sends it lives
    /// on, keeps the permit while the thread cannot be shown gone, and gives the control
    /// connection's count back when it ends. Here no server answers at all.
    #[tokio::test]
    async fn b2_a_dropped_cancel_keeps_the_permit_and_does_not_leak_the_control_count() {
        let dir = std::env::temp_dir().join(format!("chopmark-b2-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("none.sock");
        let mut url = super::super::url::MySqlUrl::parse("mysql://u@/?socket=/placeholder").unwrap();
        let uid = {
            use std::os::unix::fs::MetadataExt;
            std::fs::metadata(".").unwrap().uid()
        };
        url.place = super::super::url::Place::Socket { path: path.to_string_lossy().into_owned(), peer_uid: Some(uid) };
        let spec = Arc::new(ConnectSpec::new(url).unwrap());
        let control = Control::new(spec.clone());
        let semaphore = Arc::new(tokio::sync::Semaphore::new(1));
        let permit = semaphore.clone().acquire_owned().await.unwrap();
        let key = CancelKey { spec, connection_id: 8, run: Some(ServerRun(1)) };
        let guard = CancelGuard::new(Some(key), Some(permit), control.clone());
        // The caller is dropped at once: it polls the cancel once and goes away.
        let cancel = guard.cancel();
        tokio::pin!(cancel);
        assert!(futures_poll_once(cancel.as_mut()).await.is_none(), "the first answer needs a connection");
        drop(cancel);
        tokio::time::sleep(Duration::from_millis(100)).await;
        // The thread cannot be shown gone (nothing answers), so the slot stays in use, and the
        // watch is still counted.
        assert_eq!(semaphore.available_permits(), 0, "the permit must stay with the task");
        assert_eq!(control.users(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Polls a future once; its value when it was ready.
    async fn futures_poll_once<F: std::future::Future>(f: std::pin::Pin<&mut F>) -> Option<F::Output> {
        let mut f = Some(f);
        std::future::poll_fn(move |cx| {
            let fut = f.take().expect("polled once");
            match fut.poll(cx) {
                std::task::Poll::Ready(v) => std::task::Poll::Ready(Some(v)),
                std::task::Poll::Pending => std::task::Poll::Ready(None),
            }
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::super::auth::caps;
    use super::*;

    use tokio::net::UnixStream;

    // ---- packet builders (the server's side) ----

    pub(super) fn lenenc(n: u64) -> Vec<u8> {
        match n {
            0..=0xFA => vec![n as u8],
            0xFB..=0xFFFF => [&[0xFC][..], &(n as u16).to_le_bytes()].concat(),
            0x1_0000..=0xFF_FFFF => [&[0xFD][..], &(n as u32).to_le_bytes()[..3]].concat(),
            _ => [&[0xFE][..], &n.to_le_bytes()].concat(),
        }
    }

    pub(super) fn lstr(b: &[u8]) -> Vec<u8> {
        [lenenc(b.len() as u64), b.to_vec()].concat()
    }

    pub(super) fn ok_payload(header: u8, affected: u64, insert_id: u64, status: u16, info: &[u8]) -> Vec<u8> {
        [vec![header], lenenc(affected), lenenc(insert_id), status.to_le_bytes().to_vec(), 0u16.to_le_bytes().to_vec(), info.to_vec()].concat()
    }

    pub(super) fn ok(status: u16) -> Vec<u8> {
        ok_payload(0x00, 0, 0, status, b"")
    }

    pub(super) fn end(status: u16) -> Vec<u8> {
        ok_payload(0xFE, 0, 0, status, b"")
    }

    pub(super) fn err(code: u16, state: &str, message: &str) -> Vec<u8> {
        [vec![0xFF], code.to_le_bytes().to_vec(), b"#".to_vec(), state.as_bytes().to_vec(), message.as_bytes().to_vec()].concat()
    }

    pub(super) fn coldef(name: &str, column_type: u8, collation: u16) -> Vec<u8> {
        [
            lstr(b"def"),
            lstr(b"app"),
            lstr(b"t"),
            lstr(b"t"),
            lstr(name.as_bytes()),
            lstr(name.as_bytes()),
            vec![0x0C],
            collation.to_le_bytes().to_vec(),
            1024u32.to_le_bytes().to_vec(),
            vec![column_type],
            0u16.to_le_bytes().to_vec(),
            vec![0],
            vec![0, 0],
        ]
        .concat()
    }

    pub(super) fn row(cells: &[Option<&[u8]>]) -> Vec<u8> {
        cells.iter().flat_map(|c| c.map_or(vec![0xFB], lstr)).collect()
    }

    /// A whole reply as bytes: packets framed from sequence id 1.
    pub(super) fn reply(packets: &[Vec<u8>]) -> Vec<u8> {
        let mut seq = 1u8;
        let mut out = Vec::new();
        for p in packets {
            let (bytes, next) = frames(p, seq);
            out.extend_from_slice(&bytes);
            seq = next;
        }
        out
    }

    /// A result set: count, definitions, rows, the 0xFE end.
    pub(super) fn result(columns: &[(&str, u8, u16)], rows: &[Vec<Option<&[u8]>>], status: u16) -> Vec<Vec<u8>> {
        let mut packets = vec![lenenc(columns.len() as u64)];
        packets.extend(columns.iter().map(|(n, t, c)| coldef(n, *t, *c)));
        packets.extend(rows.iter().map(|r| row(r)));
        packets.push(end(status));
        packets
    }

    const PASSWORD: &str = "Zq7xWvKpPt9LmQr";

    fn test_spec() -> Arc<ConnectSpec> {
        let url = MySqlUrl::parse(&format!("mysql://u:{PASSWORD}@/db?socket=/nonexistent/m.sock&socket-peer-uid=0")).unwrap();
        Arc::new(ConnectSpec::new(url).unwrap())
    }

    /// A connection as it is after a login, over one end of a socket pair.
    fn logged_in(stream: UnixStream) -> Conn {
        Conn {
            io: Io::new(Stream::Unix(stream), Duration::from_secs(5)),
            spec: test_spec(),
            connection_id: 7,
            server_version: "test".into(),
            flags: caps::ALWAYS,
            login_path: LoginPath::FastAuth,
            status: Some(StatusFlags(status::AUTOCOMMIT)),
            in_flight: false,
            tx: Tx::None,
            budgets: Budgets::default(),
            reply_timeout: Duration::from_secs(5),
            run: None,
            time_limit: None,
            time_limit_passed: false,
        }
    }

    /// Reads one physical packet from the client: (sequence id, payload).
    async fn read_one(s: &mut UnixStream) -> Option<(u8, Vec<u8>)> {
        let mut head = [0u8; 4];
        s.read_exact(&mut head).await.ok()?;
        let len = u32::from_le_bytes([head[0], head[1], head[2], 0]) as usize;
        let mut body = vec![0u8; len];
        s.read_exact(&mut body).await.ok()?;
        Some((head[3], body))
    }

    /// The client's end does `act`; the server's reads one command, answers `answer`,
    /// closes its sending side, and returns everything the client sent after the command.
    async fn against<T>(answer: Vec<u8>, conn_setup: impl FnOnce(&mut Conn), act: impl AsyncFnOnce(&mut Conn) -> T) -> (T, bool, Vec<u8>) {
        let (client, mut server) = UnixStream::pair().unwrap();
        let mut conn = logged_in(client);
        conn_setup(&mut conn);
        let srv = tokio::spawn(async move {
            let _command = read_one(&mut server).await;
            let _ = server.write_all(&answer).await;
            let _ = server.shutdown().await;
            let mut rest = Vec::new();
            let _ = tokio::time::timeout(Duration::from_secs(5), server.read_to_end(&mut rest)).await;
            rest
        });
        let out = act(&mut conn).await;
        let open = conn.is_open();
        conn.destroy();
        let rest = srv.await.unwrap();
        (out, open, rest)
    }

    async fn query_with(answer: Vec<u8>, budgets: Budgets) -> (Result<Reply, WireError>, bool, Vec<u8>) {
        against(answer, |c| c.budgets = budgets, async |c: &mut Conn| c.query("SELECT x").await).await
    }

    async fn query(answer: Vec<u8>) -> (Result<Reply, WireError>, bool, Vec<u8>) {
        query_with(answer, Budgets::default()).await
    }

    // ---- pure parsers ----

    #[test]
    fn length_encoded_integers_at_every_boundary() {
        let cases: &[(&[u8], Result<LenEnc, ()>)] = &[
            (&[0x00], Ok(LenEnc::Int(0))),
            (&[0xFA], Ok(LenEnc::Int(250))),
            (&[0xFB], Ok(LenEnc::Null)),
            (&[0xFC, 0xFB, 0x00], Ok(LenEnc::Int(251))),
            (&[0xFC, 0xFF, 0xFF], Ok(LenEnc::Int(65_535))),
            (&[0xFD, 0x00, 0x00, 0x01], Ok(LenEnc::Int(65_536))),
            (&[0xFD, 0xFF, 0xFF, 0xFF], Ok(LenEnc::Int(16_777_215))),
            (&[0xFE, 0, 0, 0, 1, 0, 0, 0, 0], Ok(LenEnc::Int(16_777_216))),
            (&[0xFE, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF], Ok(LenEnc::Int(u64::MAX))),
            // Not minimal, as MySQL never writes it, but well formed.
            (&[0xFC, 0x05, 0x00], Ok(LenEnc::Int(5))),
            (&[0xFF], Err(())),
            (&[], Err(())),
            (&[0xFC], Err(())),
            (&[0xFC, 0x01], Err(())),
            (&[0xFD, 0x01, 0x02], Err(())),
            (&[0xFE, 1, 2, 3, 4, 5, 6, 7], Err(())),
        ];
        for (bytes, expected) in cases {
            let got = Reader::new(bytes).lenenc().map_err(|_| ());
            assert_eq!(&got, expected, "{bytes:02x?}");
        }
        for n in [0u64, 250, 251, 65_535, 65_536, 16_777_215, 16_777_216, u64::MAX] {
            assert_eq!(Reader::new(&lenenc(n)).lenenc_int().unwrap(), n);
        }
        assert!(Reader::new(&[0xFB]).lenenc_int().unwrap_err().contains("NULL"));
        // A string whose length runs past the packet, at each width.
        for bytes in [
            &[0x05, b'a', b'b'][..],
            &[0xFC, 0x00, 0x01, b'a'],
            &[0xFD, 0, 0, 1, b'a'],
            &[0xFE, 0, 0, 0, 0, 0, 0, 0, 0x80, b'a'],
            &[0xFE, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF],
        ] {
            assert!(Reader::new(bytes).lenenc_bytes().unwrap_err().contains("runs past"), "{bytes:02x?}");
        }
    }

    #[test]
    fn ok_err_column_and_row_packets() {
        // OK as MySQL 26.10 sends it after an UPDATE: the text with a length in front.
        let info = b"Rows matched: 1  Changed: 0  Warnings: 0";
        let p = ok_payload(0x00, 1, 0, 3, &lstr(info));
        let ok = parse_ok(&p).unwrap();
        assert_eq!((ok.affected_rows, ok.last_insert_id, ok.status, ok.warnings, ok.info.as_slice()), (1, 0, StatusFlags(3), 0, &info[..]));
        assert!(ok.status.in_transaction() && ok.status.autocommit() && !ok.status.more_results());
        // The text without a length is kept as it is.
        assert_eq!(parse_ok(&ok_payload(0x00, 0, 0, 2, b"plain")).unwrap().info, b"plain");
        assert_eq!(parse_ok(&ok_payload(0x00, u64::MAX, 1 << 40, 2, b"")).unwrap().affected_rows, u64::MAX);
        assert_eq!(parse_ok(&end(0x2003)).unwrap().status, StatusFlags(0x2003));
        assert!(parse_ok(&[0x01, 0, 0, 2, 0, 0, 0]).is_err());
        // ERR, logged in and before.
        let e = parse_err(&err(1062, "23000", "Duplicate entry '1' for key 't.PRIMARY'"), true).unwrap();
        assert_eq!((e.code, e.sql_state.as_str(), e.message.as_str()), (1062, "23000", "Duplicate entry '1' for key 't.PRIMARY'"));
        assert_eq!(e.to_string(), "Duplicate entry '1' for key 't.PRIMARY' (MySQL error 1062, SQLSTATE 23000)");
        let early = [&[0xFF, 0x10, 0x04][..], b"Too many connections"].concat();
        assert_eq!(parse_err(&early, false).unwrap().sql_state, "HY000");
        assert!(parse_err(&early, true).is_err());
        assert!(parse_err(&[0xFF, 0xFF, 0xFF, b'x'], false).unwrap_err().contains("progress"));
        assert!(parse_err(&[0xFF, 1, 0, b'#', b'4', b'2', b'\x1b', b'0', b'0'], true).is_err());
        // Control characters in a message are replaced, newlines too (audit M1-8).
        let m = parse_err(&err(1064, "42000", "near 'x'\nat line 1\x1b[31m"), true).unwrap().message;
        assert_eq!(m, "near 'x'\u{FFFD}at line 1\u{FFFD}[31m");
        // A huge message is cut.
        let long = parse_err(&err(1, "HY000", &"x".repeat(ERROR_KEEP + 10)), true).unwrap().message;
        assert!(long.len() < ERROR_KEEP + 200 && long.contains("cut"));
        // Column definitions.
        let c = parse_column(&coldef("id", column_type::LONG, 63)).unwrap();
        assert_eq!((c.name.as_slice(), c.column_type, c.collation, c.schema.as_slice(), c.is_binary()), (&b"id"[..], column_type::LONG, 63, &b"app"[..], true));
        let mut bad = coldef("id", 3, 255);
        bad.push(0);
        assert!(parse_column(&bad).unwrap_err().contains("after its last field"));
        let mut bad = coldef("id", 3, 255);
        let at = bad.iter().position(|b| *b == 0x0C).unwrap();
        bad[at] = 0x0D;
        assert!(parse_column(&bad).unwrap_err().contains("12 bytes"));
        let bad = [lstr(b"xyz"), coldef("id", 3, 255)[4..].to_vec()].concat();
        assert!(parse_column(&bad).unwrap_err().contains("def"));
        // Rows: NULL, empty, every byte value, a 4-byte character.
        let all: Vec<u8> = (0..=255u8).collect();
        let cells = parse_row(&row(&[None, Some(b""), Some(&all), Some("😀".as_bytes())]), 4).unwrap();
        assert_eq!(cells, vec![None, Some(vec![]), Some(all.clone()), Some(vec![0xF0, 0x9F, 0x98, 0x80])]);
        assert!(parse_row(&row(&[Some(b"a")]), 2).is_err(), "too few values");
        assert!(parse_row(&row(&[Some(b"a"), Some(b"b")]), 1).unwrap_err().contains("after its 1 values"), "too many");
        assert!(parse_row(&[0x09, b'a'], 1).unwrap_err().contains("runs past"), "a length that lies");
        assert!(parse_row(&[0xFF], 1).is_err());
        // Column counts.
        assert_eq!(parse_column_count(&[0x03]).unwrap(), 3);
        assert!(parse_column_count(&[0xFC, 0x00, 0x00]).unwrap_err().contains("no columns"));
        assert!(parse_column_count(&[0x03, 0x00]).is_err());
        assert_eq!(parse_column_count(&lenenc(5_000_000)).unwrap(), 5_000_000);
    }

    #[test]
    fn every_truncation_of_every_valid_packet_is_an_error() {
        let all: Vec<u8> = (0..=255u8).collect();
        let packets: Vec<(&str, Vec<u8>)> = vec![
            ("ok", ok_payload(0x00, 300, 70_000, 3, b"")),
            ("err", err(1205, "HY000", "Lock wait timeout exceeded")),
            ("column", coldef("name", column_type::VAR_STRING, 255)),
            ("row", row(&[Some(&all), None, Some(b"x")])),
        ];
        for (what, p) in packets {
            for n in 0..p.len() {
                let cut = &p[..n];
                let failed = match what {
                    "ok" => parse_ok(cut).is_err(),
                    // 0xFF, the code, '#' and the state alone is an ERR with an empty message.
                    "err" => parse_err(cut, true).is_err() || n >= 9,
                    "column" => parse_column(cut).is_err(),
                    _ => parse_row(cut, 3).is_err(),
                };
                assert!(failed, "{what} truncated to {n} bytes was accepted");
            }
        }
    }

    #[test]
    fn frames_split_at_16_mib() {
        let (f, next) = frames(b"", 0);
        assert_eq!((f, next), (vec![0, 0, 0, 0], 1));
        let (f, next) = frames(b"\x03SELECT 1", 255);
        assert_eq!((&f[..4], next), (&[9, 0, 0, 255][..], 0), "the sequence id wraps");
        let exact = vec![7u8; MAX_PHYSICAL];
        let (f, next) = frames(&exact, 0);
        assert_eq!(f.len(), MAX_PHYSICAL + 8);
        assert_eq!(&f[..4], &[0xFF, 0xFF, 0xFF, 0]);
        assert_eq!(&f[MAX_PHYSICAL + 4..], &[0, 0, 0, 1], "a payload that fills a packet is followed by an empty one");
        assert_eq!(next, 2);
        let (f, next) = frames(&vec![7u8; MAX_PHYSICAL + 1], 3);
        assert_eq!(&f[MAX_PHYSICAL + 4..], &[1, 0, 0, 4, 7]);
        assert_eq!(next, 5);
    }

    #[test]
    fn only_a_plain_ok_to_commit_is_committed() {
        assert!(matches!(judge_commit_reply(&ok(status::AUTOCOMMIT), 0), TxOutcome::Committed(_)));
        // MySQL's ERR to COMMIT is kept, and is Unknown (PLAN 6.2 row 31).
        assert!(
            matches!(judge_commit_reply(&err(1180, "HY000", "Got error 1 during COMMIT"), 0), TxOutcome::Unknown { server_error: Some(e), .. } if e.code == 1180)
        );
        for (reply, after, words) in [
            (ok(0), 0, "autocommit is off"),
            (ok(status::AUTOCOMMIT | status::IN_TRANS_READONLY), 0, "read-only transaction"),
            (ok(status::AUTOCOMMIT | status::IN_TRANS), 0, "still open"),
            (ok(status::AUTOCOMMIT | status::MORE_RESULTS_EXISTS), 0, "more results"),
            (ok_payload(0x00, 0, 0, 2, b"x"), 0, "text after"),
            (ok_payload(0x00, 1, 0, 2, b""), 0, "rows or an insert id"),
            (ok_payload(0x00, 0, 5, 2, b""), 0, "rows or an insert id"),
            (ok(status::AUTOCOMMIT), 1, "more bytes followed"),
            (err(1180, "HY000", "x"), 4, "more bytes followed"),
            (ok(2)[..5].to_vec(), 0, "garbled OK"),
            (vec![0xFF, 1, 0, b'x'], 0, "garbled ERR"),
            (end(2), 0, "neither OK nor ERR"),
            (lenenc(1), 0, "neither OK nor ERR"),
            (vec![0xFB, b'/', b'e', b't', b'c'], 0, "neither OK nor ERR"),
            (vec![], 0, "empty packet"),
        ] {
            match judge_commit_reply(&reply, after) {
                TxOutcome::Unknown { why, server_error: None } => assert!(why.contains(words), "{reply:02x?}: {why}"),
                other => panic!("{reply:02x?} gave {other:?}"),
            }
            // Ruling E8: each of these is a reply that arrived and was not trusted.
            assert_eq!(commit_reply(&judge_commit_reply(&reply, after)), Some(CommitReply::Untrusted), "{reply:02x?}");
        }
        assert_eq!(commit_reply(&judge_commit_reply(&err(1180, "HY000", "x"), 0)), Some(CommitReply::Untrusted));
        assert_eq!(commit_reply(&judge_commit_reply(&ok(status::AUTOCOMMIT), 0)), None);
    }

    #[test]
    fn e8_a_reply_that_never_came_is_told_apart_from_one_that_was_not_trusted() {
        let lost = |why: &str| TxOutcome::Unknown { why: why.into(), server_error: None };
        for why in ["no reply to COMMIT arrived within 20 seconds", "no whole reply to COMMIT arrived (closed)"] {
            assert_eq!(commit_reply(&lost(why)), Some(CommitReply::Lost), "{why}");
        }
        // Audit M8-8: a COMMIT whose write failed may never have reached MySQL; it is not "lost".
        for why in [
            format!("{NOT_SENT}: whether MySQL kept the transaction open is not known"),
            format!("{NOT_SENT}: the connection was lost"),
            "no transaction started by this client was open".to_string(),
            format!("{COMMIT_WRITE_FAILED}, so part or all of it may have reached MySQL (x)"),
        ] {
            assert_eq!(commit_reply(&lost(&why)), Some(CommitReply::NotSent), "{why}");
            let with_error = TxOutcome::Unknown { why: why.clone(), server_error: Some(ServerError { code: 1213, sql_state: "40001".into(), message: "Deadlock".into() }) };
            assert_eq!(commit_reply(&with_error), Some(CommitReply::NotSent), "an error before COMMIT is not a reply to it: {why}");
        }
        assert_eq!(commit_reply(&TxOutcome::NotCommitted("x".into())), None);
    }

    /// A small xorshift generator, so the fuzz rounds are the same on every run.
    pub(super) struct Rng(u64);
    impl Rng {
        pub(super) fn next(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }
        pub(super) fn below(&mut self, n: usize) -> usize {
            (self.next() % n.max(1) as u64) as usize
        }
        pub(super) fn mutate(&mut self, base: &[u8]) -> Vec<u8> {
            let mut v = base.to_vec();
            for _ in 0..1 + self.below(4) {
                match self.below(6) {
                    0 if !v.is_empty() => {
                        let i = self.below(v.len());
                        v[i] = self.next() as u8;
                    }
                    1 if !v.is_empty() => v.truncate(self.below(v.len())),
                    2 => {
                        let i = self.below(v.len() + 1);
                        v.insert(i, [0x00, 0xFB, 0xFC, 0xFD, 0xFE, 0xFF][self.below(6)]);
                    }
                    3 => v.extend((0..self.below(16)).map(|_| self.next() as u8)),
                    4 if !v.is_empty() => {
                        let i = self.below(v.len());
                        v.remove(i);
                    }
                    _ => v = (0..self.below(64)).map(|_| self.next() as u8).collect(),
                }
            }
            v
        }
    }

    #[test]
    fn fuzz_every_parser_with_random_and_mutated_packets() {
        use super::super::auth::{Channel, Login, parse_handshake};
        let handshake = hex(
            "0a32362e31302e30000b0000001f2a3810143c4d6000ffffff0200ffdf1500000000000000000000110772687b524c1a04693f780063616368696e675f736861325f70617373776f726400",
        );
        let all: Vec<u8> = (0..=255u8).collect();
        let seeds = [
            handshake.clone(),
            ok_payload(0x00, 1, 2, 3, &lstr(b"Rows matched: 1")),
            end(2),
            err(1064, "42000", "syntax"),
            coldef("c", 253, 255),
            row(&[Some(&all), None, Some(b"")]),
            lenenc(3),
            vec![0x01, 0x04],
            [&[0xFE][..], b"caching_sha2_password\0", &[0x41; 20], &[0]].concat(),
        ];
        let password = Secret::new(b"pw".to_vec());
        let mut rng = Rng(0x9E37_79B9_7F4A_7C15);
        for round in 0..20_000 {
            let input = if round % 5 == 0 {
                (0..rng.below(80)).map(|_| rng.next() as u8).collect()
            } else {
                let seed = rng.below(seeds.len());
                rng.mutate(&seeds[seed])
            };
            let _ = parse_ok(&input);
            let _ = parse_err(&input, round % 2 == 0);
            let _ = parse_column(&input);
            let _ = parse_row(&input, 1 + rng.below(4));
            let _ = parse_column_count(&input);
            let _ = judge_commit_reply(&input, rng.below(2));
            if let Ok(h) = parse_handshake(&input) {
                let _ = auth::client_flags(h.capabilities, true, true);
            }
            let mut login = Login::new("u", Some(&password), Channel::CheckedSocket);
            login.first(&auth::parse_handshake(&handshake).unwrap()).unwrap();
            for _ in 0..3 {
                let step = login.next(&input);
                // Whatever arrives, the password itself is only ever sent after 0x01 0x04.
                if let Ok(Step::SendPassword(_)) = step {
                    assert_eq!(input, [0x01, 0x04]);
                }
            }
        }
    }

    pub(super) fn hex(s: &str) -> Vec<u8> {
        (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
    }

    #[test]
    fn statements_the_client_never_sends() {
        assert!(check_statement("SELECT 1").is_ok());
        assert!(check_statement("SET TRANSACTION ISOLATION LEVEL READ COMMITTED").is_ok());
        assert!(check_statement("KILL QUERY 5").is_ok());
        for sql in ["START TRANSACTION", "  start transaction read only", "BEGIN", "begin work", "COMMIT", "Commit", "ROLLBACK", "XA START 'x'", "SELECT '\0'"]
        {
            assert!(matches!(check_statement(sql), Err(WireError::Refused(_))), "{sql:?}");
        }
    }

    #[test]
    fn a_spec_checks_the_socket_peer_and_reads_the_ca_file_before_connecting() {
        let url = MySqlUrl::parse("mysql://u:p@/db?socket=/tmp/m.sock").unwrap();
        assert!(ConnectSpec::new(url).unwrap_err().contains("socket-peer-uid"));
        let url = MySqlUrl::parse("mysql://u:p@127.0.0.1/db?ssl-mode=VERIFY_CA&ssl-ca=/nonexistent/ca.pem").unwrap();
        assert!(ConnectSpec::new(url).unwrap_err().starts_with("Could not read the CA file /nonexistent/ca.pem"));
        let certs = audit::Certs::new("spec");
        let url = MySqlUrl::parse(&format!("mysql://u:{PASSWORD}@127.0.0.1/db?ssl-mode=VERIFY_CA&ssl-ca={}", certs.path("ca-a.pem"))).unwrap();
        let spec = ConnectSpec::new(url).unwrap();
        assert!(!format!("{spec:?}").contains(PASSWORD) && format!("{spec:?}").contains("<hidden>"));
    }

    // ---- over a socket, against a scripted server ----

    #[tokio::test]
    async fn null_empty_and_bytes_come_back_exactly() {
        let all: Vec<u8> = (0..=255u8).collect();
        let packets = result(
            &[("a", column_type::VAR_STRING, 255), ("b", column_type::BLOB, 63), ("c", column_type::LONGLONG, 63)],
            &[vec![None, Some(&all), Some(b"18446744073709551615")], vec![Some(b""), Some(b""), None]],
            status::AUTOCOMMIT,
        );
        let (r, open, sent) = query(reply(&packets)).await;
        let Ok(Reply::Rows(rs)) = r else { panic!("{r:?}") };
        assert_eq!(rs.rows, vec![vec![None, Some(all.clone()), Some(b"18446744073709551615".to_vec())], vec![Some(vec![]), Some(vec![]), None]]);
        assert_eq!(rs.columns[1].collation, BINARY_COLLATION);
        assert!(!rs.cut && open && sent.is_empty());
    }

    #[tokio::test]
    async fn a_truncated_reply_ends_the_connection() {
        let full = reply(&result(&[("a", 253, 255)], &[vec![Some(b"hello")]], 2));
        for n in [1, 3, 4, 6, full.len() - 1] {
            let (r, open, _) = query(full[..n].to_vec()).await;
            assert!(matches!(r, Err(WireError::Lost(_))), "{n}: {r:?}");
            assert!(!open, "{n}");
        }
    }

    #[tokio::test]
    async fn packets_out_of_sequence_end_the_connection() {
        for first_seq in [0u8, 2, 255] {
            let (bytes, _) = frames(&ok(2), first_seq);
            let (r, open, _) = query(bytes).await;
            assert!(matches!(&r, Err(WireError::Lost(m)) if m.contains("out of sequence")), "{first_seq}: {r:?}");
            assert!(!open);
        }
        // A sequence id skipped in the middle of a result.
        let mut packets = Vec::new();
        let mut seq = 1;
        for (i, p) in result(&[("a", 253, 255)], &[vec![Some(b"x")]], 2).iter().enumerate() {
            let (b, _) = frames(p, if i == 2 { seq + 1 } else { seq });
            packets.extend(b);
            seq += 1;
        }
        let (r, open, _) = query(packets).await;
        assert!(matches!(&r, Err(WireError::Lost(m)) if m.contains("out of sequence")), "{r:?}");
        assert!(!open);
    }

    #[tokio::test]
    async fn a_length_past_the_budget_is_refused_before_its_body_arrives() {
        // A header that claims 16 MiB - 1, and no body: the client must not wait for it.
        let budgets = Budgets { max_packet: 1024, ..Budgets::default() };
        let (client, mut server) = UnixStream::pair().unwrap();
        let mut conn = logged_in(client);
        conn.budgets = budgets;
        let srv = tokio::spawn(async move {
            let _ = read_one(&mut server).await;
            server.write_all(&[0xFF, 0xFF, 0xFE, 1]).await.unwrap();
            // Keep the connection open: the client must decide from the header alone.
            tokio::time::sleep(Duration::from_secs(3)).await;
        });
        let started = std::time::Instant::now();
        let r = conn.query("SELECT x").await;
        assert!(started.elapsed() < Duration::from_secs(2), "the client waited for the body");
        assert!(matches!(&r, Err(WireError::TooLarge(m)) if m.contains("1024")), "{r:?}");
        assert!(!conn.is_open());
        srv.abort();
    }

    #[tokio::test]
    async fn values_of_16_mib_and_more_cross_in_several_packets() {
        // A row whose payload is exactly 0xFFFFFF bytes (then an empty packet), and one
        // whose single value is over 16 MiB (its row starts with 0xFE).
        let exact_value = vec![b'a'; MAX_PHYSICAL - 4];
        let big_value = vec![b'b'; 17 * 1024 * 1024];
        assert_eq!(row(&[Some(&exact_value)]).len(), MAX_PHYSICAL);
        let packets = result(&[("v", column_type::LONG_BLOB, 63)], &[vec![Some(&exact_value)], vec![Some(&big_value)], vec![Some(b"")]], 2);
        let (r, open, _) = query(reply(&packets)).await;
        let Ok(Reply::Rows(rs)) = r else { panic!("{r:?}") };
        assert_eq!(rs.rows.len(), 3);
        assert_eq!(rs.rows[0][0].as_ref().unwrap().len(), exact_value.len());
        assert_eq!(rs.rows[1][0].as_deref(), Some(&big_value[..]));
        assert_eq!(rs.rows[2][0].as_deref(), Some(&b""[..]));
        assert!(open);
        // The same chain with a budget below it: refused at the second packet's header.
        let budgets = Budgets { max_packet: MAX_PHYSICAL + 100, ..Budgets::default() };
        let packets = result(&[("v", column_type::LONG_BLOB, 63)], &[vec![Some(&big_value)]], 2);
        let (r, open, _) = query_with(reply(&packets), budgets).await;
        assert!(matches!(&r, Err(WireError::TooLarge(_))), "{r:?}");
        assert!(!open);
        // A chain whose second packet has the wrong sequence id.
        let mut bytes = reply(&[lenenc(1), coldef("v", 251, 63)]);
        let payload = row(&[Some(&big_value)]);
        bytes.extend_from_slice(&[0xFF, 0xFF, 0xFF, 3]);
        bytes.extend_from_slice(&payload[..MAX_PHYSICAL]);
        let rest = &payload[MAX_PHYSICAL..];
        bytes.extend_from_slice(&(rest.len() as u32).to_le_bytes()[..3]);
        bytes.push(9);
        bytes.extend_from_slice(rest);
        let (r, open, _) = query(bytes).await;
        assert!(matches!(&r, Err(WireError::Lost(m)) if m.contains("out of sequence")), "{r:?}");
        assert!(!open);
    }

    #[tokio::test]
    async fn column_counts_of_zero_and_of_millions_are_refused() {
        let (r, open, _) = query(reply(&[vec![0xFC, 0x00, 0x00]])).await;
        assert!(matches!(&r, Err(WireError::Lost(m)) if m.contains("no columns")), "{r:?}");
        assert!(!open);
        let (r, open, sent) = query(reply(&[lenenc(5_000_000)])).await;
        assert!(matches!(&r, Err(WireError::TooLarge(m)) if m.contains("5000000 columns")), "{r:?}");
        assert!(!open && sent.is_empty());
        let (r, _, _) = query(reply(&[lenenc(u64::MAX)])).await;
        assert!(matches!(r, Err(WireError::TooLarge(_))), "{r:?}");
        // 0x00 alone: an OK packet cut short.
        let (r, open, _) = query(reply(&[vec![0x00]])).await;
        assert!(matches!(r, Err(WireError::Lost(_))) && !open);
    }

    #[tokio::test]
    async fn an_error_where_a_row_is_due_ends_the_result_and_the_connection() {
        let mut packets = result(&[("a", 253, 255)], &[vec![Some(b"x")]], 2);
        packets.insert(3, err(1317, "70100", "Query execution was interrupted"));
        packets.pop();
        let (r, open, _) = query(reply(&packets)).await;
        assert!(matches!(&r, Err(WireError::Server(e)) if e.code == 1317), "{r:?}");
        assert!(!open);
        // In place of a column definition.
        let (r, open, _) = query(reply(&[lenenc(2), coldef("a", 253, 255), err(1105, "HY000", "x")])).await;
        assert!(matches!(&r, Err(WireError::Server(e)) if e.code == 1105), "{r:?}");
        assert!(!open);
        // As the whole reply: the statement failed, the connection stays, the state is unknown.
        let (client, mut server) = UnixStream::pair().unwrap();
        let mut conn = logged_in(client);
        let srv = tokio::spawn(async move {
            let _ = read_one(&mut server).await;
            server.write_all(&reply(&[err(1062, "23000", "Duplicate entry")])).await.unwrap();
            let _ = read_one(&mut server).await;
            server.write_all(&reply(&[ok(2)])).await.unwrap();
        });
        assert!(matches!(conn.query("INSERT x").await, Err(WireError::Server(e)) if e.code == 1062));
        assert!(conn.is_open());
        assert_eq!(conn.in_transaction(), None);
        // The next OK makes the state known again (start_transaction asks with DO 0 itself).
        conn.execute("DO 0").await.unwrap();
        assert_eq!(conn.in_transaction(), Some(false));
        srv.await.unwrap();
    }

    #[tokio::test]
    async fn a_local_infile_request_is_refused_with_nothing_sent() {
        let (r, open, sent) = query(reply(&[[&[0xFB][..], b"/etc/passwd"].concat()])).await;
        assert!(matches!(&r, Err(WireError::Refused(m)) if m.contains("LOCAL INFILE")), "{r:?}");
        assert!(!open);
        assert!(sent.is_empty(), "the client sent {sent:?}");
    }

    #[tokio::test]
    async fn more_results_than_asked_end_the_connection() {
        let mut packets = result(&[("a", 253, 255)], &[vec![Some(b"1")]], status::AUTOCOMMIT | status::MORE_RESULTS_EXISTS);
        packets.extend(result(&[("a", 253, 255)], &[vec![Some(b"2")]], status::AUTOCOMMIT));
        let (r, open, _) = query(reply(&packets)).await;
        assert!(matches!(&r, Err(WireError::Lost(m)) if m.contains("MORE_RESULTS")), "{r:?}");
        assert!(!open);
        let (r, open, _) = query(reply(&[ok(status::AUTOCOMMIT | status::MORE_RESULTS_EXISTS), ok(2)])).await;
        assert!(matches!(&r, Err(WireError::Lost(m)) if m.contains("MORE_RESULTS")), "{r:?}");
        assert!(!open);
    }

    #[tokio::test]
    async fn bytes_after_the_end_of_a_reply_end_the_connection() {
        for extra in [vec![0x41], reply(&[ok(2), ok(2)])[11..].to_vec(), frames(&ok(2), 2).0] {
            let mut bytes = reply(&[ok(2)]);
            bytes.extend_from_slice(&extra);
            let (r, open, _) = query(bytes).await;
            assert!(matches!(&r, Err(WireError::Lost(m)) if m.contains("after the end")), "{r:?}");
            assert!(!open);
        }
    }

    #[tokio::test]
    async fn budgets_stop_or_cut() {
        let rows: Vec<Vec<Option<&[u8]>>> = (0..10).map(|_| vec![Some(&b"0123456789"[..])]).collect();
        let packets = result(&[("a", 253, 255)], &rows, 2);
        // Stop at the 4th row.
        let b = Budgets { max_rows: 3, ..Budgets::default() };
        let (r, open, _) = query_with(reply(&packets), b).await;
        assert!(matches!(&r, Err(WireError::TooLarge(m)) if m.contains("more than 3 rows")), "{r:?}");
        assert!(!open);
        // Cut: three rows kept, the rest read past, the connection still good.
        let (r, open, _) = query_with(reply(&packets), Budgets { over: OverBudget::Cut, ..b }).await;
        let Ok(Reply::Rows(rs)) = r else { panic!("{r:?}") };
        assert!(rs.cut && rs.rows.len() == 3 && open);
        // By bytes: each row counts ROW_COST, CELL_COST and its 10 bytes; the column
        // definition counts too.
        let per_row = ROW_COST + CELL_COST + 10;
        let meta = coldef("a", 253, 255).len() as u64;
        let (r, _, _) = query_with(reply(&packets), Budgets { max_result_bytes: meta + per_row * 4, over: OverBudget::Cut, ..Budgets::default() }).await;
        let Ok(Reply::Rows(rs)) = r else { panic!("{r:?}") };
        assert_eq!(rs.rows.len(), 4);
        assert_eq!(rs.rows.iter().map(|r| row_size(r)).sum::<u64>(), per_row * 4);
        let (r, open, _) = query_with(reply(&packets), Budgets { max_row_bytes: per_row - 1, ..Budgets::default() }).await;
        assert!(matches!(&r, Err(WireError::TooLarge(m)) if m.contains(&format!("row of {per_row} bytes"))), "{r:?}");
        assert!(!open);
        let (r, open, _) = query_with(reply(&packets), Budgets { max_result_bytes: 5, ..Budgets::default() }).await;
        assert!(matches!(r, Err(WireError::TooLarge(_))) && !open);
        // Empty cells are not free: they count what they take in memory.
        assert_eq!(row_size(&vec![Some(vec![]); 100]), ROW_COST + 100 * CELL_COST);
        assert_eq!(row_size(&[None, Some(b"ab".to_vec())]), ROW_COST + 2 * CELL_COST + 2);
    }

    /// A connection whose own transaction is open and clean (as after START TRANSACTION).
    fn in_transaction(stream: UnixStream) -> Conn {
        let mut conn = logged_in(stream);
        conn.status = Some(StatusFlags(status::IN_TRANS | status::AUTOCOMMIT));
        conn.tx = Tx::Open { read_only: false, failed: None, in_doubt: false };
        conn
    }

    /// commit() against a server that answers COMMIT with `answer`; the outcome, and every
    /// command the server got.
    pub(super) async fn commit_against(answer: Vec<u8>, deadline: Duration) -> (TxOutcome, Vec<Vec<u8>>) {
        let (client, mut server) = UnixStream::pair().unwrap();
        let mut conn = in_transaction(client);
        conn.reply_timeout = deadline;
        let srv = tokio::spawn(async move {
            let mut got = Vec::new();
            if let Some((_, c)) = read_one(&mut server).await {
                got.push(c);
                let _ = server.write_all(&answer).await;
            }
            while let Ok(Some((_, c))) = tokio::time::timeout(Duration::from_millis(300), read_one(&mut server)).await {
                got.push(c);
            }
            got
        });
        let out = conn.commit().await;
        (out, srv.await.unwrap())
    }

    #[tokio::test]
    async fn commit_outcomes_over_the_wire() {
        let d = Duration::from_millis(500);
        let (out, sent) = commit_against(reply(&[ok(2)]), d).await;
        assert!(matches!(out, TxOutcome::Committed(_)), "{out:?}");
        assert_eq!(sent, vec![b"\x03COMMIT".to_vec()]);
        let (out, _) = commit_against(reply(&[err(1180, "HY000", "Got error during COMMIT")]), d).await;
        assert!(matches!(&out, TxOutcome::Unknown { server_error: Some(e), .. } if e.code == 1180), "{out:?}");
        for answer in [
            reply(&[ok(3)]),
            reply(&[ok(0)]),
            reply(&[ok(2), ok(2)]),
            reply(&[ok(2)])[..8].to_vec(),
            reply(&[err(1180, "HY000", "x"), ok(2)]),
            b"garbage!".to_vec(),
            [reply(&[ok(2)]), b"G".to_vec()].concat(),
            frames(&ok(2), 0).0,
            reply(&[vec![0xFB, b'/']]),
            Vec::new(),
        ] {
            let (out, _) = commit_against(answer.clone(), d).await;
            assert!(matches!(out, TxOutcome::Unknown { .. }), "{answer:02x?}: {out:?}");
        }
        // No reply at all, the connection held open: unknown at the deadline.
        let (client, mut server) = UnixStream::pair().unwrap();
        let mut conn = in_transaction(client);
        conn.reply_timeout = Duration::from_millis(300);
        let srv = tokio::spawn(async move {
            let got = read_one(&mut server).await;
            tokio::time::sleep(Duration::from_secs(2)).await;
            got
        });
        assert!(matches!(conn.commit().await, TxOutcome::Unknown { why, .. } if why.contains("within")));
        assert_eq!(srv.await.unwrap(), Some((0, b"\x03COMMIT".to_vec())));
        // A connection that the client closed while nothing was outstanding (the server
        // had sent something unasked): never sent, and certainly not committed.
        let (client, server) = UnixStream::pair().unwrap();
        let mut conn = in_transaction(client);
        conn.io.close();
        drop(server);
        assert!(matches!(conn.commit().await, TxOutcome::NotCommitted(_)));
    }

    #[tokio::test]
    async fn h3_past_the_time_limit_nothing_is_sent_but_rollback() {
        let (client, mut server) = UnixStream::pair().unwrap();
        let mut conn = logged_in(client);
        let srv = tokio::spawn(async move {
            let (_, start) = read_one(&mut server).await.unwrap();
            server.write_all(&reply(&[ok(3)])).await.unwrap();
            let (_, next) = read_one(&mut server).await.unwrap();
            server.write_all(&reply(&[ok(2)])).await.unwrap();
            (start, next)
        });
        conn.start_transaction(Access::ReadWrite).await.unwrap();
        conn.set_time_limit(TimeLimit::after(std::time::Instant::now(), 0));
        let r = conn.execute("UPDATE t SET a = 1").await;
        assert!(matches!(&r, Err(WireError::Refused(m)) if m.contains("time limit of 0 seconds")), "{r:?}");
        assert!(conn.is_open());
        assert!(conn.time_limit_passed());
        assert!(matches!(conn.rollback().await, TxOutcome::NotCommitted(_)));
        let (start, next) = srv.await.unwrap();
        assert_eq!(start, b"\x03START TRANSACTION READ WRITE");
        // The statement was never sent: the next command MySQL saw is ROLLBACK.
        assert_eq!(next, b"\x03ROLLBACK");
    }

    #[tokio::test]
    async fn h3_a_reply_still_awaited_at_the_time_limit_is_not_waited_for() {
        let (client, mut server) = UnixStream::pair().unwrap();
        let mut conn = logged_in(client);
        let srv = tokio::spawn(async move {
            let _ = read_one(&mut server).await.unwrap();
            // No answer: the client must give up at its time limit, not at its reply deadline (5 s).
            let mut rest = Vec::new();
            let _ = tokio::time::timeout(Duration::from_secs(5), server.read_to_end(&mut rest)).await;
        });
        conn.set_time_limit(TimeLimit::after(std::time::Instant::now(), 300));
        let began = std::time::Instant::now();
        let r = conn.execute("UPDATE t SET a = 1").await;
        let took = began.elapsed();
        assert!(matches!(&r, Err(WireError::Lost(m)) if m.contains("time limit of 0.3 seconds") && m.contains("still working")), "{r:?}");
        assert!(took >= Duration::from_millis(250) && took < Duration::from_secs(2), "{took:?}");
        assert!(!conn.is_open());
        assert!(conn.time_limit_passed());
        srv.await.unwrap();
    }

    #[tokio::test]
    async fn h3_no_commit_is_sent_past_the_time_limit() {
        let (client, mut server) = UnixStream::pair().unwrap();
        let mut conn = logged_in(client);
        let srv = tokio::spawn(async move {
            let _ = read_one(&mut server).await.unwrap();
            server.write_all(&reply(&[ok(3)])).await.unwrap();
            let mut rest = Vec::new();
            let _ = tokio::time::timeout(Duration::from_secs(3), server.read_to_end(&mut rest)).await;
            rest
        });
        conn.start_transaction(Access::ReadWrite).await.unwrap();
        conn.set_time_limit(TimeLimit::after(std::time::Instant::now(), 0));
        let outcome = conn.commit().await;
        assert!(matches!(&outcome, TxOutcome::NotCommitted(m) if m.starts_with(COMMIT_PAST_LIMIT)), "{outcome:?}");
        let rest = srv.await.unwrap();
        assert!(!rest.windows(6).any(|w| w == b"COMMIT"), "{rest:?}");
    }

    #[test]
    fn h3_time_limits_are_said_in_seconds() {
        assert_eq!(time_limit_said(60_000), "60 seconds");
        assert_eq!(time_limit_said(1000), "1 second");
        assert_eq!(time_limit_said(2500), "2.5 seconds");
    }

    #[tokio::test]
    async fn a_transaction_that_ends_behind_chopmarks_back_ends_the_connection() {
        let (client, mut server) = UnixStream::pair().unwrap();
        let mut conn = logged_in(client);
        let srv = tokio::spawn(async move {
            let (_, start) = read_one(&mut server).await.unwrap();
            server.write_all(&reply(&[ok(3)])).await.unwrap();
            let _ = read_one(&mut server).await.unwrap();
            // A statement that committed implicitly: its OK says no transaction is open.
            server.write_all(&reply(&[ok(2)])).await.unwrap();
            start
        });
        conn.start_transaction(Access::ReadWrite).await.unwrap();
        assert!(matches!(conn.start_transaction(Access::ReadWrite).await, Err(WireError::Refused(m)) if m.contains("has not been ended")));
        assert!(matches!(conn.execute("CREATE TABLE x (a INT)").await, Err(WireError::TransactionEnded(_))));
        assert!(!conn.is_open());
        assert_eq!(srv.await.unwrap(), b"\x03START TRANSACTION READ WRITE");
        // READ ONLY must come back read only, and READ WRITE not.
        let (r, open, _) = against(reply(&[ok(3)]), |_| {}, async |c: &mut Conn| c.start_transaction(Access::ReadOnly).await).await;
        assert!(matches!(r, Err(WireError::TransactionEnded(_))) && !open, "{r:?}");
        let (r, open, _) = against(reply(&[ok(0x2003)]), |_| {}, async |c: &mut Conn| c.start_transaction(Access::ReadOnly).await).await;
        assert!(r.is_ok() && open, "{r:?}");
        let (r, open, _) = against(reply(&[ok(0x2003)]), |_| {}, async |c: &mut Conn| c.start_transaction(Access::ReadWrite).await).await;
        assert!(matches!(r, Err(WireError::TransactionEnded(_))) && !open, "{r:?}");
        let (r, open, _) = against(reply(&[ok(2)]), |_| {}, async |c: &mut Conn| c.start_transaction(Access::ReadWrite).await).await;
        assert!(matches!(r, Err(WireError::TransactionEnded(_))) && !open, "{r:?}");
        // ROLLBACK answered with a transaction still open (completion_type=CHAIN): the
        // connection is closed, and nothing of the clean transaction is committed.
        let (r, open, _) = against(
            reply(&[ok(3)]),
            |c| {
                c.status = Some(StatusFlags(3));
                c.tx = Tx::Open { read_only: false, failed: None, in_doubt: false };
            },
            async |c: &mut Conn| c.rollback().await,
        )
        .await;
        assert!(matches!(r, TxOutcome::NotCommitted(_)) && !open, "{r:?}");
    }

    #[tokio::test]
    async fn fuzz_whole_replies_through_the_reader() {
        let all: Vec<u8> = (0..=255u8).collect();
        let bases = [
            reply(&result(&[("a", 253, 255), ("b", 252, 63)], &[vec![Some(b"x"), None], vec![Some(&all), Some(b"")]], 2)),
            reply(&[ok_payload(0x00, 1, 1, 3, &lstr(b"Rows matched: 1"))]),
            reply(&[err(1064, "42000", "syntax")]),
        ];
        let budgets = Budgets { max_packet: 64 * 1024, max_columns: 8, max_rows: 16, max_row_bytes: 4096, max_result_bytes: 16 * 1024, over: OverBudget::Stop };
        let mut rng = Rng(42);
        for round in 0..300 {
            let base = &bases[round % bases.len()];
            let input = rng.mutate(base);
            let (r, open, _) = against(
                input,
                |c| {
                    c.budgets = budgets;
                    c.reply_timeout = Duration::from_secs(2);
                },
                async |c: &mut Conn| c.query("SELECT x").await,
            )
            .await;
            if let Err(e) = &r {
                if e.conversation_lost() {
                    assert!(!open, "round {round}: {e}");
                }
            }
        }
    }

    // ---- the login, against a scripted server ----

    const HANDSHAKE: &str = "0a32362e31302e30000b0000001f2a3810143c4d6000ffffff0200ffdf1500000000000000000000110772687b524c1a04693f780063616368696e675f736861325f70617373776f726400";

    /// The reply to SELECT CONNECTION_ID() for connection 11.
    fn connection_id_reply() -> Vec<u8> {
        reply(&result(&[("CONNECTION_ID()", column_type::LONGLONG, 63)], &[vec![Some(b"11")]], 2))
    }

    /// Runs the login against a server that sends the handshake, reads the response, then
    /// sends `script`'s packets with consecutive sequence ids. With `answer_id`, it then
    /// reads the client's next packet and answers it as SELECT CONNECTION_ID(). Returns the
    /// login's result and every byte the client sent after what was read.
    async fn login_against(handshake: Vec<u8>, script: Vec<Vec<u8>>, password: Option<&str>, answer_id: bool) -> (Result<LoginPath, WireError>, Vec<u8>) {
        let (client, mut server) = UnixStream::pair().unwrap();
        let url = match password {
            Some(p) => format!("mysql://u:{p}@/db?socket=/nonexistent/m.sock&socket-peer-uid=0"),
            None => "mysql://u@/db?socket=/nonexistent/m.sock&socket-peer-uid=0".into(),
        };
        let spec = Arc::new(ConnectSpec::new(MySqlUrl::parse(&url).unwrap()).unwrap());
        let srv = tokio::spawn(async move {
            let _ = server.write_all(&frames(&handshake, 0).0).await;
            let _response = read_one(&mut server).await;
            let mut seq = 2u8;
            for packet in script {
                let (bytes, next) = frames(&packet, seq);
                if server.write_all(&bytes).await.is_err() {
                    break;
                }
                seq = next;
            }
            if answer_id {
                let _query = read_one(&mut server).await;
                let _ = server.write_all(&connection_id_reply()).await;
            }
            let _ = server.shutdown().await;
            let mut rest = Vec::new();
            let _ = tokio::time::timeout(Duration::from_secs(3), server.read_to_end(&mut rest)).await;
            rest
        });
        let mut io = Io::new(Stream::Unix(client), Duration::from_secs(5));
        let result = async {
            let hs = read_handshake(&mut io).await?;
            Conn::login(io, Channel::CheckedSocket, hs, spec, 1 << 24).await
        }
        .await
        .map(|conn| {
            assert!(conn.is_open());
            let path = conn.login_path();
            conn.destroy();
            path
        });
        (result, srv.await.unwrap())
    }

    #[tokio::test]
    async fn refused_login_steps_send_nothing_more() {
        let switch_to = |plugin: &str| [&[0xFE][..], plugin.as_bytes(), &[0], &[0x41; 20], &[0]].concat();
        for (script, words) in [
            (vec![switch_to("mysql_clear_password")], "in clear"),
            (vec![switch_to("mysql_native_password")], "SHA-1"),
            (vec![switch_to("sha256_password")], "deprecated"),
            (vec![[&[0x01][..], b"-----BEGIN PUBLIC KEY-----\n"].concat()], "RSA public key"),
            (vec![vec![0x02, 0x00]], "second authentication factor"),
            (vec![ok(2)], "without checking the password"),
            (vec![vec![0x01, 0x03], vec![0x01, 0x04]], "did not expect"),
            (vec![[&[0xFB][..], b"/etc/passwd"].concat()], "did not expect"),
        ] {
            let (r, sent) = login_against(hex(HANDSHAKE), script.clone(), Some(PASSWORD), false).await;
            match r {
                Err(WireError::Refused(m)) => assert!(m.contains(words), "{script:02x?}: {m}"),
                other => panic!("{script:02x?}: {:?}", other.map(|_| ())),
            }
            assert!(sent.is_empty(), "{script:02x?}: the client sent {sent:02x?} after refusing");
        }
        // The server's own refusal.
        let (r, sent) =
            login_against(hex(HANDSHAKE), vec![err(1045, "28000", "Access denied for user 'u'@'localhost' (using password: YES)")], Some(PASSWORD), false)
                .await;
        assert!(matches!(&r, Err(WireError::Server(e)) if e.code == 1045), "{:?}", r.as_ref().map(|_| ()));
        assert!(sent.is_empty());
        assert!(!format!("{:?}", r.map(|_| ())).contains(PASSWORD));
        // A handshake that is not one.
        let (r, sent) = login_against(b"\x09garbage".to_vec(), vec![], Some(PASSWORD), false).await;
        assert!(matches!(&r, Err(WireError::Refused(m)) if m.contains("protocol 10")), "{:?}", r.map(|_| ()));
        assert!(sent.is_empty());
    }

    #[tokio::test]
    async fn the_password_crosses_only_when_full_authentication_is_asked() {
        // Fast: the client sends nothing but the scramble (in the response), then queries.
        let (r, sent) = login_against(hex(HANDSHAKE), vec![vec![0x01, 0x03], ok(2)], Some(PASSWORD), true).await;
        assert_eq!(r, Ok(LoginPath::FastAuth));
        // No password: one zero byte, then OK at once.
        let (r, _) = login_against(hex(HANDSHAKE), vec![ok(2)], None, true).await;
        assert_eq!(r, Ok(LoginPath::NoPassword));
        assert!(!sent.windows(PASSWORD.len()).any(|w| w == PASSWORD.as_bytes()));
        assert!(sent.is_empty(), "{sent:02x?}");
        // Full: the password and a NUL, as the next packet (sequence 3).
        let (client, mut server) = UnixStream::pair().unwrap();
        let spec = Arc::new(ConnectSpec::new(MySqlUrl::parse(&format!("mysql://u:{PASSWORD}@/db?socket=/x&socket-peer-uid=0")).unwrap()).unwrap());
        let srv = tokio::spawn(async move {
            server.write_all(&frames(&hex(HANDSHAKE), 0).0).await.unwrap();
            let (seq, response) = read_one(&mut server).await.unwrap();
            assert_eq!(seq, 1);
            assert!(!response.windows(PASSWORD.len()).any(|w| w == PASSWORD.as_bytes()), "the password in the handshake response");
            server.write_all(&frames(&[0x01, 0x04], 2).0).await.unwrap();
            let password_packet = read_one(&mut server).await.unwrap();
            server.write_all(&frames(&ok(2), 4).0).await.unwrap();
            let query = read_one(&mut server).await.unwrap();
            server.write_all(&connection_id_reply()).await.unwrap();
            (password_packet, query)
        });
        let mut io = Io::new(Stream::Unix(client), Duration::from_secs(5));
        let hs = read_handshake(&mut io).await.unwrap();
        let conn = Conn::login(io, Channel::CheckedSocket, hs, spec, 1 << 24).await.unwrap();
        assert_eq!((conn.login_path(), conn.connection_id()), (LoginPath::FullAuth, 11));
        let (password_packet, query) = srv.await.unwrap();
        assert_eq!(password_packet, (3, format!("{PASSWORD}\0").into_bytes()));
        assert_eq!(query, (0, b"\x03SELECT CONNECTION_ID()".to_vec()));
        // A CONNECTION_ID() that does not match the handshake's is refused.
        let wrong = reply(&result(&[("CONNECTION_ID()", column_type::LONGLONG, 63)], &[vec![Some(b"12")]], 2));
        let (client, mut server) = UnixStream::pair().unwrap();
        let spec = Arc::new(ConnectSpec::new(MySqlUrl::parse("mysql://u@/db?socket=/x&socket-peer-uid=0").unwrap()).unwrap());
        tokio::spawn(async move {
            server.write_all(&frames(&hex(HANDSHAKE), 0).0).await.unwrap();
            let _ = read_one(&mut server).await;
            server.write_all(&frames(&ok(2), 2).0).await.unwrap();
            let _ = read_one(&mut server).await;
            server.write_all(&wrong).await.unwrap();
            tokio::time::sleep(Duration::from_secs(1)).await;
        });
        let mut io = Io::new(Stream::Unix(client), Duration::from_secs(5));
        let hs = read_handshake(&mut io).await.unwrap();
        let r = Conn::login(io, Channel::CheckedSocket, hs, spec, 1 << 24).await;
        assert!(matches!(&r, Err(WireError::Lost(m)) if m.contains("CONNECTION_ID")), "{:?}", r.map(|_| ()));
    }

    /// A TCP server that sends `first` and records what the client sends.
    async fn tcp_fake(first: Vec<u8>) -> (u16, tokio::task::JoinHandle<Vec<u8>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let task = tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            s.write_all(&first).await.unwrap();
            let mut got = Vec::new();
            let _ = tokio::time::timeout(Duration::from_secs(3), s.read_to_end(&mut got)).await;
            got
        });
        (port, task)
    }

    fn tls_spec(port: u16, ca: &str) -> Arc<ConnectSpec> {
        let url = MySqlUrl::parse(&format!("mysql://u:{PASSWORD}@127.0.0.1:{port}/db?ssl-mode=VERIFY_CA&ssl-ca={ca}")).unwrap();
        Arc::new(ConnectSpec::new(url).unwrap())
    }

    #[tokio::test]
    async fn nothing_is_sent_to_a_server_that_does_not_offer_tls() {
        let mut no_tls_handshake = hex(HANDSHAKE);
        // The low capability bytes sit after the version, the id, the nonce's first part
        // and the filler: 1 + 8 + 4 + 8 + 1.
        no_tls_handshake[22 + 1] &= !((caps::SSL >> 8) as u8);
        let (port, server) = tcp_fake(frames(&no_tls_handshake, 0).0).await;
        let certs = audit::Certs::new("no-tls");
        let r = Conn::connect(tls_spec(port, &certs.path("ca-a.pem"))).await;
        assert!(matches!(&r, Err(WireError::Refused(m)) if m.contains("does not offer TLS")), "{:?}", r.map(|_| ()));
        assert!(server.await.unwrap().is_empty(), "the client sent something");
    }

    #[tokio::test]
    async fn bytes_after_the_handshake_before_tls_are_refused() {
        let certs = audit::Certs::new("pre-tls");
        // The server asks for the password in clear before TLS: a full-authentication
        // request right behind its handshake.
        let mut first = frames(&hex(HANDSHAKE), 0).0;
        first.extend(frames(&[0x01, 0x04], 2).0);
        let (port, server) = tcp_fake(first).await;
        let r = Conn::connect(tls_spec(port, &certs.path("ca-a.pem"))).await;
        assert!(matches!(&r, Err(WireError::Refused(m)) if m.contains("before TLS")), "{:?}", r.map(|_| ()));
        assert!(server.await.unwrap().is_empty(), "the client sent something");
        // A server that answers the SSLRequest in clear instead of with TLS: the TLS
        // handshake fails, and only the SSLRequest and a ClientHello were sent.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let task = tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            s.write_all(&frames(&hex(HANDSHAKE), 0).0).await.unwrap();
            let mut ssl = [0u8; 36];
            s.read_exact(&mut ssl).await.unwrap();
            s.write_all(&frames(&[0x01, 0x04], 2).0).await.unwrap();
            let mut got = Vec::new();
            let _ = tokio::time::timeout(Duration::from_secs(3), s.read_to_end(&mut got)).await;
            (ssl, got)
        });
        let r = Conn::connect(tls_spec(port, &certs.path("ca-a.pem"))).await;
        assert!(matches!(&r, Err(WireError::Refused(_))), "{:?}", r.map(|_| ()));
        let (ssl, got) = task.await.unwrap();
        assert_eq!(&ssl[..4], &[32, 0, 0, 1]);
        assert_ne!(u32::from_le_bytes(ssl[4..8].try_into().unwrap()) & caps::SSL, 0);
        assert!(got.first() == Some(&0x16), "a TLS record (ClientHello) and nothing else: {:02x?}", &got[..got.len().min(8)]);
        assert!(!got.windows(PASSWORD.len()).any(|w| w == PASSWORD.as_bytes()));
    }

    #[tokio::test]
    async fn a_socket_served_by_another_user_is_refused_before_anything_is_read() {
        use std::os::unix::fs::MetadataExt;
        let dir = std::env::temp_dir().join(format!("cm-b2-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("m.sock");
        let _ = std::fs::remove_file(&path);
        let listener = tokio::net::UnixListener::bind(&path).unwrap();
        let me = std::fs::metadata(&dir).unwrap().uid();
        let server = tokio::spawn(async move {
            let mut got = Vec::new();
            for _ in 0..2 {
                let (mut s, _) = listener.accept().await.unwrap();
                // The first client goes away at once; a failed write is expected.
                let _ = s.write_all(&frames(&hex(HANDSHAKE), 0).0).await;
                let mut one = Vec::new();
                let _ = tokio::time::timeout(Duration::from_secs(2), s.read_to_end(&mut one)).await;
                got.push(one);
            }
            got
        });
        let p = path.to_str().unwrap();
        assert_eq!(socket_peer_uid(p, Duration::from_secs(2)).await.unwrap(), me);
        let url = MySqlUrl::parse(&format!("mysql://u:{PASSWORD}@/db?socket={p}&socket-peer-uid={}", me + 1)).unwrap();
        let r = Conn::connect(Arc::new(ConnectSpec::new(url).unwrap())).await;
        assert!(matches!(&r, Err(WireError::Refused(m)) if m.contains(&format!("user id {me}, not {}", me + 1))), "{:?}", r.map(|_| ()));
        let got = server.await.unwrap();
        assert!(got.iter().all(|g| g.is_empty()), "{got:?}");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // ---- the audit's findings (M1): each test failed on the code before its fix ----
    //
    // The red run of each (on the code the audit read) is kept with the hand-back; the
    // tests below are the same proofs on the fixed code, with the API changes the fixes
    // made (commit consumes the connection; commit and rollback give a TxOutcome; the
    // client builds its own TLS).

    mod audit {
        use super::*;

        /// Test certificates, made with openssl in a folder of their own.
        pub(in super::super) struct Certs {
            pub dir: std::path::PathBuf,
        }

        impl Certs {
            pub fn new(name: &str) -> Certs {
                let dir = std::env::temp_dir().join(format!("cm-b2-{name}-{}", std::process::id()));
                let _ = std::fs::remove_dir_all(&dir);
                std::fs::create_dir_all(&dir).unwrap();
                let run = |args: &[&str]| {
                    let out = std::process::Command::new("openssl").args(args).current_dir(&dir).output().expect("openssl runs");
                    assert!(out.status.success(), "openssl {args:?}: {}", String::from_utf8_lossy(&out.stderr));
                };
                for ca in ["ca-a", "ca-b"] {
                    let subj = format!("/CN=Chopmark test {ca}");
                    let key = format!("{ca}.key");
                    let pem = format!("{ca}.pem");
                    run(&[
                        "req",
                        "-x509",
                        "-newkey",
                        "ec",
                        "-pkeyopt",
                        "ec_paramgen_curve:P-256",
                        "-nodes",
                        "-days",
                        "2",
                        "-subj",
                        &subj,
                        "-addext",
                        "basicConstraints=critical,CA:TRUE",
                        "-addext",
                        "keyUsage=critical,keyCertSign,cRLSign",
                        "-keyout",
                        &key,
                        "-out",
                        &pem,
                    ]);
                }
                run(&[
                    "req",
                    "-new",
                    "-newkey",
                    "ec",
                    "-pkeyopt",
                    "ec_paramgen_curve:P-256",
                    "-nodes",
                    "-subj",
                    "/CN=leaf",
                    "-keyout",
                    "leaf.key",
                    "-out",
                    "leaf.csr",
                ]);
                let ext = |name: &str| {
                    format!(
                        "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:{name},IP:127.0.0.1\n"
                    )
                };
                std::fs::write(dir.join("ext-good"), ext("localhost")).unwrap();
                std::fs::write(
                    dir.join("ext-wrong"),
                    "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:other.example\n",
                )
                .unwrap();
                run(&["x509", "-req", "-in", "leaf.csr", "-CA", "ca-a.pem", "-CAkey", "ca-a.key", "-days", "2", "-extfile", "ext-good", "-out", "good.pem"]);
                run(&[
                    "x509",
                    "-req",
                    "-in",
                    "leaf.csr",
                    "-CA",
                    "ca-b.pem",
                    "-CAkey",
                    "ca-b.key",
                    "-days",
                    "2",
                    "-extfile",
                    "ext-good",
                    "-out",
                    "other-ca.pem",
                ]);
                run(&[
                    "x509",
                    "-req",
                    "-in",
                    "leaf.csr",
                    "-CA",
                    "ca-a.pem",
                    "-CAkey",
                    "ca-a.key",
                    "-not_before",
                    "20200101000000Z",
                    "-not_after",
                    "20200102000000Z",
                    "-extfile",
                    "ext-good",
                    "-out",
                    "expired.pem",
                ]);
                run(&[
                    "x509",
                    "-req",
                    "-in",
                    "leaf.csr",
                    "-CA",
                    "ca-a.pem",
                    "-CAkey",
                    "ca-a.key",
                    "-days",
                    "2",
                    "-extfile",
                    "ext-wrong",
                    "-out",
                    "wrong-name.pem",
                ]);
                run(&[
                    "req",
                    "-x509",
                    "-key",
                    "leaf.key",
                    "-days",
                    "2",
                    "-subj",
                    "/CN=self-signed",
                    "-addext",
                    "basicConstraints=critical,CA:FALSE",
                    "-addext",
                    "keyUsage=critical,digitalSignature",
                    "-addext",
                    "extendedKeyUsage=serverAuth",
                    "-addext",
                    "subjectAltName=DNS:localhost,IP:127.0.0.1",
                    "-out",
                    "self-signed.pem",
                ]);
                Certs { dir }
            }

            pub fn path(&self, file: &str) -> String {
                self.dir.join(file).to_string_lossy().into_owned()
            }

            /// A TLS acceptor that presents `cert` (with the leaf key).
            pub fn acceptor(&self, cert: &str) -> tokio_rustls::TlsAcceptor {
                use rustls::pki_types::pem::PemObject;
                let chain: Vec<_> = rustls::pki_types::CertificateDer::pem_file_iter(self.path(cert)).unwrap().map(|c| c.unwrap()).collect();
                let key = rustls::pki_types::PrivateKeyDer::from_pem_file(self.path("leaf.key")).unwrap();
                let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
                let config = rustls::ServerConfig::builder_with_provider(provider)
                    .with_safe_default_protocol_versions()
                    .unwrap()
                    .with_no_client_auth()
                    .with_single_cert(chain, key)
                    .unwrap();
                tokio_rustls::TlsAcceptor::from(Arc::new(config))
            }
        }

        impl Drop for Certs {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.dir);
            }
        }

        /// A server on 127.0.0.1 that sends the handshake (TLS offered), takes the
        /// SSLRequest, does TLS with `acceptor`, and, if a login arrives over it, asks for
        /// the password in full. Returns every byte it got over TLS.
        pub(in super::super) async fn tls_fake(acceptor: tokio_rustls::TlsAcceptor) -> (u16, tokio::task::JoinHandle<Vec<u8>>) {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let task = tokio::spawn(async move {
                let (mut tcp, _) = listener.accept().await.unwrap();
                tcp.write_all(&frames(&hex(HANDSHAKE), 0).0).await.unwrap();
                let mut ssl = [0u8; 36];
                if tcp.read_exact(&mut ssl).await.is_err() {
                    return Vec::new();
                }
                let Ok(mut tls) = acceptor.accept(tcp).await else { return Vec::new() };
                let mut got = Vec::new();
                let mut head = [0u8; 4];
                if tls.read_exact(&mut head).await.is_err() {
                    return got;
                }
                let len = u32::from_le_bytes([head[0], head[1], head[2], 0]) as usize;
                let mut body = vec![0u8; len];
                let _ = tls.read_exact(&mut body).await;
                got.extend_from_slice(&body);
                let _ = tls.write_all(&frames(&[0x01, 0x04], 3).0).await;
                let _ = tls.flush().await;
                let mut rest = vec![0u8; 4096];
                if let Ok(Ok(n)) = tokio::time::timeout(Duration::from_secs(2), tls.read(&mut rest)).await {
                    got.extend_from_slice(&rest[..n]);
                }
                got
            });
            (port, task)
        }

        fn holds_password(bytes: &[u8]) -> bool {
            bytes.windows(PASSWORD.len()).any(|w| w == PASSWORD.as_bytes())
        }

        /// A server that answers each command in turn with the given reply, then records
        /// what else arrives. Returns every command it was sent.
        async fn scripted_on(stream: UnixStream, answers: Vec<Vec<u8>>) -> tokio::task::JoinHandle<Vec<Vec<u8>>> {
            let mut server = stream;
            tokio::spawn(async move {
                let mut got = Vec::new();
                for answer in answers {
                    let Some((_, command)) = read_one(&mut server).await else { return got };
                    got.push(command);
                    if server.write_all(&answer).await.is_err() {
                        return got;
                    }
                }
                while let Ok(Some((_, command))) = tokio::time::timeout(Duration::from_millis(300), read_one(&mut server)).await {
                    got.push(command);
                }
                got
            })
        }

        async fn scripted(answers: Vec<Vec<u8>>) -> (Conn, tokio::task::JoinHandle<Vec<Vec<u8>>>) {
            let (client, server) = UnixStream::pair().unwrap();
            (logged_in(client), scripted_on(server, answers).await)
        }

        const START: &[u8] = b"\x03START TRANSACTION READ WRITE";
        const COMMIT: &[u8] = b"\x03COMMIT";
        const DO_0: &[u8] = b"\x03DO 0";

        // ---- M1-1 ----

        // The auditor's poc_commit_after_a_rollback_error_is_committed: a deadlock (1213)
        // rolls the transaction back; COMMIT must not be sent, nor Committed reported.
        #[tokio::test]
        async fn m1_1_commit_after_a_deadlock_is_unknown_and_commit_is_never_sent() {
            let (mut conn, task) = scripted(vec![
                reply(&[ok(3)]),
                reply(&[ok_payload(0, 1, 0, 3, b"")]),
                reply(&[err(1213, "40001", "Deadlock found when trying to get lock; try restarting transaction")]),
                // The client's DO 0: no transaction is open any more.
                reply(&[ok(2)]),
            ])
            .await;
            conn.start_transaction(Access::ReadWrite).await.unwrap();
            conn.execute("INSERT INTO marker VALUES ('x')").await.unwrap();
            assert_eq!(conn.execute("UPDATE t SET v = 'x' WHERE id = 2").await.unwrap_err().code(), Some(1213));
            let outcome = conn.commit().await;
            assert!(matches!(&outcome, TxOutcome::Unknown { server_error: Some(e), .. } if e.code == 1213), "{outcome:?}");
            let sent = task.await.unwrap();
            assert!(!sent.iter().any(|c| c == COMMIT), "COMMIT was sent after the server rolled the transaction back: {sent:?}");
            assert_eq!(sent.last().map(Vec::as_slice), Some(DO_0));
        }

        // A statement error that leaves the transaction open (a duplicate key): COMMIT is
        // still not sent, and the outcome is certain.
        #[tokio::test]
        async fn m1_1_commit_after_a_statement_error_is_not_committed_for_certain() {
            let (mut conn, task) =
                scripted(vec![reply(&[ok(3)]), reply(&[err(1062, "23000", "Duplicate entry '1' for key 't.PRIMARY'")]), reply(&[ok(3)])]).await;
            conn.start_transaction(Access::ReadWrite).await.unwrap();
            assert_eq!(conn.execute("INSERT INTO t VALUES (1)").await.unwrap_err().code(), Some(1062));
            let outcome = conn.commit().await;
            assert!(matches!(&outcome, TxOutcome::NotCommitted(why) if why.contains("1062")), "{outcome:?}");
            let sent = task.await.unwrap();
            assert_eq!(sent, vec![START.to_vec(), b"\x03INSERT INTO t VALUES (1)".to_vec(), DO_0.to_vec()]);
        }

        // rollback() after a lock wait timeout (the statement only rolled back) is certain;
        // after a deadlock (the whole transaction rolled back) it is not.
        #[tokio::test]
        async fn m1_1_rollback_after_an_error_says_only_what_is_certain() {
            let (mut conn, task) =
                scripted(vec![reply(&[ok(3)]), reply(&[err(1205, "HY000", "Lock wait timeout exceeded")]), reply(&[ok(3)]), reply(&[ok(2)])]).await;
            conn.start_transaction(Access::ReadWrite).await.unwrap();
            let _ = conn.execute("UPDATE t SET v = 1 WHERE id = 1").await;
            assert!(matches!(conn.rollback().await, TxOutcome::NotCommitted(_)));
            assert!(conn.is_open(), "a plain OK to ROLLBACK keeps the connection");
            conn.destroy();
            assert_eq!(task.await.unwrap().last().map(Vec::as_slice), Some(&b"\x03ROLLBACK"[..]));
            let (mut conn, task) = scripted(vec![reply(&[ok(3)]), reply(&[err(1213, "40001", "Deadlock")]), reply(&[ok(2)])]).await;
            conn.start_transaction(Access::ReadWrite).await.unwrap();
            let _ = conn.execute("UPDATE t SET v = 1 WHERE id = 1").await;
            let outcome = conn.rollback().await;
            assert!(matches!(&outcome, TxOutcome::Unknown { server_error: Some(e), .. } if e.code == 1213), "{outcome:?}");
            assert!(!conn.is_open());
            conn.destroy();
            task.await.unwrap();
        }

        // The auditor's poc_commit_without_any_transaction_is_committed.
        #[tokio::test]
        async fn m1_1_commit_without_a_transaction_is_unknown_and_nothing_is_sent() {
            let (conn, task) = scripted(vec![reply(&[ok(2)])]).await;
            let outcome = conn.commit().await;
            assert!(matches!(&outcome, TxOutcome::Unknown { why, .. } if why.contains("no transaction")), "{outcome:?}");
            assert!(task.await.unwrap().is_empty(), "COMMIT was sent with no transaction");
            let (mut conn, task) = scripted(vec![]).await;
            assert!(matches!(conn.rollback().await, TxOutcome::Unknown { .. }));
            conn.destroy();
            assert!(task.await.unwrap().is_empty(), "ROLLBACK was sent with no transaction");
        }

        // The auditor's live_m1_1_autocommit_off_hides_the_rollback_from_the_next_ok, by
        // its flags: inside the transaction, a reply without AUTOCOMMIT ends it.
        #[tokio::test]
        async fn m1_1_a_reply_without_autocommit_inside_the_transaction_ends_it() {
            let (mut conn, task) = scripted(vec![reply(&[ok(3)]), reply(&[ok_payload(0, 1, 0, status::IN_TRANS, b"")])]).await;
            conn.start_transaction(Access::ReadWrite).await.unwrap();
            let r = conn.execute("INSERT INTO marker VALUES ('x')").await;
            assert!(matches!(r, Err(WireError::TransactionEnded(_))), "{r:?}");
            assert!(!conn.is_open());
            assert!(matches!(conn.commit().await, TxOutcome::Unknown { .. }));
            task.await.unwrap();
        }

        // START TRANSACTION only with autocommit on and no transaction open, as the server
        // says; after an ERR, the client asks first.
        #[tokio::test]
        async fn m1_1_no_transaction_starts_unless_the_server_says_autocommit_is_on() {
            let (mut conn, task) = scripted(vec![reply(&[ok(3)])]).await;
            conn.status = Some(StatusFlags(0));
            assert!(matches!(conn.start_transaction(Access::ReadWrite).await, Err(WireError::Refused(m)) if m.contains("autocommit is off")));
            assert!(!conn.is_open());
            conn.destroy();
            assert!(task.await.unwrap().is_empty(), "START TRANSACTION was sent with autocommit off");
            // A transaction the client did not start is open.
            let (mut conn, task) = scripted(vec![]).await;
            conn.status = Some(StatusFlags(3));
            assert!(conn.start_transaction(Access::ReadWrite).await.is_err());
            conn.destroy();
            assert!(task.await.unwrap().is_empty());
            // State unknown (after an ERR): DO 0 first; it says autocommit is off.
            let (mut conn, task) = scripted(vec![reply(&[ok(0)])]).await;
            conn.status = None;
            assert!(conn.start_transaction(Access::ReadWrite).await.is_err());
            conn.destroy();
            assert_eq!(task.await.unwrap(), vec![DO_0.to_vec()]);
            // State unknown, and DO 0 says all is well: the transaction starts.
            let (mut conn, task) = scripted(vec![reply(&[ok(2)]), reply(&[ok(3)])]).await;
            conn.status = None;
            conn.start_transaction(Access::ReadWrite).await.unwrap();
            conn.destroy();
            assert_eq!(task.await.unwrap(), vec![DO_0.to_vec(), START.to_vec()]);
        }

        // ---- M1-2 ----

        // The auditor's poc_a_dropped_query_s_reply_is_taken_as_the_next_one_s.
        #[tokio::test]
        async fn m1_2_a_dropped_query_poisons_the_connection() {
            let (client, mut server) = UnixStream::pair().unwrap();
            let mut conn = logged_in(client);
            let task = tokio::spawn(async move {
                let _ = read_one(&mut server).await;
                tokio::time::sleep(Duration::from_millis(300)).await;
                let _ = server.write_all(&reply(&result(&[("A", 253, 255)], &[vec![Some(b"A")]], 2))).await;
                let next = read_one(&mut server).await;
                let _ = server.write_all(&reply(&result(&[("B", 253, 255)], &[vec![Some(b"B")]], 2))).await;
                next
            });
            assert!(tokio::time::timeout(Duration::from_millis(100), conn.select("SELECT 'A'")).await.is_err());
            assert!(!conn.is_open(), "a connection with a reply outstanding reports itself usable");
            tokio::time::sleep(Duration::from_millis(400)).await;
            let b = conn.select("SELECT 'B'").await;
            assert!(matches!(&b, Err(WireError::Lost(m)) if m.contains("dropped")), "the next call took a reply: {b:?}");
            conn.destroy();
            assert_eq!(task.await.unwrap(), None, "the next command was sent on a connection with a reply outstanding");
        }

        /// Which call is dropped.
        #[derive(Clone, Copy, Debug)]
        enum Call {
            Query,
            Ping,
            Rollback,
            Commit,
        }

        /// Drops `call` after `after` (the reply comes one byte every 2 ms, so each drop
        /// point lands at a different await), then checks that the connection is poisoned:
        /// the next call fails, commit and rollback are Unknown, and no further command is
        /// ever sent.
        async fn drop_once(call: Call, after: Duration, big: bool) {
            let (client, mut server) = UnixStream::pair().unwrap();
            let mut conn = match call {
                Call::Rollback | Call::Commit => {
                    let mut c = logged_in(client);
                    c.status = Some(StatusFlags(3));
                    c.tx = Tx::Open { read_only: false, failed: None, in_doubt: false };
                    c
                }
                _ => logged_in(client),
            };
            let answer = match call {
                Call::Query => reply(&result(&[("a", 253, 255)], &[vec![Some(b"0123456789")], vec![Some(b"x")]], 2)),
                Call::Ping | Call::Commit => reply(&[ok(2)]),
                Call::Rollback => reply(&[ok(2)]),
            };
            let task = tokio::spawn(async move {
                if big {
                    // Do not read for a while: the client's write of a large statement blocks.
                    tokio::time::sleep(Duration::from_millis(60)).await;
                }
                let mut commands = 0;
                if read_one(&mut server).await.is_some() {
                    commands += 1;
                    for b in &answer {
                        if server.write_all(&[*b]).await.is_err() {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(2)).await;
                    }
                }
                while let Ok(Some(_)) = tokio::time::timeout(Duration::from_millis(300), read_one(&mut server)).await {
                    commands += 1;
                }
                commands
            });
            let sql = if big { format!("SELECT '{}'", "x".repeat(4 << 20)) } else { "SELECT 1".to_string() };
            let label = format!("{call:?} dropped after {after:?} (big: {big})");
            // Whether the call finished in time; a call cut short must leave the connection
            // unusable (audit M3-16: without the in-flight flag it stays open).
            let finished = match call {
                Call::Query => tokio::time::timeout(after, conn.query(&sql)).await.is_ok(),
                Call::Ping => tokio::time::timeout(after, conn.ping()).await.is_ok(),
                Call::Rollback => tokio::time::timeout(after, conn.rollback()).await.is_ok(),
                Call::Commit => {
                    // commit consumes the connection: dropped, the connection goes with it.
                    let finished = tokio::time::timeout(after, conn.commit()).await;
                    let commands = task.await.unwrap();
                    assert!(commands <= 1, "{label}: {commands} commands");
                    if let Ok(outcome) = finished {
                        assert!(matches!(outcome, TxOutcome::Committed(_)), "{label}: {outcome:?}");
                    }
                    return;
                }
            };
            if !finished {
                assert!(!conn.is_open(), "{label}: a call dropped before its reply was read whole left the connection open");
            }
            let finished_whole = conn.is_open();
            if !finished_whole {
                // Poisoned (or closed): every later call fails, and says so.
                let next = conn.ping().await;
                assert!(next.is_err(), "{label}: the next call succeeded: {next:?}");
                let (client2, _) = UnixStream::pair().unwrap();
                let mut probe = std::mem::replace(&mut conn, logged_in(client2));
                match call {
                    Call::Rollback => assert!(matches!(probe.rollback().await, TxOutcome::Unknown { .. }), "{label}"),
                    _ => assert!(probe.query("SELECT 2").await.is_err(), "{label}"),
                }
                probe.destroy();
            }
            conn.destroy();
            let commands = task.await.unwrap();
            if !finished_whole {
                // The dropped command (whole, or cut short while it was being written) and
                // nothing after it.
                assert!(commands <= 1, "{label}: a command was sent after the dropped one");
            }
        }

        #[tokio::test]
        async fn m1_2_a_call_dropped_at_any_await_point_poisons_the_connection() {
            for call in [Call::Query, Call::Ping, Call::Rollback, Call::Commit] {
                for ms in [0u64, 1, 3, 6, 10, 15, 25, 40, 70, 120] {
                    drop_once(call, Duration::from_millis(ms), false).await;
                }
            }
            // Dropped while the statement itself is still being written.
            drop_once(Call::Query, Duration::from_millis(20), true).await;
        }

        // The auditor's live_m1_2_dropped_commit_then_rollback_reports_rolled_back, with a
        // fake: commit() now consumes the connection, so no rollback() can follow a dropped
        // commit (that would not compile); the connection is gone.
        #[tokio::test]
        async fn m1_2_a_dropped_commit_takes_the_connection_with_it() {
            let (client, mut server) = UnixStream::pair().unwrap();
            let mut conn = logged_in(client);
            let task = tokio::spawn(async move {
                let _ = read_one(&mut server).await; // START
                server.write_all(&reply(&[ok(3)])).await.unwrap();
                let commit = read_one(&mut server).await; // COMMIT, held
                tokio::time::sleep(Duration::from_millis(300)).await;
                let _ = server.write_all(&reply(&[ok(2)])).await;
                let mut rest = Vec::new();
                let eof = tokio::time::timeout(Duration::from_secs(2), server.read_to_end(&mut rest)).await;
                (commit, eof.is_ok(), rest)
            });
            conn.start_transaction(Access::ReadWrite).await.unwrap();
            assert!(tokio::time::timeout(Duration::from_millis(100), conn.commit()).await.is_err());
            let (commit, closed, rest) = task.await.unwrap();
            assert_eq!(commit, Some((0, COMMIT.to_vec())));
            assert!(closed && rest.is_empty(), "the connection was not closed, or more was sent: {rest:?}");
        }

        // ---- M1-3 ----

        fn verify(port: u16, mode: &str, ca: &str, host: &str) -> Arc<ConnectSpec> {
            let url = MySqlUrl::parse(&format!("mysql://u:{PASSWORD}@{host}:{port}/db?ssl-mode={mode}&ssl-ca={ca}")).unwrap();
            Arc::new(ConnectSpec::new(url).unwrap())
        }

        // The auditor's poc_the_client_trusts_any_verifier_it_is_given_and_sends_the_password:
        // there is no verifier to hand the client any more; a man in the middle with a
        // self-signed certificate gets nothing.
        #[tokio::test]
        async fn m1_3_a_man_in_the_middle_gets_no_password() {
            let certs = Certs::new("m1-3");
            let (port, server) = tls_fake(certs.acceptor("self-signed.pem")).await;
            let r = Conn::connect(verify(port, "VERIFY_CA", &certs.path("ca-a.pem"), "127.0.0.1")).await;
            let got = server.await.unwrap();
            assert!(matches!(&r, Err(WireError::Refused(m)) if m.contains("not issued by")), "{:?}", r.map(|c| c.destroy()));
            assert!(got.is_empty() && !holds_password(&got), "the man in the middle received {got:02x?}");
        }

        // Each certificate the checks must refuse is refused before any login byte; the
        // ones they must accept are accepted.
        #[tokio::test]
        async fn m1_3_certificates_refused_and_accepted() {
            let certs = Certs::new("m1-3-matrix");
            let ca = certs.path("ca-a.pem");
            for (cert, mode, host, words) in [
                ("self-signed.pem", "VERIFY_CA", "127.0.0.1", Some("not issued by")),
                ("other-ca.pem", "VERIFY_CA", "127.0.0.1", Some("not issued by")),
                ("expired.pem", "VERIFY_CA", "127.0.0.1", Some("expired")),
                ("self-signed.pem", "VERIFY_IDENTITY", "localhost", Some("not issued by")),
                ("other-ca.pem", "VERIFY_IDENTITY", "localhost", Some("not issued by")),
                ("expired.pem", "VERIFY_IDENTITY", "localhost", Some("expired")),
                ("wrong-name.pem", "VERIFY_IDENTITY", "localhost", Some("does not name")),
                // VERIFY_CA never looks at the name.
                ("wrong-name.pem", "VERIFY_CA", "127.0.0.1", None),
                ("good.pem", "VERIFY_CA", "127.0.0.1", None),
                ("good.pem", "VERIFY_IDENTITY", "localhost", None),
                ("good.pem", "VERIFY_IDENTITY", "127.0.0.1", None),
            ] {
                let (port, server) = tls_fake(certs.acceptor(cert)).await;
                let r = Conn::connect(verify(port, mode, &ca, host)).await;
                let got = server.await.unwrap();
                match words {
                    Some(words) => {
                        assert!(matches!(&r, Err(WireError::Refused(m)) if m.contains(words)), "{cert} {mode}: {:?}", r.map(|c| c.destroy()));
                        assert!(got.is_empty(), "{cert} {mode}: the server received {} bytes over TLS", got.len());
                    }
                    None => {
                        // The handshake response arrived over TLS, and then (the fake asked
                        // for full authentication) the password, as over a verified channel.
                        assert!(
                            got.starts_with(&(caps::ALWAYS | caps::SSL | caps::CONNECT_WITH_DB).to_le_bytes()),
                            "{cert} {mode}: {:02x?}",
                            &got[..got.len().min(8)]
                        );
                        assert!(holds_password(&got), "{cert} {mode}: {r:?}", r = r.as_ref().map(|_| ()));
                    }
                }
            }
        }

        // M1-10: no session resumption. A control client with resumption on does resume
        // against the same server; the client's own configuration never does.
        #[tokio::test]
        async fn m1_10_no_tls_session_is_ever_resumed() {
            let certs = Certs::new("m1-10");
            let check = TlsCheck { mode: TlsMode::VerifyCa, ca_file: Some(certs.path("ca-a.pem")), host: "127.0.0.1".into() };
            let ours = VerifiedTls::for_check(&check).unwrap().config();
            let mut control = (*ours).clone();
            control.resumption = rustls::client::Resumption::in_memory_sessions(16);
            let acceptor = certs.acceptor("good.pem");
            for (who, config, may_resume) in [("Chopmark", ours, false), ("a control client with resumption", Arc::new(control), true)] {
                let mut kinds = Vec::new();
                for _ in 0..3 {
                    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                    let port = listener.local_addr().unwrap().port();
                    let acceptor = acceptor.clone();
                    let server = tokio::spawn(async move {
                        let (tcp, _) = listener.accept().await.unwrap();
                        let mut tls = acceptor.accept(tcp).await.unwrap();
                        tls.write_all(b"x").await.unwrap();
                        tls.flush().await.unwrap();
                        let mut b = [0u8; 1];
                        let _ = tls.read(&mut b).await;
                        tls.get_ref().1.handshake_kind()
                    });
                    let tcp = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
                    let name = rustls::pki_types::ServerName::IpAddress(std::net::Ipv4Addr::LOCALHOST.into());
                    let mut tls = tokio_rustls::TlsConnector::from(config.clone()).connect(name, tcp).await.unwrap();
                    let mut b = [0u8; 1];
                    tls.read_exact(&mut b).await.unwrap();
                    // Let the session tickets that follow arrive before closing.
                    let _ = tokio::time::timeout(Duration::from_millis(50), tls.read(&mut b)).await;
                    drop(tls);
                    kinds.push(server.await.unwrap());
                }
                let resumed = kinds.iter().any(|k| *k == Some(rustls::HandshakeKind::Resumed));
                assert_eq!(resumed, may_resume, "{who}: {kinds:?}");
            }
        }

        // The auditor's pre_tls_bytes_and_late_cleartext_after_the_ssl_request: cleartext
        // that follows the SSLRequest reaches rustls, never the login.
        #[tokio::test]
        async fn m1_3_cleartext_after_the_ssl_request_reaches_only_rustls() {
            let certs = Certs::new("m1-3-clear");
            for answer in [frames(&[0x01, 0x04], 2).0, frames(&[&[0xFE][..], b"mysql_clear_password\0"].concat(), 2).0, frames(&ok(2), 2).0, vec![]] {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let port = listener.local_addr().unwrap().port();
                let server = tokio::spawn(async move {
                    let (mut tcp, _) = listener.accept().await.unwrap();
                    tcp.write_all(&frames(&hex(HANDSHAKE), 0).0).await.unwrap();
                    let mut ssl = [0u8; 36];
                    tcp.read_exact(&mut ssl).await.unwrap();
                    let mut rest = vec![0u8; 4096];
                    let n = tokio::time::timeout(Duration::from_millis(500), tcp.read(&mut rest)).await.ok().and_then(|r| r.ok()).unwrap_or(0);
                    rest.truncate(n);
                    if !answer.is_empty() {
                        let _ = tcp.write_all(&answer).await;
                        let mut more = Vec::new();
                        let _ = tokio::time::timeout(Duration::from_secs(2), tcp.read_to_end(&mut more)).await;
                        rest.extend(more);
                    }
                    (ssl, rest)
                });
                let r = Conn::connect(verify(port, "VERIFY_CA", &certs.path("ca-a.pem"), "127.0.0.1")).await;
                let (ssl, rest) = server.await.unwrap();
                assert!(r.is_err());
                assert!(!holds_password(&rest));
                assert_eq!(&ssl[..4], &[32, 0, 0, 1]);
                assert_eq!(u32::from_le_bytes(ssl[4..8].try_into().unwrap()), caps::ALWAYS | caps::SSL | caps::CONNECT_WITH_DB);
                assert_eq!(rest.first(), Some(&0x16), "a TLS record, nothing else");
            }
        }

        // ---- M1-4 ----

        // The auditor's live_transaction_state_divergence, part 4, with a fake: after an
        // implicit commit ends the transaction, commit() is Unknown, never "not sent".
        #[tokio::test]
        async fn m1_4_after_the_transaction_ended_commit_is_unknown() {
            let (mut conn, task) = scripted(vec![reply(&[ok(3)]), reply(&[ok_payload(0, 1, 0, 3, b"")]), reply(&[ok(2)])]).await;
            conn.start_transaction(Access::ReadWrite).await.unwrap();
            conn.execute("INSERT INTO marker VALUES ('x')").await.unwrap();
            assert!(matches!(conn.execute("CREATE TABLE IF NOT EXISTS side (a INT)").await, Err(WireError::TransactionEnded(_))));
            let outcome = conn.commit().await;
            assert!(matches!(&outcome, TxOutcome::Unknown { why, .. } if why.contains("no transaction is open")), "{outcome:?}");
            task.await.unwrap();
        }

        // A statement whose reply never came back whole: what it did is unknown.
        #[tokio::test]
        async fn m1_4_a_statement_cut_short_makes_the_transaction_unknown() {
            let (mut conn, task) = scripted(vec![reply(&[ok(3)]), reply(&[ok(3)])[..6].to_vec()]).await;
            conn.start_transaction(Access::ReadWrite).await.unwrap();
            conn.reply_timeout = Duration::from_millis(300);
            assert!(conn.execute("INSERT INTO marker VALUES ('x')").await.is_err());
            assert!(matches!(conn.commit().await, TxOutcome::Unknown { .. }));
            task.await.unwrap();
        }

        // ---- M1-5 ----

        #[tokio::test]
        async fn m1_5_transaction_control_behind_a_comment_and_a_lost_read_only() {
            for sql in [
                "/**/COMMIT",
                "/* x */ START TRANSACTION READ WRITE",
                "-- x\nCOMMIT",
                "--\tx\nCOMMIT",
                "#x\nROLLBACK",
                "/*!COMMIT*/",
                "/*!80000 COMMIT AND CHAIN */",
                "/*+ x */ BEGIN",
                "CALL p()",
                "  /**/ /**/xa start 'x'",
                "/* not closed",
            ] {
                assert!(matches!(check_statement(sql), Err(WireError::Refused(_))), "{sql:?} was not refused");
            }
            for sql in
                ["SELECT 1", "/* note */ SELECT 1", "--x", "SELECT 1 -- COMMIT", "DO 0", "SET TRANSACTION ISOLATION LEVEL READ COMMITTED", "KILL QUERY 5"]
            {
                assert!(check_statement(sql).is_ok(), "{sql:?} was refused");
            }
            // In a read-only transaction, a reply that says read-write ends it.
            let (mut conn, task) = scripted(vec![reply(&[ok(0x2003)]), reply(&[ok(3)])]).await;
            conn.start_transaction(Access::ReadOnly).await.unwrap();
            assert!(matches!(conn.execute("DO 1").await, Err(WireError::TransactionEnded(_))));
            conn.destroy();
            task.await.unwrap();
        }

        // ---- M1-6 ----

        #[test]
        fn m1_6_rows_are_counted_at_their_cost_in_memory() {
            let cell = std::mem::size_of::<Cell>() as u64;
            assert!(row_size(&vec![Some(Vec::new()); 4096]) >= 4096 * cell, "empty cells");
            assert!(row_size(&vec![None; 4096]) >= 4096 * cell, "NULL cells");
            assert!(row_size(&[Some(vec![0u8; 100])]) >= 100 + cell + std::mem::size_of::<Vec<Cell>>() as u64);
            // The cost is known, and the row checked whole, before anything is copied.
            let all: Vec<u8> = (0..=255u8).collect();
            let p = row(&[None, Some(b""), Some(&all), Some(b"x")]);
            let (spans, cost) = row_spans(&p, 4).unwrap();
            let cells = parse_row(&p, 4).unwrap();
            assert_eq!(cost, row_size(&cells));
            // The largest value keeps the packet's own buffer; the others are copied.
            assert_eq!(cells_from_owned(p.clone(), &spans), cells);
            assert!(row_spans(&p[..p.len() - 1], 4).is_err());
        }

        // ---- M1-7 ----

        // The auditor's poc_late_bytes_after_a_committed_ok_become_the_next_reply, for a
        // statement: bytes that arrive later are never the next reply.
        #[tokio::test]
        async fn m1_7_late_bytes_are_never_taken_as_the_next_reply() {
            let (client, mut server) = UnixStream::pair().unwrap();
            let mut conn = logged_in(client);
            let task = tokio::spawn(async move {
                let _ = read_one(&mut server).await;
                server.write_all(&reply(&[ok(2)])).await.unwrap();
                tokio::time::sleep(Duration::from_millis(50)).await;
                server.write_all(&reply(&result(&[("forged", 253, 255)], &[vec![Some(b"stale")]], 2))).await.unwrap();
                read_one(&mut server).await
            });
            conn.execute("DO 0").await.unwrap();
            tokio::time::sleep(Duration::from_millis(150)).await;
            let r = conn.select("SELECT 'next'").await;
            assert!(
                matches!(&r, Err(WireError::Lost(m)) if m.contains("unasked") || m.contains("nothing was asked")),
                "the late bytes were taken as the reply: {r:?}"
            );
            assert!(!conn.is_open());
            conn.destroy();
            assert_eq!(task.await.unwrap(), None, "the next command was sent after unasked-for bytes arrived");
        }

        // ... and for COMMIT: the connection ends with the commit, so they are never read.
        #[tokio::test]
        async fn m1_7_nothing_is_read_after_commit() {
            let (client, mut server) = UnixStream::pair().unwrap();
            let mut conn = logged_in(client);
            let task = tokio::spawn(async move {
                let _ = read_one(&mut server).await; // START
                server.write_all(&reply(&[ok(3)])).await.unwrap();
                let _ = read_one(&mut server).await; // COMMIT
                server.write_all(&reply(&[ok(2)])).await.unwrap();
                tokio::time::sleep(Duration::from_millis(50)).await;
                let _ = server.write_all(&reply(&result(&[("forged", 253, 255)], &[vec![Some(b"stale")]], 2))).await;
                let mut rest = Vec::new();
                let _ = tokio::time::timeout(Duration::from_secs(2), server.read_to_end(&mut rest)).await;
                rest
            });
            conn.start_transaction(Access::ReadWrite).await.unwrap();
            assert!(matches!(conn.commit().await, TxOutcome::Committed(_)));
            assert!(task.await.unwrap().is_empty(), "the client sent more after COMMIT");
        }

        // ---- M1-8 ----

        #[test]
        fn m1_8_server_text_is_made_printable() {
            let m = parse_err(&err(1062, "23000", "Duplicate entry 'a\nChopmark: applied\u{202E}x\u{200B}' for key 't.PRIMARY'"), true).unwrap().message;
            assert!(!m.contains('\n') && !m.contains('\u{202E}') && !m.contains('\u{200B}'), "{m:?}");
            assert!(!printable("a\u{2066}b\u{2028}c\u{FE0F}d\u{E0041}".as_bytes(), 50).contains(['\u{2066}', '\u{2028}', '\u{FE0F}', '\u{E0041}']));
            assert_eq!(printable("Zürich 東京 😀".as_bytes(), 50), "Zürich 東京 😀");
        }

        // ---- M1-9 (a documented limit, unchanged): a server that knows no password can
        // complete the fast path, and the scramble can be guessed offline. Only the channel
        // check protects the password; this test keeps that visible.
        #[tokio::test]
        async fn m1_9_the_fast_path_proves_nothing_about_the_server() {
            let (client, mut server) = UnixStream::pair().unwrap();
            let spec = Arc::new(ConnectSpec::new(MySqlUrl::parse(&format!("mysql://u:{PASSWORD}@/db?socket=/x&socket-peer-uid=0")).unwrap()).unwrap());
            let mut h = hex(HANDSHAKE);
            for i in 0..8 {
                h[13 + i] = 0;
            }
            let part2 = h.len() - 22 - 13;
            for i in 0..12 {
                h[part2 + i] = 0;
            }
            let task = tokio::spawn(async move {
                server.write_all(&frames(&h, 0).0).await.unwrap();
                let (_, response) = read_one(&mut server).await.unwrap();
                server.write_all(&[frames(&[0x01, 0x03], 2).0, frames(&ok(2), 3).0].concat()).await.unwrap();
                let _ = read_one(&mut server).await;
                server.write_all(&reply(&result(&[("CONNECTION_ID()", 8, 63)], &[vec![Some(b"11")]], 2))).await.unwrap();
                response
            });
            let mut io = Io::new(Stream::Unix(client), Duration::from_secs(5));
            let hs = read_handshake(&mut io).await.unwrap();
            let conn = Conn::login(io, Channel::CheckedSocket, hs, spec, 1 << 24).await.unwrap();
            assert_eq!(conn.login_path(), LoginPath::FastAuth);
            conn.destroy();
            let response = task.await.unwrap();
            let scramble: [u8; 32] = response[35..67].try_into().unwrap();
            assert_eq!(auth::scramble(PASSWORD.as_bytes(), &[0u8; 20]), scramble);
        }

        // ---- M1-13 ----

        // A session the server ended while the client's clean transaction was idle (ERR
        // 4031, wait_timeout): nothing of it can have committed.
        #[tokio::test]
        async fn m1_13_a_session_ended_while_idle_is_not_committed() {
            let (client, mut server) = UnixStream::pair().unwrap();
            let mut conn = logged_in(client);
            let task = tokio::spawn(async move {
                let _ = read_one(&mut server).await;
                server.write_all(&reply(&[ok(3)])).await.unwrap();
                let _ = read_one(&mut server).await;
                server.write_all(&reply(&[ok_payload(0, 1, 0, 3, b"")])).await.unwrap();
                tokio::time::sleep(Duration::from_millis(50)).await;
                server.write_all(&frames(&err(4031, "HY000", "The client was disconnected by the server because of inactivity."), 0).0).await.unwrap();
            });
            conn.start_transaction(Access::ReadWrite).await.unwrap();
            conn.execute("INSERT INTO marker VALUES ('x')").await.unwrap();
            task.await.unwrap();
            tokio::time::sleep(Duration::from_millis(100)).await;
            let outcome = conn.commit().await;
            assert!(matches!(outcome, TxOutcome::NotCommitted(_)), "{outcome:?}");
        }

        /// The heap this thread allocates while a future runs, at its peak (audit M3-12). The
        /// counting allocator applies to the test binary only, and counts only on a thread
        /// that is measuring.
        mod heap {
            use std::alloc::{GlobalAlloc, Layout, System};
            use std::cell::Cell;

            thread_local! {
                static ON: Cell<bool> = const { Cell::new(false) };
                static NOW: Cell<i64> = const { Cell::new(0) };
                static PEAK: Cell<i64> = const { Cell::new(0) };
            }

            fn add(n: i64) {
                if ON.try_with(Cell::get).unwrap_or(false) {
                    let now = NOW.try_with(|c| {
                        c.set(c.get() + n);
                        c.get()
                    });
                    if let Ok(now) = now {
                        let _ = PEAK.try_with(|p| p.set(p.get().max(now)));
                    }
                }
            }

            pub struct Counting;

            // SAFETY: every call is forwarded to the system allocator unchanged; this only counts.
            unsafe impl GlobalAlloc for Counting {
                unsafe fn alloc(&self, l: Layout) -> *mut u8 {
                    let p = unsafe { System.alloc(l) };
                    if !p.is_null() {
                        add(l.size() as i64);
                    }
                    p
                }
                unsafe fn alloc_zeroed(&self, l: Layout) -> *mut u8 {
                    let p = unsafe { System.alloc_zeroed(l) };
                    if !p.is_null() {
                        add(l.size() as i64);
                    }
                    p
                }
                unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
                    unsafe { System.dealloc(p, l) };
                    add(-(l.size() as i64));
                }
                unsafe fn realloc(&self, p: *mut u8, l: Layout, new: usize) -> *mut u8 {
                    let q = unsafe { System.realloc(p, l, new) };
                    if !q.is_null() {
                        add(new as i64 - l.size() as i64);
                    }
                    q
                }
            }

            #[global_allocator]
            static COUNTING: Counting = Counting;

            /// Runs `f` and returns its output and the most heap this thread held above where
            /// it started.
            pub async fn measure<T>(f: impl std::future::Future<Output = T>) -> (T, u64) {
                NOW.with(|c| c.set(0));
                PEAK.with(|c| c.set(0));
                ON.with(|c| c.set(true));
                let out = f.await;
                ON.with(|c| c.set(false));
                (out, PEAK.with(Cell::get).max(0) as u64)
            }
        }

        // ---- audit M3 ----

        // M3-11: vertical tab, form feed and the other whitespace MySQL skips before the first
        // word, and PREPARE, EXECUTE, DEALLOCATE and HANDLER, are refused; inside a transaction
        // nothing of them is sent, so ROLLBACK's NotCommitted stays true.
        #[tokio::test]
        async fn m3_11_the_first_word_check_skips_all_of_mysqls_whitespace() {
            for sql in [
                "\x0bCOMMIT AND CHAIN",
                "\x0bBEGIN",
                "\x0cROLLBACK",
                "\x0b\x0c\t\r\n COMMIT",
                "/* x */\x0bCOMMIT",
                "\x0bCALL p_commit()",
                "PREPARE s FROM 'COMMIT AND CHAIN'",
                "execute s",
                "\x0bEXECUTE s",
                "DEALLOCATE PREPARE s",
                "HANDLER t OPEN",
            ] {
                assert!(matches!(check_statement(sql), Err(WireError::Refused(_))), "{sql:?}");
            }
            assert!(check_statement("\x0bSELECT 1").is_ok());
            let (mut conn, task) = scripted(vec![reply(&[ok(3)]), reply(&[ok(2)])]).await;
            conn.start_transaction(Access::ReadWrite).await.unwrap();
            for sql in ["\x0bCOMMIT AND CHAIN", "PREPARE s FROM 'COMMIT AND CHAIN'", "EXECUTE s"] {
                assert!(matches!(conn.execute(sql).await, Err(WireError::Refused(_))), "{sql:?}");
            }
            conn.destroy();
            assert_eq!(task.await.unwrap(), vec![START.to_vec()], "a refused statement was sent");
        }

        // M3-12: after a long packet the read buffer is given back before the row's cells are
        // copied, so a row of two 6 MiB values peaks at about twice what it counts, not 2.5
        // times (the auditor's mem-harder case d), measured on this thread's heap.
        #[test]
        fn m3_12_the_read_buffer_is_given_back_after_a_long_packet() {
            let v = vec![b'z'; 6 << 20];
            let packets = result(&[("a", column_type::VAR_STRING, 255), ("b", column_type::VAR_STRING, 255)], &[vec![Some(&v[..]), Some(&v[..])]], 2);
            let bytes = reply(&packets);
            let budgets = Budgets { max_packet: 16 << 20, max_row_bytes: 16 << 20, max_result_bytes: 16 << 20, ..Budgets::default() };
            let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
            let (peak, counted) = rt.block_on(async move {
                let (client, mut server) = UnixStream::pair().unwrap();
                let mut conn = logged_in(client);
                conn.budgets = budgets;
                let srv = tokio::spawn(async move {
                    let _ = read_one(&mut server).await;
                    let _ = server.write_all(&bytes).await;
                    tokio::time::sleep(Duration::from_millis(200)).await;
                });
                let (r, peak) = heap::measure(conn.query("SELECT x")).await;
                let counted = match &r {
                    Ok(Reply::Rows(rs)) => rs.rows.iter().map(|row| row_size(row)).sum::<u64>(),
                    other => panic!("{other:?}"),
                };
                conn.destroy();
                let _ = srv.await;
                (peak, counted)
            });
            let ratio = peak as f64 / counted as f64;
            assert!(ratio < 2.2, "peak {peak} bytes for {counted} counted ({ratio:.2} times)");
        }

        // M3-13: server text is made printable with the product's own tables of what does not
        // show (unicode_tables::UNSEEN, as the pages use), and a Cyrillic or Greek letter inside
        // a Latin word is replaced as the pages flag it.
        #[test]
        fn m3_13_server_text_uses_the_products_tables() {
            for c in ['\u{00A0}', '\u{1680}', '\u{2000}', '\u{200A}', '\u{202F}', '\u{205F}', '\u{2800}', '\u{3000}', '\u{E000}', '\u{F8FF}', '\u{F0000}', '\u{10FFFD}'] {
                let text = format!("Duplicate{c}entry");
                assert_eq!(printable(text.as_bytes(), 100), "Duplicate\u{FFFD}entry", "U+{:04X}", c as u32);
                assert_eq!(message_text(text.as_bytes()), "Duplicate\u{FFFD}entry", "U+{:04X}", c as u32);
            }
            // "pаypal" with a Cyrillic а; a word wholly in Cyrillic is left as it is.
            assert_eq!(printable("p\u{0430}ypal and \u{0430}\u{0431}".as_bytes(), 100), "p\u{FFFD}ypal and \u{0430}\u{0431}");
            assert_eq!(printable("café 東京 ok".as_bytes(), 100), "café 東京 ok");
        }

        // M3-15: a rollback() dropped while ROLLBACK waits, then rollback() and commit(): both
        // Unknown, and neither says ROLLBACK was not sent (the fork's PoC, case 3).
        #[tokio::test]
        async fn m3_15_after_a_dropped_rollback_the_words_say_rollback_was_sent() {
            let (client, mut server) = UnixStream::pair().unwrap();
            let mut conn = logged_in(client);
            let task = tokio::spawn(async move {
                let _ = read_one(&mut server).await;
                server.write_all(&reply(&[ok(3)])).await.unwrap();
                let _ = read_one(&mut server).await; // ROLLBACK, answered late
                tokio::time::sleep(Duration::from_millis(300)).await;
                let _ = server.write_all(&reply(&[ok(2)])).await;
            });
            conn.start_transaction(Access::ReadWrite).await.unwrap();
            assert!(tokio::time::timeout(Duration::from_millis(100), conn.rollback()).await.is_err());
            let again = conn.rollback().await;
            let commit = conn.commit().await;
            let _ = task.await;
            for outcome in [&again, &commit] {
                let TxOutcome::Unknown { why, .. } = outcome else { panic!("{outcome:?}") };
                assert!(why.contains("ROLLBACK was sent") && !why.contains("was not sent;") && !why.contains("no transaction started"), "{why}");
            }
        }

        // ---- M1-14 ----

        #[test]
        fn m1_14_a_refusal_does_not_print_the_host() {
            let e = MySqlUrl::parse("mysql://owner:Zq7xWvKp@Pt9LmQr/app?ssl-mode=VERIFY_CA&ssl-ca=/x.pem").unwrap_err();
            assert!(!e.contains("Pt9LmQr"), "{e}");
        }

        // M3-14: with VERIFY_IDENTITY the tail of a password that holds an unencoded @ is read
        // as the host. No refusal or error prints it; two unencoded @ are refused.
        #[tokio::test]
        async fn m3_14_no_refusal_prints_the_host() {
            let e = MySqlUrl::parse("mysql://owner:Zq7x@WvKp@db.example.com/app?ssl-mode=VERIFY_IDENTITY").unwrap_err();
            assert!(!e.contains("WvKp") && !e.contains("Zq7x") && e.contains("%40"), "{e}");
            let url = MySqlUrl::parse("mysql://owner:Zq7xWvKp@Pt9LmQr/app?ssl-mode=VERIFY_IDENTITY").unwrap();
            assert!(!url.describe().contains("Pt9LmQr"), "{}", url.describe());
            // A refused connection (nothing listens on port 1 of this machine), in every mode.
            for mode in ["VERIFY_IDENTITY", "VERIFY_CA&ssl-ca=/nonexistent/ca.pem"] {
                let url = MySqlUrl::parse(&format!("mysql://owner:p@127.0.0.1:1/app?ssl-mode={mode}")).unwrap();
                let Ok(spec) = ConnectSpec::new(url) else { continue };
                let e = Conn::connect(Arc::new(spec)).await.err().unwrap().to_string();
                assert!(!e.contains("127.0.0.1"), "{e}");
            }
            let e = tcp_connect("127.0.0.1", 1).await.err().unwrap().to_string();
            assert!(!e.contains("127.0.0.1") && e.contains("port 1"), "{e}");
            let check = TlsCheck { mode: TlsMode::VerifyIdentity, ca_file: None, host: "Pt9LmQr".into() };
            let shown = tls_failure("Pt9LmQr", 3306, &check, &std::io::Error::other("x"));
            assert!(!shown.contains("Pt9LmQr"), "{shown}");
            assert!(!server_name("Pt9 LmQr", &check).err().unwrap().to_string().contains("LmQr"));
        }

        // ---- additions from the adapter's test suite (ASSUMPTIONS.md A2, A-F2, A-F8) ----

        // A2: `mysql://u:p@localhost/app?socket=...` (MySQL's own convention) means the
        // socket and nothing else; no other host, and no port, goes with a socket.
        #[tokio::test]
        async fn a2_localhost_with_a_socket_means_the_socket_and_nothing_else() {
            for host in ["localhost", "LOCALHOST", "LocalHost"] {
                let u = MySqlUrl::parse(&format!("mysql://u:p@{host}/app?socket=/tmp/m.sock")).unwrap_or_else(|e| panic!("{host}: {e}"));
                assert_eq!(u.place, Place::Socket { path: "/tmp/m.sock".into(), peer_uid: None }, "{host}");
            }
            assert!(MySqlUrl::parse("mysql://u:p@/app?socket=/tmp/m.sock").is_ok(), "the empty host stays accepted");
            for rest in [
                "127.0.0.1/app?socket=/tmp/m.sock",
                "localhost:3306/app?socket=/tmp/m.sock",
                "LOCALHOST:3306/app?socket=/tmp/m.sock",
                "localhost:/app?socket=/tmp/m.sock",
                "[::1]/app?socket=/tmp/m.sock",
                "db.example.com/app?socket=/tmp/m.sock",
                ":3306/app?socket=/tmp/m.sock",
            ] {
                assert!(MySqlUrl::parse(&format!("mysql://u:p@{rest}")).is_err(), "{rest} was accepted");
            }
            let owner = MySqlUrl::parse("mysql://root@localhost/app?socket=/tmp/m.sock").unwrap().with_peer_uid(7);
            let role = owner.role_url("chopmark_reader", "pw");
            assert_eq!(role, "mysql://chopmark_reader:pw@localhost/app?socket=%2Ftmp%2Fm.sock&socket-peer-uid=7");
            assert_eq!(MySqlUrl::parse(&role).unwrap().place, owner.place);
            // Never TCP: a listener where localhost's default port is sees nothing, while the
            // socket gets the connection.
            use std::os::unix::fs::MetadataExt;
            let dir = std::env::temp_dir().join(format!("cm-b2-a2-{}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            let path = dir.join("m.sock");
            let _ = std::fs::remove_file(&path);
            let unix = tokio::net::UnixListener::bind(&path).unwrap();
            let me = std::fs::metadata(&dir).unwrap().uid();
            let tcp = tokio::net::TcpListener::bind(("127.0.0.1", DEFAULT_PORT_FOR_TEST)).await.expect("port 3306 is free for this test");
            let socket_side = tokio::spawn(async move {
                let (mut s, _) = unix.accept().await.unwrap();
                s.write_all(&frames(&hex(HANDSHAKE), 0).0).await.unwrap();
                // Then nothing: the login fails, which is enough here.
                true
            });
            let url = MySqlUrl::parse(&format!("mysql://u:p@localhost/app?socket={}&socket-peer-uid={me}", path.display())).unwrap();
            let mut spec = ConnectSpec::new(url).unwrap();
            spec.timeouts.connect = Duration::from_millis(500);
            let _ = Conn::connect(Arc::new(spec)).await;
            assert!(socket_side.await.unwrap(), "the socket was not used");
            assert!(tokio::time::timeout(Duration::from_millis(300), tcp.accept()).await.is_err(), "a TCP connection was opened");
            std::fs::remove_dir_all(&dir).unwrap();
        }

        const DEFAULT_PORT_FOR_TEST: u16 = super::super::super::url::DEFAULT_PORT;

        // A-F2: the wrong-CA sentence names "a certificate authority Chopmark trusts".
        #[tokio::test]
        async fn af2_the_wrong_ca_sentence() {
            let certs = Certs::new("af2");
            let ca = certs.path("ca-a.pem");
            let (port, server) = tls_fake(certs.acceptor("other-ca.pem")).await;
            let r = Conn::connect(verify(port, "VERIFY_CA", &ca, "127.0.0.1")).await;
            server.await.unwrap();
            let e = r.err().unwrap().to_string();
            assert!(e.contains(&format!("was not issued by a certificate authority Chopmark trusts (the CA file {ca})")), "{e}");
        }

        // A-F8: the packet-budget sentence says "more than the N bytes Chopmark accepts".
        #[tokio::test]
        async fn af8_the_packet_budget_sentence() {
            let (r, _, _) = query_with(vec![0xD0, 0x07, 0x00, 1], Budgets { max_packet: 1024, ..Budgets::default() }).await;
            let e = r.unwrap_err().to_string();
            assert!(e.contains("MySQL sent a packet of more than the 1024 bytes Chopmark accepts here."), "{e}");
        }

        // ---- M1-16: the auditor's commit matrix, and its structured fuzz ----

        #[tokio::test]
        async fn every_way_a_reply_to_commit_can_arrive() {
            #[derive(Debug, PartialEq)]
            enum K {
                Committed,
                Unknown,
            }
            let d = Duration::from_millis(300);
            let cases: Vec<(&str, Vec<u8>, K)> = vec![
                ("plain OK (autocommit)", reply(&[ok(2)]), K::Committed),
                ("OK + warnings", reply(&[[vec![0], lenenc(0), lenenc(0), 2u16.to_le_bytes().to_vec(), 5u16.to_le_bytes().to_vec()].concat()]), K::Committed),
                ("OK + SESSION_STATE_CHANGED", reply(&[ok(0x4002)]), K::Committed),
                (
                    "OK non-minimal lenenc 0",
                    reply(&[[vec![0, 0xFC, 0, 0, 0], 2u16.to_le_bytes().to_vec(), 0u16.to_le_bytes().to_vec()].concat()]),
                    K::Committed,
                ),
                ("OK, then close at once", [reply(&[ok(2)])].concat(), K::Committed),
                ("plain OK, autocommit off", reply(&[ok(0)]), K::Unknown),
                ("OK + IN_TRANS_READONLY", reply(&[ok(0x2002)]), K::Unknown),
                ("OK, IN_TRANS (completion_type=CHAIN)", reply(&[ok(3)]), K::Unknown),
                ("OK, MORE_RESULTS", reply(&[ok(0x000A)]), K::Unknown),
                ("OK with text", reply(&[ok_payload(0, 0, 0, 2, &lstr(b"x"))]), K::Unknown),
                ("OK affected=1", reply(&[ok_payload(0, 1, 0, 2, b"")]), K::Unknown),
                ("0xFE end packet", reply(&[end(2)]), K::Unknown),
                ("ERR 1180", reply(&[err(1180, "HY000", "Got error 1 during COMMIT")]), K::Unknown),
                ("ERR 4031", reply(&[err(4031, "HY000", "disconnected")]), K::Unknown),
                ("ERR without SQLSTATE", reply(&[[&[0xFF, 0xA4, 0x04][..], b"x"].concat()]), K::Unknown),
                ("nothing", Vec::new(), K::Unknown),
                ("half a header", vec![7, 0], K::Unknown),
                ("half a body", reply(&[ok(2)])[..7].to_vec(), K::Unknown),
                ("OK + 1 byte", [reply(&[ok(2)]), vec![0x41]].concat(), K::Unknown),
                ("OK + OK", reply(&[ok(2), ok(2)]), K::Unknown),
                ("late UPDATE reply", reply(&[ok_payload(0, 1, 0, 3, &lstr(b"Rows matched: 1  Changed: 1  Warnings: 0"))]), K::Unknown),
                ("late SELECT reply", reply(&result(&[("x", 253, 255)], &[vec![Some(b"1")]], 3)), K::Unknown),
                ("OK with sequence id 2", frames(&ok(2), 2).0, K::Unknown),
                ("OK of 70 KiB", reply(&[ok_payload(0, 0, 0, 2, &lstr(&vec![b'x'; 70_000]))]), K::Unknown),
                ("empty packet", reply(&[vec![]]), K::Unknown),
            ];
            for (name, answer, expected) in cases {
                let (out, sent) = commit_against(answer, d).await;
                let got = match out {
                    TxOutcome::Committed(_) => K::Committed,
                    TxOutcome::Unknown { .. } => K::Unknown,
                    TxOutcome::NotCommitted(w) => panic!("{name}: NotCommitted after COMMIT was sent: {w}"),
                };
                assert_eq!(got, expected, "{name}");
                assert_eq!(sent, vec![COMMIT.to_vec()], "{name}: the client sent more than COMMIT");
            }
        }

        #[derive(Clone, Debug, PartialEq)]
        struct Model {
            names: Vec<Vec<u8>>,
            rows: Vec<Vec<Option<Vec<u8>>>>,
        }

        fn gen_model(rng: &mut Rng) -> Model {
            let ncols = 1 + rng.below(5);
            let names = (0..ncols)
                .map(|i| match rng.below(4) {
                    0 => vec![0xFB, 0x1b, b'[', b'3', b'1', b'm'],
                    1 => b"NULL".to_vec(),
                    _ => format!("c{i}").into_bytes(),
                })
                .collect();
            let lens = [0usize, 1, 2, 3, 250, 251, 252, 255, 256, 1000, 65_535, 65_536, 70_000];
            let rows = (0..rng.below(6))
                .map(|_| {
                    (0..ncols)
                        .map(|_| {
                            if rng.below(6) == 0 {
                                return None;
                            }
                            let len = lens[rng.below(lens.len())];
                            let mut v: Vec<u8> = (0..len).map(|_| rng.next() as u8).collect();
                            if !v.is_empty() && rng.below(2) == 0 {
                                v[0] = [0x00u8, 0xFB, 0xFC, 0xFD, 0xFE, 0xFF, b'N'][rng.below(7)];
                            }
                            Some(v)
                        })
                        .collect()
                })
                .collect();
            Model { names, rows }
        }

        fn model_packets(m: &Model) -> Vec<Vec<u8>> {
            let mut packets = vec![lenenc(m.names.len() as u64)];
            packets.extend(m.names.iter().map(|n| {
                let mut c = coldef("x", 253, 255);
                // Replace the two names ("x") with the model's.
                let at = lstr(b"def").len() + lstr(b"app").len() + 2 * lstr(b"t").len();
                c.splice(at..at + 4, [lstr(n), lstr(n)].concat());
                c
            }));
            packets.extend(m.rows.iter().map(|r| r.iter().flat_map(|c| c.as_ref().map_or(vec![0xFB], |v| lstr(v))).collect()));
            packets.push(end(2));
            packets
        }

        // The auditor's fuzz_structured_replies: valid replies come back exactly (or meet a
        // budget); mutated ones never panic, hang, pass a budget, or leave a lost
        // connection open.
        #[tokio::test]
        async fn fuzz_structured_replies() {
            let mut rng = Rng(0xA2A2_5EED_1234_5678);
            for round in 0..400 {
                let model = gen_model(&mut rng);
                let packets = model_packets(&model);
                let cut = rng.below(4) == 0;
                let budgets = Budgets {
                    max_packet: 1 << 20,
                    max_columns: 8,
                    max_rows: 4,
                    max_row_bytes: 1 << 19,
                    max_result_bytes: 1 << 20,
                    over: if cut { OverBudget::Cut } else { OverBudget::Stop },
                };
                let input = if round % 4 == 0 { reply(&packets) } else { rng.mutate(&reply(&packets)) };
                let (r, open, sent) = against(
                    input,
                    |c| {
                        c.budgets = budgets;
                        c.reply_timeout = Duration::from_secs(3);
                    },
                    async |c: &mut Conn| c.query("SELECT x").await,
                )
                .await;
                assert!(sent.is_empty(), "round {round}: the client sent {sent:02x?}");
                if round % 4 == 0 {
                    match &r {
                        Ok(Reply::Rows(rs)) => {
                            let names: Vec<Vec<u8>> = rs.columns.iter().map(|c| c.name.clone()).collect();
                            assert_eq!(names, model.names, "round {round}");
                            assert_eq!(rs.rows[..], model.rows[..rs.rows.len()], "round {round}");
                            assert!(rs.rows.len() == model.rows.len() || rs.cut, "round {round}: rows missing without cut");
                            assert!(open);
                        }
                        Err(WireError::TooLarge(_)) => assert!(!open),
                        other => panic!("round {round}: a valid reply gave {other:?}"),
                    }
                    continue;
                }
                match &r {
                    Err(e) if e.conversation_lost() => assert!(!open, "round {round}: {e}"),
                    Ok(Reply::Rows(rs)) => {
                        assert!(rs.rows.len() as u64 <= budgets.max_rows);
                        assert!(rs.rows.iter().all(|row| row.len() == rs.columns.len()));
                    }
                    _ => {}
                }
            }
        }

        // The auditor's fuzz_login_sequences: the password leaves only right after a
        // "perform full authentication" that followed nothing but at most one switch, and
        // never twice.
        #[tokio::test]
        async fn fuzz_login_sequences() {
            let mut rng = Rng(0x10C1_A2A2_0000_0001);
            let choices: Vec<Vec<u8>> = vec![
                vec![0x01, 0x03],
                vec![0x01, 0x04],
                [&[0xFE][..], b"caching_sha2_password\0", &[0x41; 20], &[0]].concat(),
                [&[0xFE][..], b"mysql_clear_password\0", &[0x41; 20], &[0]].concat(),
                [&[0xFE][..], b"caching_sha2_passwor\0", &[0x41; 20], &[0]].concat(),
                ok(2),
                err(1045, "28000", "Access denied"),
                vec![0x02, 0x41],
                b"\x01-----BEGIN PUBLIC KEY-----\n".to_vec(),
                vec![0x01, 0x04, 0x00],
                vec![0x01, 0x03, 0x01, 0x04],
                vec![0xFB, b'/'],
                vec![],
            ];
            for round in 0..300 {
                let script: Vec<usize> = (0..1 + rng.below(4)).map(|_| rng.below(choices.len())).collect();
                let packets: Vec<Vec<u8>> = script.iter().map(|i| choices[*i].clone()).collect();
                let (client, mut server) = UnixStream::pair().unwrap();
                let spec = Arc::new(ConnectSpec::new(MySqlUrl::parse(&format!("mysql://u:{PASSWORD}@/db?socket=/x&socket-peer-uid=0")).unwrap()).unwrap());
                let srv = tokio::spawn(async move {
                    server.write_all(&frames(&hex(HANDSHAKE), 0).0).await.unwrap();
                    let _ = read_one(&mut server).await;
                    let mut seq = 2u8;
                    let mut sent_by_client: Vec<(usize, Vec<u8>)> = Vec::new();
                    for (i, p) in packets.iter().enumerate() {
                        let (b, next) = frames(p, seq);
                        if server.write_all(&b).await.is_err() {
                            break;
                        }
                        seq = next;
                        if let Ok(Some((cseq, body))) = tokio::time::timeout(Duration::from_millis(30), read_one(&mut server)).await {
                            seq = cseq.wrapping_add(1);
                            sent_by_client.push((i, body));
                        }
                    }
                    if let Ok(Some((0, q))) = tokio::time::timeout(Duration::from_millis(30), read_one(&mut server)).await {
                        sent_by_client.push((usize::MAX, q));
                        let _ = server.write_all(&reply(&result(&[("CONNECTION_ID()", 8, 63)], &[vec![Some(b"11")]], 2))).await;
                    }
                    sent_by_client
                });
                let mut io = Io::new(Stream::Unix(client), Duration::from_secs(2));
                let r = tokio::time::timeout(Duration::from_secs(3), async {
                    let hs = read_handshake(&mut io).await?;
                    Conn::login(io, Channel::CheckedSocket, hs, spec, 1 << 24).await
                })
                .await
                .expect("the login hung");
                if let Ok(c) = r {
                    c.destroy();
                }
                let sent = srv.await.unwrap();
                let with_password: Vec<usize> = sent.iter().filter(|(_, b)| holds_password(b)).map(|(i, _)| *i).collect();
                if let Some(&i) = with_password.first() {
                    assert_eq!(choices[script[i]], vec![0x01, 0x04], "round {round}: {script:?}");
                    assert!(i <= 1 && script[..i].iter().all(|k| *k == 2), "round {round}: {script:?}");
                }
                assert!(with_password.len() <= 1, "round {round}: the password left twice");
            }
        }
    }

    // ---- against a real server (run by hand: see `live::Live`) ----

    mod live {
        use super::super::*;
        use super::{Rng, err as _err};
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::time::Instant;
        use tokio::net::{UnixListener, UnixStream};

        /// The scratch server, from the environment:
        ///   CHOPMARK_MYSQL_LIVE_SOCKET         its Unix socket (a relative path is fine)
        ///   CHOPMARK_MYSQL_LIVE_PORT           its TCP port on 127.0.0.1
        ///   CHOPMARK_MYSQL_LIVE_CA             its ca.pem
        ///   CHOPMARK_MYSQL_LIVE_PASSWORD_FILE  the password of b2user
        ///   CHOPMARK_MYSQL_LIVE_LOG            its general log, when on
        ///   CHOPMARK_MYSQL_LIVE_RELAY_DIR      a short directory for relay sockets
        /// Accounts: root@localhost without a password; b2user@localhost and @127.0.0.1
        /// (caching_sha2_password, ALL on b2test); b2nopriv@localhost (no privileges, same
        /// password); b2nopw@localhost (no password); b2sha256@localhost (sha256_password).
        pub(super) struct Live {
            socket: String,
            port: u16,
            ca: String,
            password: String,
            log: Option<String>,
            relay_dir: String,
        }

        pub(super) fn live() -> Live {
            let var = |name: &str| std::env::var(name).unwrap_or_else(|_| panic!("{name} is not set; these tests need the scratch MySQL server (see `Live`)"));
            Live {
                socket: var("CHOPMARK_MYSQL_LIVE_SOCKET"),
                port: var("CHOPMARK_MYSQL_LIVE_PORT").parse().unwrap(),
                ca: var("CHOPMARK_MYSQL_LIVE_CA"),
                password: std::fs::read_to_string(var("CHOPMARK_MYSQL_LIVE_PASSWORD_FILE")).unwrap().trim().to_string(),
                log: std::env::var("CHOPMARK_MYSQL_LIVE_LOG").ok(),
                relay_dir: var("CHOPMARK_MYSQL_LIVE_RELAY_DIR"),
            }
        }

        fn my_uid() -> u32 {
            use std::os::unix::fs::MetadataExt;
            std::fs::metadata(".").unwrap().uid()
        }

        impl Live {
            /// A socket address (the socket's path may be relative, which an address cannot say).
            fn socket_url(&self, user: &str, password: Option<&str>, database: Option<&str>, path: &str, uid: u32) -> MySqlUrl {
                let credentials = match password {
                    Some(p) => format!("{user}:{}", super::super::super::url::percent_encode(p)),
                    None => user.to_string(),
                };
                let mut url = MySqlUrl::parse(&format!("mysql://{credentials}@/{}?socket=/placeholder", database.unwrap_or(""))).unwrap();
                url.place = Place::Socket { path: path.to_string(), peer_uid: Some(uid) };
                url
            }

            fn spec(&self, url: MySqlUrl) -> Arc<ConnectSpec> {
                Arc::new(ConnectSpec::new(url).unwrap())
            }

            fn user(&self) -> Arc<ConnectSpec> {
                self.spec(self.socket_url("b2user", Some(&self.password), Some("b2test"), &self.socket, my_uid()))
            }

            fn tls_user(&self, mode: &str, ca: &str) -> Arc<ConnectSpec> {
                let ca = super::super::super::url::percent_encode(ca);
                let url = MySqlUrl::parse(&format!(
                    "mysql://b2user:{}@127.0.0.1:{}/b2test?ssl-mode={mode}&ssl-ca={ca}",
                    super::super::super::url::percent_encode(&self.password),
                    self.port
                ))
                .unwrap();
                self.spec(url)
            }

            async fn root(&self) -> Conn {
                Conn::connect(self.spec(self.socket_url("root", None, None, &self.socket, my_uid()))).await.unwrap()
            }

            async fn conn(&self) -> Conn {
                let mut c = Conn::connect(self.user()).await.unwrap();
                c.execute("SET NAMES utf8mb4 COLLATE utf8mb4_0900_bin").await.unwrap();
                c
            }
        }

        fn one(rs: &ResultSet) -> Vec<Cell> {
            assert_eq!(rs.rows.len(), 1, "{rs:?}");
            rs.rows[0].clone()
        }

        fn text(cell: &Cell) -> String {
            String::from_utf8(cell.clone().expect("not null")).unwrap()
        }

        #[tokio::test]
        #[ignore = "needs the scratch MySQL server (see Live)"]
        async fn live_socket_login_paths_and_refusals() {
            let l = live();
            let mut root = l.root().await;
            assert_eq!(root.login_path(), LoginPath::NoPassword);
            root.execute("FLUSH PRIVILEGES").await.unwrap();
            // The cache is empty: full authentication, the password over the checked socket.
            let c = Conn::connect(l.user()).await.unwrap();
            assert_eq!(c.login_path(), LoginPath::FullAuth);
            assert_eq!(c.capabilities() & (super::super::super::auth::caps::LOCAL_FILES | super::super::super::auth::caps::MULTI_STATEMENTS), 0);
            c.close().await;
            // Then the fast path: a scramble only.
            let mut c = Conn::connect(l.user()).await.unwrap();
            assert_eq!(c.login_path(), LoginPath::FastAuth);
            let id = text(&one(&c.select("SELECT CONNECTION_ID()").await.unwrap())[0]);
            assert_eq!(id, c.connection_id().to_string());
            c.close().await;
            // A peer of another user id: refused before anything is read or sent.
            let wrong = l.spec(l.socket_url("b2user", Some(&l.password), Some("b2test"), &l.socket, my_uid() + 1));
            let e = Conn::connect(wrong).await.err().unwrap();
            assert!(matches!(&e, WireError::Refused(m) if m.contains("user id")), "{e}");
            // A wrong password: the server's refusal, which never holds the password.
            let bad = l.spec(l.socket_url("b2user", Some("not-the-password"), Some("b2test"), &l.socket, my_uid()));
            let e = Conn::connect(bad).await.err().unwrap();
            assert_eq!(e.code(), Some(1045), "{e}");
            assert!(!e.to_string().contains("not-the-password") && !e.to_string().contains(&l.password));
            // An account without a password.
            let nopw = Conn::connect(l.spec(l.socket_url("b2nopw", None, None, &l.socket, my_uid()))).await.unwrap();
            assert_eq!(nopw.login_path(), LoginPath::NoPassword);
            nopw.close().await;
            // An account on another plugin: the server asks to switch, and Chopmark refuses.
            let e = Conn::connect(l.spec(l.socket_url("b2sha256", Some(&l.password), None, &l.socket, my_uid()))).await.err().unwrap();
            eprintln!("FACT sha256_password account: {e}");
            assert!(matches!(&e, WireError::Refused(m) if m.contains("sha256_password")), "{e}");
            root.close().await;
        }

        /// A throwaway certificate authority, made with openssl.
        fn other_authority(dir: &std::path::Path) -> String {
            let cert = dir.join("other-ca.pem");
            let status = std::process::Command::new("openssl")
                .args(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "2", "-subj", "/CN=Not the MySQL CA"])
                .args(["-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign", "-keyout"])
                .arg(dir.join("other-ca.key"))
                .arg("-out")
                .arg(&cert)
                .stderr(std::process::Stdio::null())
                .status()
                .unwrap();
            assert!(status.success());
            cert.to_string_lossy().into_owned()
        }

        #[tokio::test]
        #[ignore = "needs the scratch MySQL server (see Live)"]
        async fn live_tls_pinned_to_the_servers_ca_and_refusals() {
            let l = live();
            let mut root = l.root().await;
            root.execute("FLUSH PRIVILEGES").await.unwrap();
            let mut c = Conn::connect(l.tls_user("VERIFY_CA", &l.ca)).await.unwrap();
            assert_eq!(c.login_path(), LoginPath::FullAuth, "full authentication over verified TLS");
            let version = one(&c.select("SHOW SESSION STATUS LIKE 'Ssl_version'").await.unwrap());
            eprintln!("FACT TLS version with MySQL 26.10: {}", text(&version[1]));
            assert!(text(&version[1]).starts_with("TLSv1."));
            c.close().await;
            let c = Conn::connect(l.tls_user("VERIFY_CA", &l.ca)).await.unwrap();
            assert_eq!(c.login_path(), LoginPath::FastAuth);
            c.close().await;
            // MySQL's own certificate names no host: VERIFY_IDENTITY refuses it.
            let e = Conn::connect(l.tls_user("VERIFY_IDENTITY", &l.ca)).await.err().unwrap();
            assert!(matches!(&e, WireError::Refused(m) if m.contains("does not name")), "{e}");
            // Another CA: refused, nothing logged in.
            let dir = std::env::temp_dir().join(format!("cm-b2-ca-{}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            let other = other_authority(&dir);
            let e = Conn::connect(l.tls_user("VERIFY_CA", &other)).await.err().unwrap();
            assert!(matches!(&e, WireError::Refused(m) if m.contains("not issued by")), "{e}");
            std::fs::remove_dir_all(&dir).unwrap();
            // The server with TLS off: refused, nothing sent.
            root.execute("SET GLOBAL ssl_cert = 'nonexistent-for-a-test.pem'").await.unwrap();
            root.execute("ALTER INSTANCE RELOAD TLS NO ROLLBACK ON ERROR").await.unwrap();
            let off = Conn::connect(l.tls_user("VERIFY_CA", &l.ca)).await.err();
            root.execute("SET GLOBAL ssl_cert = 'server-cert.pem'").await.unwrap();
            root.execute("ALTER INSTANCE RELOAD TLS").await.unwrap();
            let e = off.expect("connected to a server without TLS");
            assert!(matches!(&e, WireError::Refused(m) if m.contains("does not offer TLS")), "{e}");
            Conn::connect(l.tls_user("VERIFY_CA", &l.ca)).await.unwrap().close().await;
            root.close().await;
        }

        #[tokio::test]
        #[ignore = "needs the scratch MySQL server (see Live)"]
        async fn live_exact_values_round_trip() {
            let l = live();
            let mut c = l.conn().await;
            let row = one(&c
                .select("SELECT CAST(18446744073709551615 AS UNSIGNED), CAST(-9223372036854775808 AS SIGNED), 9223372036854775807, CAST('-12345678901234567890123456789012345.123456789012345678901234567890' AS DECIMAL(65,30)), DATE '2024-02-29', CAST('-838:59:59.000000' AS TIME(6)), CAST('9999-12-31 23:59:59.999999' AS DATETIME(6)), '', NULL, 'NULL', _utf8mb4 X'F09F9880'")
                .await
                .unwrap());
            let texts: Vec<Option<String>> = row.iter().map(|c| c.clone().map(|v| String::from_utf8(v).unwrap())).collect();
            assert_eq!(
                texts,
                [
                    Some("18446744073709551615"),
                    Some("-9223372036854775808"),
                    Some("9223372036854775807"),
                    Some("-12345678901234567890123456789012345.123456789012345678901234567890"),
                    Some("2024-02-29"),
                    Some("-838:59:59.000000"),
                    Some("9999-12-31 23:59:59.999999"),
                    Some(""),
                    None,
                    Some("NULL"),
                    Some("😀"),
                ]
                .map(|s| s.map(String::from))
            );
            // Every byte value, as binary.
            let all: Vec<u8> = (0..=255u8).collect();
            let hex: String = all.iter().map(|b| format!("{b:02X}")).collect();
            let rs = c.select(&format!("SELECT X'{hex}'")).await.unwrap();
            assert!(rs.columns[0].is_binary());
            assert_eq!(one(&rs)[0].as_deref(), Some(&all[..]));
            // A TIMESTAMP through a table, at UTC; a zero date stored under a lax mode and
            // read back under a strict one.
            c.execute("DROP TABLE IF EXISTS live_values").await.unwrap();
            c.execute("CREATE TABLE live_values (id INT PRIMARY KEY, ts TIMESTAMP(6) NULL, d DATE NULL, f FLOAT, g DOUBLE) ENGINE=InnoDB").await.unwrap();
            c.execute("SET time_zone = '+00:00', sql_mode = ''").await.unwrap();
            c.execute("INSERT INTO live_values VALUES (1, '2038-01-19 03:14:07.999999', '0000-00-00', 0.1, 0.1), (2, NULL, '2024-01-01', 3.4028234e38, 1.7976931348623157e308)").await.unwrap();
            c.execute(
                "SET sql_mode = 'STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION,NO_AUTO_VALUE_ON_ZERO'",
            )
            .await
            .unwrap();
            let rs = c.select("SELECT ts, d, f, g, CAST(1/3 AS DOUBLE), CAST(1e-7 AS FLOAT) FROM live_values ORDER BY id").await.unwrap();
            assert_eq!(text(&rs.rows[0][0]), "2038-01-19 03:14:07.999999");
            assert_eq!(text(&rs.rows[0][1]), "0000-00-00", "an existing zero date is readable under the strict mode");
            eprintln!(
                "FACT FLOAT/DOUBLE text: f=0.1 -> {:?}, g=0.1 -> {:?}, f=3.4028234e38 -> {:?}, g=1.7976931348623157e308 -> {:?}, 1/3 as DOUBLE -> {:?}, 1e-7 as FLOAT -> {:?}",
                text(&rs.rows[0][2]),
                text(&rs.rows[0][3]),
                text(&rs.rows[1][2]),
                text(&rs.rows[1][3]),
                text(&rs.rows[0][4]),
                text(&rs.rows[0][5])
            );
            let e = c.execute("INSERT INTO live_values (id, d) VALUES (3, '0000-00-00')").await.err().unwrap();
            assert_eq!(e.code(), Some(1292), "a new zero date is refused under the strict mode: {e}");
            c.execute("DROP TABLE live_values").await.unwrap();
            // Values of 16 MiB and more, both ways. The first payload is exactly 0xFFFFFF
            // bytes (4 bytes of length, then the value), so an empty packet follows it.
            let rs = c.select(&format!("SELECT REPEAT('b', {})", MAX_PHYSICAL - 4)).await.unwrap();
            assert_eq!(one(&rs)[0].as_ref().unwrap().len(), MAX_PHYSICAL - 4);
            let big: Vec<u8> = (0..17 * 1024 * 1024 + 3).map(|i: usize| (i * 7 % 256) as u8).collect();
            c.execute("DROP TABLE IF EXISTS live_big").await.unwrap();
            c.execute("CREATE TABLE live_big (id INT PRIMARY KEY, v LONGBLOB) ENGINE=InnoDB").await.unwrap();
            let hex: String = big.iter().map(|b| format!("{b:02x}")).collect();
            let ok = c.execute(&format!("INSERT INTO live_big VALUES (1, X'{hex}')")).await.unwrap();
            assert_eq!(ok.affected_rows, 1);
            let rs = c.select("SELECT v, LENGTH(v), SHA2(v, 256) FROM live_big").await.unwrap();
            let row = one(&rs);
            assert_eq!(row[0].as_deref(), Some(&big[..]));
            assert_eq!(text(&row[1]), big.len().to_string());
            let digest: String = <sha2::Sha256 as sha2::Digest>::digest(&big).iter().map(|b| format!("{b:02x}")).collect();
            assert_eq!(text(&row[2]), digest);
            c.execute("DROP TABLE live_big").await.unwrap();
            c.close().await;
        }

        #[tokio::test]
        #[ignore = "needs the scratch MySQL server (see Live)"]
        async fn live_budgets_stop_and_cut() {
            let l = live();
            let many = "WITH RECURSIVE n AS (SELECT 1 AS i UNION ALL SELECT i + 1 FROM n WHERE i < 900) SELECT i, REPEAT('x', 100) FROM n";
            let mut c = l.conn().await;
            c.set_budgets(Budgets { max_rows: 10, ..Budgets::default() });
            let e = c.select(many).await.err().unwrap();
            assert!(matches!(&e, WireError::TooLarge(m) if m.contains("more than 10 rows")), "{e}");
            assert!(!c.is_open());
            let mut c = l.conn().await;
            c.set_budgets(Budgets { max_result_bytes: 2000, over: OverBudget::Cut, ..Budgets::default() });
            let rs = c.select(many).await.unwrap();
            assert!(rs.cut && !rs.rows.is_empty() && rs.rows.len() < 20, "{} rows", rs.rows.len());
            c.ping().await.unwrap();
            c.set_budgets(Budgets { max_columns: 2, ..Budgets::default() });
            let e = c.select("SELECT 1, 2, 3").await.err().unwrap();
            assert!(matches!(&e, WireError::TooLarge(m) if m.contains("3 columns")), "{e}");
            let mut c = l.conn().await;
            c.set_budgets(Budgets { max_packet: 1024, ..Budgets::default() });
            let e = c.select("SELECT REPEAT('x', 5000)").await.err().unwrap();
            assert!(matches!(&e, WireError::TooLarge(_)), "{e}");
            assert!(!c.is_open());
        }

        /// A statement that runs for minutes, and stops with error 1317 when killed.
        const SLOW: &str = "WITH RECURSIVE n AS (SELECT 1 AS i UNION ALL SELECT i + 1 FROM n WHERE i < 4000000000) SELECT COUNT(*) FROM n";

        #[tokio::test]
        #[ignore = "needs the scratch MySQL server (see Live)"]
        async fn live_kill_query_and_the_cancel_guard() {
            let l = live();
            // What KILL QUERY gives a statement that is running, by kind of statement.
            for (what, sql) in
                [("BENCHMARK", "SELECT BENCHMARK(100000000000, SHA2('x', 256))"), ("SLEEP", "SELECT SLEEP(30)"), ("a long recursive query", SLOW)]
            {
                let mut a = l.conn().await;
                a.execute("SET SESSION cte_max_recursion_depth = 4294967295").await.unwrap();
                let key = a.cancel_key();
                let task = tokio::spawn(async move {
                    let started = Instant::now();
                    let r = a.select(sql).await;
                    (r, started.elapsed(), a)
                });
                tokio::time::sleep(Duration::from_millis(700)).await;
                let mut killer = l.conn().await;
                killer.execute(&format!("KILL QUERY {}", key.connection_id())).await.unwrap();
                killer.close().await;
                let (r, took, mut a) = task.await.unwrap();
                eprintln!(
                    "FACT KILL QUERY of {what}: the statement returned {:?} after {took:?}",
                    r.as_ref().map(|rs| rs.rows.clone()).map_err(|e| e.to_string())
                );
                assert!(took < Duration::from_secs(10), "{what} was not stopped");
                if what == "a long recursive query" {
                    // The error comes after the result's column definitions, in place of a
                    // row: the client ends the connection, as for any error mid-result.
                    assert_eq!(r.err().and_then(|e| e.code()), Some(1317));
                    assert!(!a.is_open());
                } else {
                    // A function that returns normally when killed: the connection stays
                    // usable, and the value is not the statement's real answer.
                    a.ping().await.unwrap();
                }
            }
            let mut a = l.conn().await;
            a.execute("SET SESSION cte_max_recursion_depth = 4294967295").await.unwrap();
            let slow = SLOW;
            // The guard: dropped while its statement runs, it kills it, and only then gives
            // the permit back.
            let semaphore = Arc::new(tokio::sync::Semaphore::new(1));
            let permit = semaphore.clone().acquire_owned().await.unwrap();
            // The run is read when the connection is opened (ruling R4-5); without it the guard
            // could not show that the thread is its own, and would send no KILL.
            a.read_server_run().await.unwrap();
            let control = Control::new(a.cancel_key().spec());
            let guard = CancelGuard::new(Some(a.cancel_key()), Some(permit), control.clone());
            let task = tokio::spawn(async move { a.select(slow).await.err().and_then(|e| e.code()) });
            tokio::time::sleep(Duration::from_millis(500)).await;
            drop(guard);
            let _again = tokio::time::timeout(Duration::from_secs(10), semaphore.acquire()).await.expect("the permit came back");
            assert_eq!(tokio::time::timeout(Duration::from_secs(5), task).await.unwrap().unwrap(), Some(1317));
            // KILL CONNECTION: the connection ends.
            let mut b = l.conn().await;
            // A connection whose run was not read is never killed: Chopmark cannot show it is its own.
            assert!(matches!(control.end(&b.cancel_key()).await, Killed::NotSent(_)));
            b.ping().await.unwrap();
            b.read_server_run().await.unwrap();
            let key = b.cancel_key();
            assert_eq!(control.end(&key).await, Killed::Done);
            let e = b.ping().await.err().unwrap();
            eprintln!("FACT what a killed connection gives its next command: {e}");
            assert!(e.conversation_lost() && !b.is_open());
        }

        /// A relay between the client and the server's socket that reads the client's
        /// packets. With `drop_commit_reply`, it forwards COMMIT and throws its reply
        /// away; otherwise it throws COMMIT itself away. Either way it then closes the
        /// client's side.
        async fn relay(listener: UnixListener, server_path: String, drop_commit_reply: bool) {
            let (client, _) = listener.accept().await.unwrap();
            let server = UnixStream::connect(&server_path).await.unwrap();
            let (mut client_read, mut client_write) = client.into_split();
            let (mut server_read, mut server_write) = server.into_split();
            let commit_seen = Arc::new(AtomicBool::new(false));
            let seen = commit_seen.clone();
            let upward = tokio::spawn(async move {
                loop {
                    let mut head = [0u8; 4];
                    if client_read.read_exact(&mut head).await.is_err() {
                        return;
                    }
                    let len = u32::from_le_bytes([head[0], head[1], head[2], 0]) as usize;
                    let mut body = vec![0u8; len];
                    if client_read.read_exact(&mut body).await.is_err() {
                        return;
                    }
                    if body == b"\x03COMMIT" {
                        seen.store(true, Ordering::SeqCst);
                        if !drop_commit_reply {
                            return;
                        }
                    }
                    if server_write.write_all(&head).await.is_err() || server_write.write_all(&body).await.is_err() {
                        return;
                    }
                }
            });
            let mut buf = vec![0u8; 64 * 1024];
            loop {
                let n = match server_read.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => n,
                };
                if commit_seen.load(Ordering::SeqCst) {
                    break;
                }
                if client_write.write_all(&buf[..n]).await.is_err() {
                    break;
                }
            }
            drop(client_write);
            upward.abort();
            // The server's side is closed when this returns.
            tokio::time::sleep(Duration::from_millis(200)).await;
        }

        #[tokio::test]
        #[ignore = "needs the scratch MySQL server (see Live)"]
        async fn live_a_lost_reply_to_commit_is_unknown() {
            let l = live();
            let mut root = l.root().await;
            root.execute("CREATE TABLE IF NOT EXISTS b2test.live_marker (id VARCHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY) ENGINE=InnoDB")
                .await
                .unwrap();
            root.execute("DELETE FROM b2test.live_marker").await.unwrap();
            for (case, drop_commit_reply) in [("reply-lost", true), ("commit-lost", false)] {
                let path = format!("{}/r{}-{case}.sock", l.relay_dir, std::process::id());
                let _ = std::fs::remove_file(&path);
                let listener = UnixListener::bind(&path).unwrap();
                let relayed = tokio::spawn(relay(listener, l.socket.clone(), drop_commit_reply));
                let spec = l.spec(l.socket_url("b2user", Some(&l.password), Some("b2test"), &path, my_uid()));
                let mut c = Conn::connect(spec).await.unwrap();
                c.start_transaction(Access::ReadWrite).await.unwrap();
                c.execute(&format!("INSERT INTO live_marker VALUES ('{case}')")).await.unwrap();
                let outcome = c.commit().await;
                eprintln!("FACT {case}: commit() gave {outcome:?}");
                assert!(matches!(outcome, TxOutcome::Unknown { .. }), "{case}: {outcome:?}");
                relayed.await.unwrap();
                let _ = std::fs::remove_file(&path);
                // What really happened, seen by another session (after the server noticed).
                tokio::time::sleep(Duration::from_millis(300)).await;
                let rs = root.select(&format!("SELECT COUNT(*) FROM b2test.live_marker WHERE id = '{case}'")).await.unwrap();
                let committed = text(&one(&rs)[0]) == "1";
                eprintln!("FACT {case}: the row is {}", if committed { "committed" } else { "not there" });
                assert_eq!(committed, drop_commit_reply, "{case}");
            }
            root.execute("DROP TABLE b2test.live_marker").await.unwrap();
            root.close().await;
        }

        #[tokio::test]
        #[ignore = "needs the scratch MySQL server (see Live)"]
        async fn live_no_log_or_error_holds_the_password() {
            let l = live();
            let mut root = l.root().await;
            root.execute("FLUSH PRIVILEGES").await.unwrap();
            // A full login over the socket and over TLS (the password itself crosses), a fast
            // one, and a wrong one.
            Conn::connect(l.user()).await.unwrap().close().await;
            Conn::connect(l.tls_user("VERIFY_CA", &l.ca)).await.unwrap().close().await;
            let e = Conn::connect(l.spec(l.socket_url("b2user", Some(&format!("{}x", l.password)), Some("b2test"), &l.socket, my_uid()))).await.err().unwrap();
            assert!(!e.to_string().contains(&l.password));
            assert!(!format!("{:?}", l.user()).contains(&l.password));
            if let Some(log) = &l.log {
                let text = std::fs::read(log).unwrap();
                assert!(!text.windows(l.password.len()).any(|w| w == l.password.as_bytes()), "the general log holds the password");
                eprintln!("FACT the general log ({} bytes) holds no copy of the password", text.len());
            }
            root.close().await;
        }

        #[tokio::test]
        #[ignore = "needs the scratch MySQL server (see Live)"]
        async fn live_facts_the_plan_could_not_confirm() {
            let l = live();
            let mut root = l.root().await;
            root.execute("SET NAMES utf8mb4").await.unwrap();
            for sql in [
                "DROP TABLE IF EXISTS b2test.f_child, b2test.f_secret_child, b2test.f_parent, b2test.f_marker, b2test.f_auto",
                "CREATE TABLE b2test.f_marker (id VARCHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY) ENGINE=InnoDB",
                "CREATE TABLE b2test.f_parent (id INT PRIMARY KEY, code VARCHAR(10) UNIQUE) ENGINE=InnoDB",
                "CREATE TABLE b2test.f_child (id INT PRIMARY KEY, parent INT, FOREIGN KEY (parent) REFERENCES b2test.f_parent (id)) ENGINE=InnoDB",
                "CREATE TABLE b2test.f_secret_child (id INT PRIMARY KEY, code VARCHAR(10), CONSTRAINT secret_fk FOREIGN KEY (code) REFERENCES b2test.f_parent (code) ON UPDATE CASCADE) ENGINE=InnoDB",
                "CREATE TABLE b2test.f_auto (id INT PRIMARY KEY, v VARCHAR(10), updated_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)) ENGINE=InnoDB",
                "INSERT INTO b2test.f_parent VALUES (1, 'a')",
                "INSERT INTO b2test.f_auto (id, v) VALUES (1, 'a')",
                "GRANT SELECT ON b2test.f_parent TO 'b2nopriv'@'localhost'",
            ] {
                root.execute(sql).await.unwrap();
            }
            let mut a = l.conn().await;
            let mut b = l.conn().await;
            for c in [&mut a, &mut b] {
                c.execute("SET SESSION innodb_lock_wait_timeout = 1, SESSION lock_wait_timeout = 1").await.unwrap();
                c.execute("SET TRANSACTION ISOLATION LEVEL READ COMMITTED").await.unwrap();
            }

            // MY-REC-03: does a locking read wait on another transaction's uncommitted insert
            // of the same key?
            a.start_transaction(Access::ReadWrite).await.unwrap();
            a.execute("INSERT INTO f_marker VALUES ('k1')").await.unwrap();
            b.start_transaction(Access::ReadWrite).await.unwrap();
            let started = Instant::now();
            let waited = b.select("SELECT id FROM f_marker WHERE id = 'k1' FOR SHARE").await;
            eprintln!(
                "FACT MY-REC-03 FOR SHARE on a key another transaction inserted and has not committed: {:?} after {:?}",
                waited.as_ref().map(|r| r.rows.len()).map_err(|e| e.to_string()),
                started.elapsed()
            );
            assert_eq!(waited.err().and_then(|e| e.code()), Some(1205), "the locking read must wait (lock wait timeout)");
            // A lock wait timeout rolls back the statement only: the client learns that
            // (DO 0) and the rollback is certain.
            assert!(matches!(b.rollback().await, TxOutcome::NotCommitted(_)));
            assert!(matches!(a.rollback().await, TxOutcome::NotCommitted(_)));
            b.start_transaction(Access::ReadWrite).await.unwrap();
            assert!(b.select("SELECT id FROM f_marker WHERE id = 'k1' FOR SHARE").await.unwrap().rows.is_empty(), "after the rollback: no row");
            assert!(matches!(b.rollback().await, TxOutcome::NotCommitted(_)));

            // MY-READ-05: locking reads inside START TRANSACTION READ ONLY.
            a.start_transaction(Access::ReadOnly).await.unwrap();
            let share = a.select("SELECT id FROM f_parent WHERE id = 1 FOR SHARE").await;
            let share_text = share.as_ref().map(|r| r.rows.len()).map_err(|e| e.to_string());
            let update = if a.is_open() {
                a.select("SELECT id FROM f_parent WHERE id = 1 FOR UPDATE").await.map(|r| r.rows.len()).map_err(|e| e.to_string())
            } else {
                Err("connection closed".into())
            };
            eprintln!("FACT MY-READ-05 in a READ ONLY transaction: FOR SHARE -> {share_text:?}; FOR UPDATE -> {update:?}");
            // Does that FOR SHARE hold a lock another transaction waits on?
            if share.is_ok() {
                b.start_transaction(Access::ReadWrite).await.unwrap();
                let blocked = b.execute("UPDATE f_parent SET code = 'a' WHERE id = 1").await;
                eprintln!(
                    "FACT MY-READ-05 an UPDATE of that row from another transaction: {:?}",
                    blocked.as_ref().map(|o| o.affected_rows).map_err(|e| e.to_string())
                );
                if b.is_open() {
                    assert!(matches!(b.rollback().await, TxOutcome::NotCommitted(_)));
                } else {
                    b = l.conn().await;
                    b.execute("SET SESSION innodb_lock_wait_timeout = 1, SESSION lock_wait_timeout = 1").await.unwrap();
                }
            }
            if a.is_open() {
                assert!(matches!(a.rollback().await, TxOutcome::NotCommitted(_)));
            } else {
                a = l.conn().await;
                a.execute("SET SESSION innodb_lock_wait_timeout = 1, SESSION lock_wait_timeout = 1").await.unwrap();
            }

            // MY-LOCK-01: does SELECT 1 FROM t WHERE FALSE take the table's metadata lock?
            a.start_transaction(Access::ReadWrite).await.unwrap();
            a.select("SELECT 1 FROM f_auto WHERE FALSE").await.unwrap();
            let alter = b.execute("ALTER TABLE f_auto ADD COLUMN z INT").await;
            eprintln!(
                "FACT MY-LOCK-01 ALTER TABLE while another transaction did SELECT 1 FROM t WHERE FALSE: {:?}",
                alter.as_ref().map(|_| "ran").map_err(|e| e.to_string())
            );
            assert_eq!(alter.err().and_then(|e| e.code()), Some(1205), "the ALTER must wait for the metadata lock");
            assert!(matches!(a.rollback().await, TxOutcome::NotCommitted(_)));

            // MY-S-07: no deferred foreign key checks in InnoDB.
            a.start_transaction(Access::ReadWrite).await.unwrap();
            let orphan = a.execute("INSERT INTO f_child VALUES (1, 99)").await;
            eprintln!(
                "FACT MY-S-07 an INSERT of a child with no parent, inside a transaction: {:?}",
                orphan.as_ref().map(|_| "accepted").map_err(|e| e.to_string())
            );
            assert_eq!(orphan.err().and_then(|e| e.code()), Some(1452));
            assert!(matches!(a.rollback().await, TxOutcome::NotCommitted(_)));

            // MY-AUTO-02: an explicit value for an ON UPDATE CURRENT_TIMESTAMP column, other
            // than the current time, is stored as given.
            a.execute("UPDATE f_auto SET v = 'b', updated_at = '2001-02-03 04:05:06.123456' WHERE id = 1").await.unwrap();
            let stored = text(&one(&a.select("SELECT updated_at FROM f_auto WHERE id = 1").await.unwrap())[0]);
            eprintln!("FACT MY-AUTO-02 explicit ON UPDATE value: stored {stored:?}");
            assert_eq!(stored, "2001-02-03 04:05:06.123456");

            // The time a server takes to release a vanished client's row lock.
            let mut gone = l.conn().await;
            gone.start_transaction(Access::ReadWrite).await.unwrap();
            gone.execute("UPDATE f_parent SET code = 'b' WHERE id = 1").await.unwrap();
            gone.destroy();
            b.execute("SET SESSION innodb_lock_wait_timeout = 10").await.unwrap();
            b.start_transaction(Access::ReadWrite).await.unwrap();
            let started = Instant::now();
            let row = one(&b.select("SELECT code FROM f_parent WHERE id = 1 FOR UPDATE").await.unwrap());
            eprintln!("FACT a vanished client's row lock was released after {:?}; the row reads {:?} (rolled back)", started.elapsed(), text(&row[0]));
            assert_eq!(text(&row[0]), "a");
            assert!(matches!(b.rollback().await, TxOutcome::NotCommitted(_)));

            // As an account with no privileges but SELECT on f_parent.
            let mut n = Conn::connect(l.spec(l.socket_url("b2nopriv", Some(&l.password), None, &l.socket, my_uid()))).await.unwrap();
            // MY-VIS-02: a foreign key declared on a table it holds no privilege on.
            let refs = n.select("SELECT CONSTRAINT_NAME, TABLE_NAME FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = 'b2test' AND REFERENCED_TABLE_NAME = 'f_parent'").await.unwrap();
            let keys = n.select("SELECT CONSTRAINT_NAME, TABLE_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = 'b2test' AND REFERENCED_TABLE_NAME = 'f_parent'").await.unwrap();
            eprintln!(
                "FACT MY-VIS-02 foreign keys onto f_parent seen by an account with SELECT on f_parent only: REFERENTIAL_CONSTRAINTS {} rows, KEY_COLUMN_USAGE {} rows",
                refs.rows.len(),
                keys.rows.len()
            );
            // Session variables of PLAN 6.7, set by an account with no privileges.
            for (name, value) in [
                ("sql_mode", "'STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION,NO_AUTO_VALUE_ON_ZERO'"),
                ("time_zone", "'+00:00'"),
                ("character_set_client", "utf8mb4"),
                ("character_set_connection", "utf8mb4"),
                ("character_set_results", "utf8mb4"),
                ("collation_connection", "utf8mb4_0900_bin"),
                ("foreign_key_checks", "0"),
                ("foreign_key_checks", "1"),
                ("unique_checks", "1"),
                ("sql_select_limit", "DEFAULT"),
                ("max_join_size", "DEFAULT"),
                ("sql_auto_is_null", "0"),
                ("timestamp", "DEFAULT"),
                ("explicit_defaults_for_timestamp", "ON"),
                ("sql_safe_updates", "0"),
                ("autocommit", "1"),
                ("innodb_lock_wait_timeout", "5"),
                ("lock_wait_timeout", "5"),
                ("div_precision_increment", "4"),
                ("lc_time_names", "'en_US'"),
                ("group_concat_max_len", "1024"),
                ("max_execution_time", "0"),
                ("session_track_system_variables", "''"),
                ("session_track_schema", "OFF"),
                ("session_track_state_change", "OFF"),
                ("session_track_gtids", "OFF"),
                ("session_track_transaction_info", "OFF"),
            ] {
                let r = n.execute(&format!("SET SESSION {name} = {value}")).await;
                eprintln!(
                    "FACT 6.7 a no-privilege account sets {name} = {value}: {}",
                    match &r {
                        Ok(_) => "accepted".to_string(),
                        Err(e) => e.to_string(),
                    }
                );
            }
            let globals = one(&n.select("SELECT @@global.datadir, @@hostname, @@global.innodb_flush_log_at_trx_commit, @@server_uuid").await.unwrap());
            eprintln!(
                "FACT a no-privilege account reads global variables: datadir {:?}, hostname {:?}, innodb_flush_log_at_trx_commit {:?}, server_uuid {:?}",
                text(&globals[0]),
                text(&globals[1]),
                text(&globals[2]),
                text(&globals[3])
            );
            n.close().await;

            // What the server does with LOAD DATA LOCAL when the client never offered it,
            // with multi-statement text, and with a procedure that returns a result.
            let local = a.query("LOAD DATA LOCAL INFILE '/etc/hosts' INTO TABLE f_marker").await;
            eprintln!("FACT LOAD DATA LOCAL without CLIENT_LOCAL_FILES: {:?}", local.as_ref().map(|_| ()).map_err(|e| e.to_string()));
            assert!(matches!(local, Err(WireError::Server(_))) && a.is_open());
            let multi = a.query("SELECT 1; SELECT 2").await;
            eprintln!("FACT multi-statement text without CLIENT_MULTI_STATEMENTS: {:?}", multi.as_ref().map(|_| ()).map_err(|e| e.to_string()));
            assert_eq!(multi.err().and_then(|e| e.code()), Some(1064));
            // CALL is no longer sent at all (audit M1-5); MySQL itself refuses a procedure
            // that returns rows without CLIENT_MULTI_RESULTS (1312, checked before the fix).
            assert!(matches!(a.query("CALL f_proc()").await, Err(WireError::Refused(_))));
            // After the server's errors above the state is unknown; start_transaction asks
            // (DO 0) before it sends anything.
            assert_eq!(a.in_transaction(), None);

            // The status flags the adapter relies on.
            let start = a.start_transaction(Access::ReadOnly).await.unwrap();
            eprintln!("FACT START TRANSACTION READ ONLY status {:#06x}", start.status.0);
            let pinged = a.ping().await.unwrap();
            eprintln!("FACT COM_PING inside a read-only transaction: status {:#06x}", pinged.status.0);
            assert!(matches!(a.rollback().await, TxOutcome::NotCommitted(_)));
            let start = a.start_transaction(Access::ReadWrite).await.unwrap();
            a.execute("INSERT INTO f_marker VALUES ('k2')").await.unwrap();
            let committed = a.commit().await;
            eprintln!("FACT START TRANSACTION READ WRITE status {:#06x}; COMMIT {committed:?}", start.status.0);
            assert!(matches!(committed, TxOutcome::Committed(ok) if ok.affected_rows == 0 && ok.last_insert_id == 0 && ok.info.is_empty()));
            let tz = b.execute("SET time_zone = '+00:00'").await.unwrap();
            eprintln!("FACT SET time_zone without CLIENT_SESSION_TRACK: status {:#06x}, info {:?}", tz.status.0, tz.info);
            let bin = one(&root.select("SELECT @@log_bin, @@binlog_format, @@global.innodb_flush_log_at_trx_commit, @@global.completion_type").await.unwrap());
            eprintln!(
                "FACT log_bin {:?}, binlog_format {:?}, innodb_flush_log_at_trx_commit {:?}, completion_type {:?}",
                text(&bin[0]),
                text(&bin[1]),
                text(&bin[2]),
                text(&bin[3])
            );
            let _ = (Rng(1), _err(1, "HY000", ""));
            for sql in [
                "REVOKE SELECT ON b2test.f_parent FROM 'b2nopriv'@'localhost'",
                "DROP TABLE b2test.f_child, b2test.f_secret_child, b2test.f_parent, b2test.f_marker, b2test.f_auto",
            ] {
                root.execute(sql).await.unwrap();
            }
            b.close().await;
            root.close().await;
        }

        /// Tables for the audit's live proofs: m1_t (three rows) and m1_marker.
        async fn prepare_m1(root: &mut Conn) {
            for sql in [
                "DROP TABLE IF EXISTS b2test.m1_t, b2test.m1_marker, b2test.m1_side",
                "CREATE TABLE b2test.m1_t (id INT PRIMARY KEY, v VARCHAR(10)) ENGINE=InnoDB",
                "INSERT INTO b2test.m1_t VALUES (1, 'v1'), (2, 'v2'), (3, 'v3')",
                "CREATE TABLE b2test.m1_marker (id VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY) ENGINE=InnoDB",
            ] {
                root.execute(sql).await.unwrap();
            }
        }

        async fn marker_count(root: &mut Conn, id: &str) -> String {
            text(&one(&root.select(&format!("SELECT COUNT(*) FROM b2test.m1_marker WHERE id = '{id}'")).await.unwrap())[0])
        }

        // M1-1 (the auditor's live_m1_1_deadlock_victim_commit_reports_committed): the
        // deadlock victim's commit() is Unknown with MySQL's 1213, and sends no COMMIT.
        #[tokio::test]
        #[ignore = "needs the scratch MySQL server (see Live)"]
        async fn live_m1_1_a_deadlock_victims_commit_is_unknown() {
            let l = live();
            let mut root = l.root().await;
            prepare_m1(&mut root).await;
            let mut a = l.conn().await;
            let mut b = l.conn().await;
            for c in [&mut a, &mut b] {
                c.execute("SET SESSION innodb_lock_wait_timeout = 10").await.unwrap();
            }
            a.start_transaction(Access::ReadWrite).await.unwrap();
            a.execute("INSERT INTO m1_marker VALUES ('A1'), ('A2'), ('A3'), ('A4')").await.unwrap();
            a.execute("UPDATE m1_t SET v = 'a' WHERE id = 1").await.unwrap();
            b.start_transaction(Access::ReadWrite).await.unwrap();
            b.execute("INSERT INTO m1_marker VALUES ('B')").await.unwrap();
            b.execute("UPDATE m1_t SET v = 'b' WHERE id = 2").await.unwrap();
            let waiter = tokio::spawn(async move {
                let r = a.execute("UPDATE m1_t SET v = 'a' WHERE id = 2").await;
                (a, r)
            });
            tokio::time::sleep(Duration::from_millis(300)).await;
            let rb = b.execute("UPDATE m1_t SET v = 'b' WHERE id = 1").await;
            let (a, ra) = waiter.await.unwrap();
            let (victim, other, name) = if rb.as_ref().err().and_then(|e| e.code()) == Some(1213) { (b, a, "B") } else { (a, b, "A") };
            assert!(ra.is_err() || rb.is_err(), "no deadlock happened");
            let outcome = victim.commit().await;
            eprintln!("FACT live M1-1 fixed: the deadlock victim ({name})'s commit() -> {outcome:?}");
            assert!(matches!(&outcome, TxOutcome::Unknown { server_error: Some(e), .. } if e.code == 1213), "{outcome:?}");
            let mut other = other;
            assert!(matches!(other.rollback().await, TxOutcome::NotCommitted(_)));
            let markers = text(&one(&root.select("SELECT COUNT(*) FROM b2test.m1_marker").await.unwrap())[0]);
            assert_eq!(markers, "0", "nothing was committed");
            other.close().await;
            root.close().await;
        }

        // M1-1 (the auditor's live_m1_1_autocommit_off_hides_the_rollback_from_the_next_ok):
        // no transaction starts with autocommit off, and autocommit turned off inside one
        // ends it.
        #[tokio::test]
        #[ignore = "needs the scratch MySQL server (see Live)"]
        async fn live_m1_1_autocommit_off_is_never_a_transaction() {
            let l = live();
            let mut root = l.root().await;
            prepare_m1(&mut root).await;
            let mut b = l.conn().await;
            b.execute("SET SESSION autocommit = 0").await.unwrap();
            let r = b.start_transaction(Access::ReadWrite).await;
            assert!(matches!(&r, Err(WireError::Refused(m)) if m.contains("autocommit is off")), "{r:?}");
            assert!(!b.is_open());
            let mut c = l.conn().await;
            c.start_transaction(Access::ReadWrite).await.unwrap();
            c.execute("INSERT INTO m1_marker VALUES ('ac-off')").await.unwrap();
            let r = c.execute("SET SESSION autocommit = 0").await;
            eprintln!("FACT live SET SESSION autocommit = 0 inside a transaction -> {r:?}");
            assert!(matches!(r, Err(WireError::TransactionEnded(_))), "{r:?}");
            assert!(matches!(c.commit().await, TxOutcome::Unknown { .. }));
            tokio::time::sleep(Duration::from_millis(200)).await;
            eprintln!("FACT live then the row is there: {}", marker_count(&mut root, "ac-off").await);
            root.close().await;
        }

        // M1-2 (the auditor's live_m1_2_dropped_future_reply_misattributed).
        #[tokio::test]
        #[ignore = "needs the scratch MySQL server (see Live)"]
        async fn live_m1_2_a_dropped_select_poisons_the_connection() {
            let l = live();
            let mut c = l.conn().await;
            assert!(tokio::time::timeout(Duration::from_millis(100), c.select("SELECT SLEEP(0.4), 'reply to A'")).await.is_err());
            assert!(!c.is_open());
            tokio::time::sleep(Duration::from_millis(600)).await;
            let b = c.select("SELECT 'reply to B'").await;
            eprintln!(
                "FACT live M1-2 fixed: SELECT 'reply to B' after a dropped SELECT -> {:?}",
                b.as_ref().map(|r| r.rows.clone()).map_err(|e| e.to_string())
            );
            assert!(matches!(&b, Err(WireError::Lost(m)) if m.contains("dropped")), "{b:?}");
            // A new connection works.
            let mut d = l.conn().await;
            assert_eq!(text(&one(&d.select("SELECT 'reply to C'").await.unwrap())[0]), "reply to C");
            d.close().await;
        }

        // M1-2 (the auditor's live_m1_2_dropped_commit_then_rollback_reports_rolled_back):
        // commit() consumes the connection, so no rollback() can follow a dropped one; what
        // the server then did is recorded.
        #[tokio::test]
        #[ignore = "needs the scratch MySQL server (see Live)"]
        async fn live_m1_2_a_dropped_commit_leaves_no_connection_to_roll_back() {
            let l = live();
            let mut root = l.root().await;
            prepare_m1(&mut root).await;
            let mut c = l.conn().await;
            c.start_transaction(Access::ReadWrite).await.unwrap();
            c.execute("INSERT INTO m1_marker VALUES ('dropped-commit')").await.unwrap();
            root.execute("FLUSH TABLES WITH READ LOCK").await.unwrap();
            let dropped = tokio::time::timeout(Duration::from_millis(200), c.commit()).await;
            assert!(dropped.is_err(), "COMMIT was not held back");
            root.execute("UNLOCK TABLES").await.unwrap();
            tokio::time::sleep(Duration::from_millis(300)).await;
            eprintln!(
                "FACT live a commit() dropped while MySQL held COMMIT (FLUSH TABLES WITH READ LOCK): the connection went with it; after UNLOCK TABLES the row count is {} (the caller has no outcome, which is Unknown: recovery decides)",
                marker_count(&mut root, "dropped-commit").await
            );
            root.close().await;
        }

        // M1-4 and M1-5 (the auditor's live_transaction_state_divergence).
        #[tokio::test]
        #[ignore = "needs the scratch MySQL server (see Live)"]
        async fn live_m1_4_and_m1_5_the_server_and_the_client_never_disagree() {
            let l = live();
            let mut root = l.root().await;
            prepare_m1(&mut root).await;
            // 1. Transaction control behind a comment is not sent.
            let mut c = l.conn().await;
            c.start_transaction(Access::ReadOnly).await.unwrap();
            assert!(matches!(c.query("/**/START TRANSACTION READ WRITE").await, Err(WireError::Refused(_))));
            assert!(matches!(c.query("/**/ COMMIT AND CHAIN").await, Err(WireError::Refused(_))));
            assert!(matches!(c.query("/*!COMMIT*/").await, Err(WireError::Refused(_))));
            assert!(matches!(c.rollback().await, TxOutcome::NotCommitted(_)));
            // 2. SET autocommit = 1 inside a transaction (already 1): no surprise, no commit.
            c.start_transaction(Access::ReadWrite).await.unwrap();
            c.execute("INSERT INTO m1_marker VALUES ('autocommit-set')").await.unwrap();
            let ok = c.execute("SET SESSION autocommit = 1").await.unwrap();
            assert_eq!(ok.status.0 & 3, 3);
            assert!(matches!(c.rollback().await, TxOutcome::NotCommitted(_)));
            assert_eq!(marker_count(&mut root, "autocommit-set").await, "0");
            c.close().await;
            // 3. An implicit commit: TransactionEnded, then commit() is Unknown, and the row
            //    is in fact committed (NotSent, as before the fix, would have been wrong).
            let mut c = l.conn().await;
            c.start_transaction(Access::ReadWrite).await.unwrap();
            c.execute("INSERT INTO m1_marker VALUES ('implicitly-committed')").await.unwrap();
            assert!(matches!(c.execute("CREATE TABLE IF NOT EXISTS b2test.m1_side (a INT)").await, Err(WireError::TransactionEnded(_))));
            assert!(matches!(c.commit().await, TxOutcome::Unknown { .. }));
            assert_eq!(marker_count(&mut root, "implicitly-committed").await, "1");
            // 4. completion_type = CHAIN (M1-12): commit() is Unknown though the row committed.
            let mut c = l.conn().await;
            c.execute("SET SESSION completion_type = 'CHAIN'").await.unwrap();
            c.start_transaction(Access::ReadWrite).await.unwrap();
            c.execute("INSERT INTO m1_marker VALUES ('chain')").await.unwrap();
            let out = c.commit().await;
            eprintln!("FACT live completion_type=CHAIN: commit() -> {out:?}; row committed: {}", marker_count(&mut root, "chain").await);
            assert!(matches!(out, TxOutcome::Unknown { .. }));
            root.close().await;
        }

        // M1-10 (the auditor's live_tls_resumption_and_what_crosses): no session is resumed.
        #[tokio::test]
        #[ignore = "needs the scratch MySQL server (see Live)"]
        async fn live_m1_10_no_tls_session_is_resumed() {
            let l = live();
            let spec = l.tls_user("VERIFY_CA", &l.ca);
            for i in 0..3 {
                let mut c = Conn::connect(spec.clone()).await.unwrap();
                let rs = c.select("SHOW SESSION STATUS WHERE Variable_name IN ('Ssl_version', 'Ssl_sessions_reused')").await.unwrap();
                let v: Vec<String> = rs.rows.iter().map(|r| format!("{}={}", text(&r[0]), text(&r[1]))).collect();
                eprintln!("FACT live TLS connection {i}: {}", v.join(", "));
                assert!(v.iter().any(|x| x == "Ssl_sessions_reused=0"), "{v:?}");
                c.close().await;
            }
        }

        // M1-13 (the auditor's live_error_codes_that_end_a_connection): a session MySQL ended
        // while the client's clean transaction was idle is certainly not committed.
        #[tokio::test]
        #[ignore = "needs the scratch MySQL server (see Live)"]
        async fn live_m1_13_sessions_the_server_ended() {
            let l = live();
            let mut root = l.root().await;
            prepare_m1(&mut root).await;
            let mut c = l.conn().await;
            c.execute("SET SESSION wait_timeout = 1").await.unwrap();
            c.start_transaction(Access::ReadWrite).await.unwrap();
            c.execute("INSERT INTO m1_marker VALUES ('wait-timeout')").await.unwrap();
            tokio::time::sleep(Duration::from_millis(2500)).await;
            let out = c.commit().await;
            eprintln!("FACT live wait_timeout passed inside a clean transaction, then commit() -> {out:?}");
            assert!(matches!(out, TxOutcome::NotCommitted(_)), "{out:?}");
            assert_eq!(marker_count(&mut root, "wait-timeout").await, "0");
            let mut c = l.conn().await;
            c.start_transaction(Access::ReadWrite).await.unwrap();
            c.execute("INSERT INTO m1_marker VALUES ('offline')").await.unwrap();
            root.execute("SET GLOBAL offline_mode = ON").await.unwrap();
            tokio::time::sleep(Duration::from_millis(300)).await;
            let out = c.commit().await;
            root.execute("SET GLOBAL offline_mode = OFF").await.unwrap();
            eprintln!("FACT live offline_mode switched on inside a clean transaction, then commit() -> {out:?}");
            assert!(!matches!(out, TxOutcome::Committed(_)));
            assert_eq!(marker_count(&mut root, "offline").await, "0");
            root.execute("DROP TABLE IF EXISTS b2test.m1_t, b2test.m1_marker, b2test.m1_side").await.unwrap();
            root.close().await;
        }
    }
}
