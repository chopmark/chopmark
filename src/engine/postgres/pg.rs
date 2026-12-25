// Chopmark's Postgres client: a small layer over the wire protocol.
//
// How values stay text (design section 14, "one text form"):
//   - every result is requested in text format: the simple query protocol is
//     always text, and in the extended protocol Bind asks for text results
//     (no result format codes, which means text for every column). The bytes
//     Postgres sends are its output function's text, the same text COPY
//     writes; this module turns them into a `String` after checking they are
//     UTF-8 (client_encoding is fixed to UTF8) and nothing else;
//   - every parameter is sent as text with an unspecified type (OID 0), so
//     Postgres resolves its type from the statement and converts it with the
//     type's own input function, exactly as it would an untyped literal;
//   - there is no code here that turns a value into a number, a date, a
//     boolean or anything but a string or null. A cell is `Option<String>`.
//
// Statements without parameters go through the simple query protocol (one
// statement per message, written by Chopmark). Statements with parameters,
// and the agent's own SQL in `read`, go through the extended protocol, which
// refuses more than one statement.
//
// What the server sends is checked before it is kept (design section 15.1,
// finding 9): a message's length is read from its header first; a message
// longer than Chopmark accepts is refused without being read, an error
// message is cut to its first 64 KiB, and rows past a budget are read past
// or, for previews, stop the conversation at once.
//
// The login is a strict sequence (finding 5): SCRAM must end with the
// server's own proof, verified, before anything else is sent, and a server
// that changes the login method midway is left without the password.

use crate::term::value;
use bytes::{Buf, BytesMut};
use fallible_iterator::FallibleIterator;
use postgres_protocol::authentication::{md5_hash, sasl};
use postgres_protocol::message::backend::{DataRowBody, ErrorResponseBody, Message, RowDescriptionBody};
use postgres_protocol::message::frontend;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

/// The longest message Chopmark reads whole, unless a row budget allows more.
pub const MAX_MESSAGE: usize = 8 * 1024 * 1024;
/// How much of an error or notice Chopmark keeps; the rest is read past.
pub const ERROR_KEEP: usize = 64 * 1024;

pub use crate::model::Cell;

/// One session setting Chopmark fixes: its name, the value as written after
/// `SET name =`, and the text `current_setting(name)` gives for it.
pub struct Setting {
    pub name: &'static str,
    pub sql: &'static str,
    pub value: &'static str,
}

const fn setting(name: &'static str, sql: &'static str, value: &'static str) -> Setting {
    Setting { name, sql, value }
}

/// Session settings fixed on every connection before anything else runs, and
/// again in every transaction. Each one changes the text output or the input
/// parsing of the supported types, or which object a name in Chopmark's SQL
/// reaches; the interface document lists them with the PostgreSQL reference.
/// search_path is the system schema, with the temporary schema named last so
/// that it can never come first; every object Chopmark names is
/// schema-qualified anyway.
pub const SESSION_SETTINGS: [Setting; 15] = [
    setting("search_path", "pg_catalog, pg_temp", "pg_catalog, pg_temp"),
    setting("TimeZone", "'UTC'", "UTC"),
    setting("DateStyle", "'ISO, YMD'", "ISO, YMD"),
    setting("IntervalStyle", "'iso_8601'", "iso_8601"),
    setting("timezone_abbreviations", "'Default'", "Default"),
    setting("bytea_output", "'hex'", "hex"),
    setting("extra_float_digits", "3", "3"),
    setting("lc_monetary", "'C'", "C"),
    setting("lc_numeric", "'C'", "C"),
    setting("lc_time", "'C'", "C"),
    setting("client_encoding", "'UTF8'", "UTF8"),
    setting("standard_conforming_strings", "on", "on"),
    setting("array_nulls", "on", "on"),
    setting("quote_all_identifiers", "off", "off"),
    // With constraint exclusion on, planning a query (a key's check among them) loads the
    // table's CHECK constraints and folds their constant parts, which can call a user's
    // function on a table Chopmark did not judge (design section 23.16, S2).
    setting("constraint_exclusion", "off", "off"),
];

/// Settings the server reports back (ParameterStatus); checked after they are set.
const REPORTED: [(&str, &str); 5] =
    [("TimeZone", "UTC"), ("DateStyle", "ISO, YMD"), ("IntervalStyle", "iso_8601"), ("client_encoding", "UTF8"), ("standard_conforming_strings", "on")];

/// At most this many different server parameters are kept (Postgres 16 reports about 14).
pub const MAX_PARAMETERS: usize = 64;
/// The longest parameter message Chopmark accepts (a name and a value).
pub const MAX_PARAMETER_MESSAGE: usize = 4096;

/// Whose login this is (design section 16.1, "Login"). The reader and the
/// writer accept only SCRAM-SHA-256; the owner's connection at init is
/// allowed the other password methods over a verified certificate, and no
/// challenge at all only without a password and on this machine.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Login {
    Role,
    Owner,
}

/// How the server asked Chopmark to log in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Method {
    /// AuthenticationOk at once: the server asked for nothing.
    Nothing,
    Cleartext,
    Md5,
    Scram,
}

/// Whether Chopmark may answer a server's first login request. Ok means go on
/// (and send the password, for a password method); Err is the sentence that
/// ends the connection, with nothing sent.
pub fn login_allowed(login: Login, method: Method, has_password: bool, local: bool, verified: bool, user: &str, host: &str) -> Result<(), String> {
    let user = value(user);
    let asked = |m: Method| if m == Method::Md5 { "an MD5 password" } else { "a cleartext password" };
    match (login, method) {
        (_, Method::Scram) => Ok(()),
        (Login::Role, Method::Nothing) => Err(format!(
            "The server let {user} in without asking for its password. Chopmark's roles log in only with SCRAM-SHA-256, where the server proves that it knows the password; a server that asks for no password cannot prove who it is. Chopmark closed the connection without sending anything more. Set the method for {user} to scram-sha-256 in pg_hba.conf."
        )),
        (Login::Role, m) => Err(format!(
            "The server asks for {} for {user}. Chopmark's roles log in only with SCRAM-SHA-256, where the server proves that it knows the password. Chopmark closed the connection without sending the password. Set the method for {user} to scram-sha-256 in pg_hba.conf.",
            asked(m)
        )),
        (Login::Owner, Method::Nothing) if has_password => Err(format!(
            "The server let {user} in without asking for a password, although the connection string gives one. A server that asks for nothing has not shown that it is the real one, so Chopmark closed the connection without sending anything more. If this server does trust the connection, remove the password from the connection string."
        )),
        (Login::Owner, Method::Nothing) if !local => Err(format!(
            "The server at {host} let {user} in without asking for any password. Chopmark accepts that only from a server on this machine; it closed the connection without sending anything more."
        )),
        (Login::Owner, Method::Nothing) => Ok(()),
        (Login::Owner, _) if !has_password => Err(format!("The server asks for a password for {user}, but the connection string has none.")),
        (Login::Owner, _) if verified => Ok(()),
        (Login::Owner, m) => Err(format!(
            "The server asks for {}. Sent that way, the password could be taken by anyone between Chopmark and the server, or by a server that is not the real one. Chopmark sends it so only over an encrypted connection whose certificate it verified (sslmode=verify-ca or verify-full); it closed the connection without sending the password. Connect with sslmode=verify-full, or set the server to scram-sha-256.",
            asked(m)
        )),
    }
}

// ---- connection strings ------------------------------------------------------

/// How a connection is encrypted (design section 15.2).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SslMode {
    Disable,
    Prefer,
    Require,
    VerifyCa,
    VerifyFull,
}

/// Postgres's mode, as the neutral TLS code takes it, with libpq's names for its sentences.
impl From<SslMode> for crate::tls::TlsMode {
    fn from(mode: SslMode) -> crate::tls::TlsMode {
        use crate::tls::TlsLevel;
        let level = match mode {
            SslMode::Disable => TlsLevel::Disable,
            SslMode::Prefer => TlsLevel::Prefer,
            SslMode::Require => TlsLevel::Require,
            SslMode::VerifyCa => TlsLevel::VerifyCa,
            SslMode::VerifyFull => TlsLevel::VerifyFull,
        };
        crate::tls::TlsMode { level, words: &crate::tls::POSTGRES_TLS }
    }
}

impl SslMode {
    pub fn as_str(self) -> &'static str {
        match self {
            SslMode::Disable => "disable",
            SslMode::Prefer => "prefer",
            SslMode::Require => "require",
            SslMode::VerifyCa => "verify-ca",
            SslMode::VerifyFull => "verify-full",
        }
    }
}

#[derive(Clone, Debug)]
pub struct ConnInfo {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub password: Option<String>,
    pub database: String,
    pub ssl_mode: SslMode,
    /// sslrootcert: a PEM file of trusted roots, or "system".
    pub root_cert: Option<String>,
    /// sslsni: send the host name in the TLS handshake (on unless sslsni=0).
    pub sni: bool,
    /// keepalives: TCP keepalives (on unless keepalives=0, as in libpq).
    pub keepalives: bool,
    /// connect_timeout in seconds, when given: 0 waits as long as it takes, 1 counts as 2 (as in libpq).
    pub connect_timeout: Option<u64>,
    /// Whose login this is; a parsed string is a role's until the caller says otherwise.
    pub login: Login,
    /// serve's own sessions as the reader or the writer (rulings C2 and C4 of round P3); None
    /// outside serve. Shared by the two roles' strings, and by every copy of them.
    pub serve: Option<std::sync::Arc<ServeSessions>>,
}

/// What serve's sessions share (rulings C2 and C4 of round P3): a login the server refuses is
/// written to serve's log, and once serve start has found the server's major version, a later
/// session whose login names another one, or none, is refused before anything is sent on it.
#[derive(Debug, Default)]
pub struct ServeSessions {
    /// The server's major version, as serve start found it: the login and server_version_num agreed.
    pub major: std::sync::OnceLock<u32>,
    /// The server's version as serve start read it (`server_version`), for the Database page's
    /// Server fact while serve refuses its sessions (ruling R25 of the owner's decisions).
    pub version: std::sync::OnceLock<String>,
    /// Ruling F1 of round P3: the last session refused because its login named another version
    /// than serve start found, until a session names the same again.
    refused: std::sync::Mutex<Option<VersionRefused>>,
}

/// A session of serve refused for the version its login named (ruling F1 of round P3).
#[derive(Clone, Debug, PartialEq)]
struct VersionRefused {
    /// Why the session was refused, as the caller is told.
    why: String,
    /// What serve's log and the review page say.
    note: String,
    /// The Database page's Server fact while it lasts (ruling U1 of the page states).
    server: String,
}

impl ServeSessions {
    /// A session was refused for its version: the note is written to serve's log once, and
    /// again only after a session that named the version serve start found, or with other words.
    fn refused_for_version(&self, why: &str, note: &str, server: &str) {
        let mut last = self.refused.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if last.as_ref().map(|r| r.note.as_str()) != Some(note) {
            crate::util::log_line(&format!("chopmark: {}", crate::util::for_the_log(note)));
        }
        *last = Some(VersionRefused { why: why.to_string(), note: note.to_string(), server: server.to_string() });
    }

    /// A session named the version serve start found.
    fn version_agreed(&self) {
        *self.refused.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = None;
    }

    /// What serve's log said when `error` is the refusal of a session for its version (ruling F1
    /// of round P3), or None for any other failure.
    pub fn version_note_for(&self, error: &PgError) -> Option<crate::engine::SessionsRefused> {
        let PgError::Refused(why) = error else { return None };
        let last = self.refused.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        last.as_ref().filter(|r| r.why == *why).map(|r| crate::engine::SessionsRefused { note: r.note.clone(), server: r.server.clone() })
    }
}

/// The version text a login gave, as Chopmark reads it (ruling F6 of round P3): its first word,
/// white space around it left out ("16.15" of " 16.15 (Homebrew)").
fn login_word(version: &str) -> &str {
    version.split_whitespace().next().unwrap_or("")
}

/// The major version a server_version text names (16 for "16.15 (Homebrew)", 9 for "9.6.3"), or
/// None when it does not start with a digit. The text is read as `login_word` reads it, so that
/// it is the text a sentence shows.
pub fn major_of(version: &str) -> Option<u32> {
    let digits: String = login_word(version).chars().take_while(char::is_ascii_digit).collect();
    digits.parse().ok().filter(|n| *n > 0)
}

/// A version text from the server, as a sentence shows it: its first word ("16.15", not
/// "16.15 (Homebrew)"), at most 32 characters, each that is not printable ASCII written as its
/// token, `<U+XXXX>` (ruling F6 of round P3). It starts with the digits `major_of` reads, so a
/// sentence that shows it cannot name another major version than the one Chopmark compared.
pub fn shown_version(version: &str) -> String {
    login_word(version).chars().take(32).map(|c| if c.is_ascii_graphic() { c.to_string() } else { format!("<U+{:04X}>", c as u32) }).collect()
}

/// `shown_version` in double quotes: its tokens stand already, so `term::quoted` would take them for text.
fn quoted_version(version: &str) -> String {
    format!("\"{}\"", shown_version(version).replace('"', "\"\""))
}

/// Ruling C2 of round P3: what the server said of its version at login, as a clause.
fn at_login(login: Option<&str>) -> String {
    match login.filter(|v| !login_word(v).is_empty()) {
        None => "The server named no version at login".to_string(),
        Some(v) if major_of(v).is_none() => format!("The server gave {} as its version at login, which names none", quoted_version(v)),
        Some(v) => format!("The server named Postgres {} at login", shown_version(v)),
    }
}

/// Ruling C2 of round P3, at init and at serve start: the version the server named at login and
/// its server_version_num (`num`, read with the identity; 0 when it could not be read) must name
/// the same major version. The sentence that says they do not, naming both, or None when they do.
/// An unreadable server_version_num is said by `VERSION_UNREAD`, not here.
pub fn version_disagreement(login: Option<&str>, num: u32) -> Option<String> {
    let major = num / 10000;
    if num == 0 || login.and_then(major_of) == Some(major) {
        return None;
    }
    Some(format!("{}, but its server_version_num is {num} (Postgres {major}).", at_login(login)))
}

/// Ruling F1 of round P3: what serve's log says, once, and the review page says in place of "not
/// reachable", when serve's sessions are refused because the server's login names another major
/// version than serve start found (`major`), or none. Ruling K1 of round P3: serve refuses each such
/// session, not every session.
pub fn version_changed_note(login: Option<&str>, major: u32) -> String {
    format!(
        "{}, but serve found Postgres {major} when it started, so serve refuses each session whose login does not name Postgres {major}. {VERSION_RESTART}",
        at_login(login)
    )
}

/// Ruling U1 of the page states: the Database page's Server fact while serve refuses the sessions,
/// both versions, the one the login names now first: "Postgres 14.12 at login now; Postgres 16
/// when serve started".
pub fn version_changed_server(login: Option<&str>, major: u32) -> String {
    format!("{}; Postgres {major} when serve started", at_login_now(login))
}

/// Ruling R25 of the owner's decisions: the same, naming the version serve start read in full,
/// as it read it ("Postgres 14.12 at login now; Postgres 16.15 when serve started"), when it is of
/// the major version serve start found; otherwise as `version_changed_server`.
pub fn version_changed_server_found(login: Option<&str>, major: u32, found: Option<&str>) -> String {
    match found.filter(|v| major_of(v) == Some(major)) {
        Some(v) => format!("{}; Postgres {} when serve started", at_login_now(login), shown_version(v)),
        None => version_changed_server(login, major),
    }
}

/// The first half of the Server fact: what the login names now.
fn at_login_now(login: Option<&str>) -> String {
    match login.filter(|v| !login_word(v).is_empty()) {
        None => "No version at login now".to_string(),
        Some(v) if major_of(v).is_none() => format!("{} at login now, which names no version", quoted_version(v)),
        Some(v) => format!("Postgres {} at login now", shown_version(v)),
    }
}

/// Ruling F1 of round P3: what to do once the server's version changed under a running serve, and
/// (ruling K1) what it means when serve then does not start.
pub const VERSION_RESTART: &str = "Stop serve and start it again: it reads the server's version again when it starts. If serve then does not start, something between Chopmark and the server, such as a pooler or proxy, may hide or change the server's version.";

/// What a check that differs between versions asks as when the server's version is not known
/// (ruling C2 of round P3): newer than any, so that no check is left out.
pub const NEWEST_MAJOR: u32 = u32::MAX;

/// Ruling C4 of round P3: the line serve writes to its log when the server refuses a login as one
/// of its roles (SQLSTATE class 28, or 53300 for too many connections), or None for any other
/// failure to connect.
pub fn refused_login_line(user: &str, error: &PgError) -> Option<String> {
    let code = error.code()?;
    if !(code.starts_with("28") || code == "53300") {
        return None;
    }
    Some(format!(
        "chopmark: the server refused a login as {}: {}",
        crate::util::for_the_log(&crate::sql::shown_name(user)),
        crate::util::for_the_log(&error.to_string())
    ))
}

/// Whether the server refused a login (rulings X2 and Y1 of the page states): a wrong password or
/// one past its VALID UNTIL, a role that may not log in, a pg_hba.conf line (class 28), no CONNECT
/// privilege on the database (42501), or a connection limit (53300). A session ended after it
/// logged in (57P01), no answer, or serve's own refusal for the server's version is not one.
pub fn login_refused(error: &PgError) -> bool {
    error.code().is_some_and(|code| code.starts_with("28") || code == "42501" || code == "53300")
}

/// Ruling C2 of round P3: the first line when server_version_num cannot be read.
pub const VERSION_UNREAD: &str = "Chopmark could not read the server's version.";

/// Ruling C2 of round P3: what follows a refusal about the server's version.
pub const VERSION_HINT: &str = "Chopmark does not guess which checks a server needs. Connect to the server directly, or have the pooler or proxy in between pass on the server's own version.";

/// Ruling C2 of round P3: why a later session of serve is refused when its login names another
/// major version than serve start found (`major`), or none; None when it names the same.
pub fn later_session_disagreement(login: Option<&str>, major: u32) -> Option<String> {
    if login.and_then(major_of) == Some(major) {
        return None;
    }
    Some(format!(
        "{}, but serve found Postgres {major} when it started. Chopmark does not guess which checks a server needs, so it refused this session",
        at_login(login)
    ))
}

impl ConnInfo {
    /// Where this connects and as whom, from the parsed fields that are not secret:
    /// "<database> on <host>:<port> as <user>" (design section 18, finding 6).
    pub fn describe(&self) -> String {
        let host = if self.host.contains(':') { format!("[{}]", self.host) } else { self.host.clone() };
        format!("{} on {host}:{} as {}", crate::term::name(&self.database), self.port, crate::term::name(&self.user))
    }
}

/// A Unix socket directory rather than a network host.
pub fn is_socket(host: &str) -> bool {
    host.starts_with('/')
}

/// The one address a host names without asking the system resolver: "localhost"
/// is 127.0.0.1 and nothing else, and a literal address is itself (design
/// section 22.1). None for another machine's name.
pub fn fixed_address(host: &str) -> Option<std::net::IpAddr> {
    if host.eq_ignore_ascii_case("localhost") {
        return Some(std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST));
    }
    host.parse().ok()
}

/// SCRAM's iteration count from the server's first message ("r=..,s=..,i=4096").
fn scram_iterations(server_first: &[u8]) -> Option<u32> {
    std::str::from_utf8(server_first).ok()?.split(',').find_map(|part| part.strip_prefix("i=")).and_then(|n| n.parse().ok())
}

/// The fewest SCRAM iterations Chopmark accepts: Postgres's own default, and
/// the least RFC 7677 allows (design section 22.1).
pub const LEAST_SCRAM_ITERATIONS: u32 = 4096;

/// Refuses a server's first SCRAM message whose iteration count is missing or
/// below the floor, before any proof is computed or sent.
fn scram_iterations_allowed(server_first: &[u8]) -> Result<(), String> {
    match scram_iterations(server_first) {
        Some(n) if n >= LEAST_SCRAM_ITERATIONS => Ok(()),
        Some(n) => Err(format!(
            "The server asks for a SCRAM login with {n} iterations, fewer than {LEAST_SCRAM_ITERATIONS}, which is Postgres's own default and the least the standard allows. A server that asks for so few may be trying to learn the password. Chopmark sent no proof and closed the connection."
        )),
        None => Err("The server's SCRAM message gives no iteration count Chopmark can read. Chopmark sent no proof and closed the connection.".into()),
    }
}

/// This machine: a Unix socket, "localhost", or a loopback address.
pub fn is_loopback(host: &str) -> bool {
    is_socket(host) || host.eq_ignore_ascii_case("localhost") || host.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

fn not_supported(name: &str) -> String {
    format!(
        "The connection string sets {name}, which Chopmark does not support. It refuses the connection string rather than ignore what it asks for; remove {name} from it."
    )
}

/// An option Chopmark could only ignore, which it refuses instead (design section 16.1, "Certificates").
fn not_honoured(name: &str, why: &str) -> String {
    format!("The connection string sets {name}, which Chopmark would not do exactly as Postgres documents it ({why}). It refuses the connection string rather than ignore it; remove {name} from it.")
}

/// A whole number in a connection string, as libpq reads it. The value is not shown (finding 6).
fn number(name: &str, value: &str) -> Result<i64, String> {
    value.trim().parse::<i64>().map_err(|_| format!("The connection string sets {name} to a value that is not a whole number."))
}

const NOT_A_PORT: &str = "The port in the connection string is not a number from 0 to 65535.";

/// A value Postgres does not know for an option it does (design section 17, finding 3).
/// The value is not shown: no text of the connection string is ever printed, since
/// part of a password can end up anywhere in one that is not written as Postgres
/// expects (design section 18, finding 6).
fn unknown_value(name: &str, known: &str) -> String {
    format!("The connection string sets {name} to a value that is not a value Postgres knows for {name} ({known}). Chopmark refuses it rather than guess what was meant.")
}

/// Every parameter name Chopmark reads, accepts or refuses by name: the names libpq
/// documents. Only such a name is ever printed back (design section 18, finding 6).
const KNOWN_PARAMETERS: &[&str] = &[
    "host", "hostaddr", "port", "dbname", "user", "password", "passfile", "require_auth", "channel_binding", "connect_timeout", "client_encoding", "options",
    "application_name", "fallback_application_name", "keepalives", "keepalives_idle", "keepalives_interval", "keepalives_count", "tcp_user_timeout",
    "replication", "gssencmode", "sslmode", "sslnegotiation", "sslcompression", "sslcert", "sslkey", "sslkeylogfile", "sslpassword", "sslcertmode",
    "sslrootcert", "sslcrl", "sslcrldir", "sslsni", "requirepeer", "ssl_min_protocol_version", "ssl_max_protocol_version", "min_protocol_version",
    "max_protocol_version", "krbsrvname", "gsslib", "gssdelegation", "service", "servicefile", "target_session_attrs", "load_balance_hosts",
    "oauth_issuer", "oauth_client_id", "oauth_client_secret", "oauth_scope",
];

/// Said when an @ comes after the first / or ?: the address's user and password
/// part ends at the last @ before them, so a password holding an unencoded /, ? or @
/// spills into the host, the port, the database name or the parameters.
const AT_IN_PATH: &str = "The connection string has an @ after its first / or ?. A password that holds /, ?, @, &, = or # must write them as %2F, %3F, %40, %26, %3D and %23 (and an @ anywhere else as %40); otherwise part of it is read as the host, the port, the database or a parameter. Chopmark shows no part of the connection string, in case part of it is the password.";

/// client_encoding names that mean UTF-8, the only encoding Chopmark uses.
fn is_utf8_name(value: &str) -> bool {
    let plain: String = value.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>().to_ascii_lowercase();
    plain == "utf8" || plain == "unicode"
}

impl ConnInfo {
    /// Reads a `postgres://` or `postgresql://` URL. A database that is not on this
    /// machine is reached only with sslmode=verify-full (design section 21.3).
    pub fn parse(url: &str) -> Result<ConnInfo, String> {
        let rest = url
            .strip_prefix("postgres://")
            .or_else(|| url.strip_prefix("postgresql://"))
            .ok_or("The connection string must be a postgres:// or postgresql:// URL.")?;
        // Design section 17, finding 3: libpq has no fragments; it reads a # as part of
        // the value it is in. Chopmark refuses it rather than read it either way.
        if rest.contains('#') {
            return Err("The connection string holds a #. Postgres reads it as part of a value, not as the start of a fragment; Chopmark refuses it rather than guess which was meant. Write a # that belongs to a value (a password, say) as %23.".into());
        }
        // Design section 18, finding 6: an @ past the first / or ? means a password
        // holding one of those characters unencoded; parts of it would be read as other
        // fields and could be printed in a message. Refused, showing nothing of it.
        if let Some(i) = rest.find(['/', '?'])
            && rest[i..].contains('@')
        {
            return Err(AT_IN_PATH.into());
        }
        let (before_query, query) = match rest.split_once('?') {
            Some((a, q)) => (a, Some(q)),
            None => (rest, None),
        };
        let (authority, path) = match before_query.find('/') {
            Some(i) => (&before_query[..i], &before_query[i + 1..]),
            None => (before_query, ""),
        };
        let (userinfo, hostport) = match authority.rfind('@') {
            Some(i) => (Some(&authority[..i]), &authority[i + 1..]),
            None => (None, authority),
        };
        let mut user = None;
        let mut password = None;
        if let Some(info) = userinfo {
            let (u, p) = match info.split_once(':') {
                Some((u, p)) => (u, Some(p)),
                None => (info, None),
            };
            if !u.is_empty() {
                user = Some(percent_decode(u)?);
            }
            if let Some(p) = p {
                password = Some(percent_decode(p)?);
            }
        }
        if hostport.contains(',') {
            return Err("The connection string names more than one host. Chopmark connects to one host; name only that one.".into());
        }
        let (mut host, mut port) = split_host_port(hostport)?;
        let mut database = if path.is_empty() { None } else { Some(percent_decode(path)?) };
        let mut sslmode: Option<String> = None;
        let mut root_cert: Option<String> = None;
        let mut sni = true;
        let mut keepalives = true;
        let mut connect_timeout: Option<u64> = None;
        // A parameter given twice, or given both in the address and as a parameter: which
        // one Postgres uses depends on where each is written, so Chopmark refuses it.
        let mut given: Vec<String> = Vec::new();
        for (name, present) in [("host", !host.is_empty()), ("port", port.is_some()), ("user", user.is_some()), ("password", password.is_some()), ("dbname", database.is_some())] {
            if present {
                given.push(name.to_string());
            }
        }
        if let Some(q) = query {
            for pair in q.split('&').filter(|p| !p.is_empty()) {
                let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
                let k = percent_decode(k)?;
                let v = percent_decode(v)?;
                if given.contains(&k) {
                    // A name Chopmark does not know is not shown: it may be part of a password.
                    let named = if KNOWN_PARAMETERS.contains(&k.as_str()) { crate::preview::json_string(&k) } else { "a parameter".into() };
                    return Err(format!(
                        "The connection string gives {named} twice (as a parameter, or in the address and as a parameter). Postgres would use one of them; Chopmark refuses rather than guess which. Give it once."
                    ));
                }
                given.push(k.clone());
                match k.as_str() {
                    "host" => {
                        if v.contains(',') {
                            return Err("The connection string names more than one host. Chopmark connects to one host; name only that one.".into());
                        }
                        host = v;
                    }
                    "port" => port = Some(v.parse().map_err(|_| NOT_A_PORT.to_string())?),
                    "user" => user = Some(v),
                    "password" => password = Some(v),
                    "dbname" => database = Some(v),
                    "sslmode" => sslmode = Some(v),
                    "sslrootcert" => root_cert = (!v.is_empty()).then_some(v),
                    "channel_binding" => match v.as_str() {
                        "disable" | "prefer" => {}
                        "require" => {
                            return Err("The connection string asks for channel_binding=require. Chopmark does not do channel binding yet, so it cannot meet that demand, and it will not ignore it. Remove channel_binding=require and keep sslmode=verify-full, which checks the server by its certificate.".into());
                        }
                        _ => return Err(unknown_value("channel_binding", "disable, prefer, require")),
                    },
                    "gssencmode" => match v.as_str() {
                        "disable" | "prefer" => {}
                        "require" => return Err(not_supported("gssencmode=require")),
                        _ => return Err(unknown_value("gssencmode", "disable, prefer, require")),
                    },
                    "target_session_attrs" => match v.as_str() {
                        "any" => {}
                        "read-write" | "read-only" | "primary" | "standby" | "prefer-standby" => return Err(not_supported("target_session_attrs")),
                        _ => return Err(unknown_value("target_session_attrs", "any, read-write, read-only, primary, standby, prefer-standby")),
                    },
                    "sslnegotiation" => match v.as_str() {
                        "postgres" => {}
                        "direct" => return Err(not_supported("sslnegotiation=direct")),
                        _ => return Err(unknown_value("sslnegotiation", "postgres, direct")),
                    },
                    "ssl_min_protocol_version" => match v.as_str() {
                        "TLSv1" | "TLSv1.1" | "TLSv1.2" => {}
                        "TLSv1.3" => return Err(not_supported("ssl_min_protocol_version=TLSv1.3")),
                        _ => return Err(unknown_value("ssl_min_protocol_version", "TLSv1, TLSv1.1, TLSv1.2, TLSv1.3")),
                    },
                    "ssl_max_protocol_version" => match v.as_str() {
                        "TLSv1.3" => {}
                        "TLSv1" | "TLSv1.1" | "TLSv1.2" => return Err(not_supported("ssl_max_protocol_version below TLSv1.3")),
                        _ => return Err(unknown_value("ssl_max_protocol_version", "TLSv1, TLSv1.1, TLSv1.2, TLSv1.3")),
                    },
                    // Chopmark never sends a client certificate, which is what disable and allow allow.
                    "sslcertmode" => match v.as_str() {
                        "disable" | "allow" => {}
                        "require" => return Err(not_supported("sslcertmode=require")),
                        _ => return Err(unknown_value("sslcertmode", "disable, allow, require")),
                    },
                    // Chopmark always names its sessions (application_name is set), so libpq too
                    // would never use the fallback.
                    "fallback_application_name" => {}
                    // libpq sends the server name only when sslsni is exactly 1; Chopmark takes 0 and 1 only.
                    "sslsni" => match v.as_str() {
                        "0" => sni = false,
                        "1" => sni = true,
                        _ => return Err(unknown_value("sslsni", "0, 1")),
                    },
                    "keepalives" => keepalives = number("keepalives", &v)? != 0,
                    "connect_timeout" => {
                        let n = number("connect_timeout", &v)?;
                        connect_timeout = Some(if n <= 0 { 0 } else { (n as u64).max(2) });
                    }
                    "client_encoding" if is_utf8_name(&v) => {}
                    "client_encoding" => {
                        return Err(not_honoured("client_encoding", "Chopmark reads and writes every value as UTF-8, and sets client_encoding to UTF8 itself"));
                    }
                    "sslcompression" => match v.as_str() {
                        "0" => {}
                        "1" => return Err(not_honoured("sslcompression=1", "Chopmark's encryption never compresses")),
                        _ => return Err(unknown_value("sslcompression", "0, 1")),
                    },
                    "load_balance_hosts" => match v.as_str() {
                        "disable" => {}
                        "random" => {
                            return Err(not_honoured("load_balance_hosts", "Chopmark tries a host's addresses in the order they are found, as load_balance_hosts=disable does"));
                        }
                        _ => return Err(unknown_value("load_balance_hosts", "disable, random")),
                    },
                    "application_name" => {
                        return Err(not_honoured(
                            "application_name",
                            "Chopmark names its own sessions, such as \"chopmark apply\", so that they can be told apart in pg_stat_activity",
                        ));
                    }
                    "keepalives_idle" | "keepalives_interval" | "keepalives_count" | "tcp_user_timeout" => {
                        return Err(not_honoured(&k, "Chopmark turns TCP keepalives on or off (keepalives=0), but does not set their timings"));
                    }
                    "sslcert" | "sslkey" | "sslpassword" | "sslcrl" | "sslcrldir" | "sslkeylogfile" | "require_auth" | "krbsrvname" | "gsslib" | "gssdelegation"
                    | "service" | "servicefile" | "passfile" | "hostaddr" | "options" | "replication" | "requirepeer" | "min_protocol_version" | "max_protocol_version"
                    | "oauth_issuer" | "oauth_client_id" | "oauth_client_secret" | "oauth_scope" => return Err(not_supported(&k)),
                    _ => {
                        // Not shown (design section 18, finding 6): a name neither Chopmark nor
                        // Postgres knows may be part of a password whose & or = was not encoded.
                        return Err("The connection string has a parameter that neither Chopmark nor Postgres knows (Postgres refuses unknown parameters too). Chopmark does not show its name: it may be part of a password whose & or = was not written as %26 or %3D. Remove it, or encode the password.".into());
                    }
                }
            }
        }
        if host.is_empty() {
            host = "localhost".into();
        }
        let user = match user {
            Some(u) => u,
            None => std::env::var("USER").or_else(|_| std::env::var("USERNAME")).map_err(|_| "The connection string names no user.".to_string())?,
        };
        let database = database.unwrap_or_else(|| user.clone());
        // Postgres 16: with sslrootcert=system the default mode is verify-full, and a weaker one is an error.
        let system_roots = root_cert.as_deref() == Some(crate::tls::SYSTEM_ROOTS);
        if system_roots && !is_socket(&host) && sslmode.as_deref().is_some_and(|m| m != "verify-full") {
            // Only a mode Postgres knows is named; any other text is not shown (finding 6).
            let mode = match sslmode.as_deref() {
                Some(m @ ("disable" | "allow" | "prefer" | "require" | "verify-ca")) => format!("sslmode={m}"),
                _ => "a mode Postgres does not know".to_string(),
            };
            return Err(format!(
                "The connection string asks for {mode} with sslrootcert=system. Postgres refuses any mode but verify-full with the system's roots (anyone can get a certificate the system trusts for a host they control), and so does Chopmark: use sslmode=verify-full, or leave sslmode out."
            ));
        }
        // Design section 17, finding 3: a root certificate means the certificate is to be
        // checked. With no mode, the chain is checked; with encryption off, or a mode that
        // lets the server turn it off, the root would be ignored, so the string is refused.
        // (Postgres does not encrypt Unix socket connections; there the root is unused, as in libpq.)
        let named_root = root_cert.is_some() && !is_socket(&host);
        if named_root && let Some(mode @ ("disable" | "prefer")) = sslmode.as_deref() {
            return Err(format!(
                "The connection string names a root certificate (sslrootcert) and asks for sslmode={mode}, which {}. Chopmark refuses it rather than ignore the root certificate: use sslmode=verify-full (or verify-ca), or remove sslrootcert.",
                if mode == "disable" { "turns encryption off" } else { "lets the server turn encryption off, so the certificate may never be checked" }
            ));
        }
        let ssl_mode = match sslmode.as_deref() {
            None if system_roots => SslMode::VerifyFull,
            None if named_root && is_loopback(&host) => SslMode::VerifyCa,
            None if is_loopback(&host) => SslMode::Disable,
            None => SslMode::VerifyFull,
            Some("disable") => SslMode::Disable,
            Some("prefer") => SslMode::Prefer,
            Some("require") => SslMode::Require,
            Some("verify-ca") => SslMode::VerifyCa,
            Some("verify-full") => SslMode::VerifyFull,
            Some("allow") => {
                return Err("The connection string asks for sslmode=allow, which tries an unencrypted connection first. Chopmark does not support it: use sslmode=verify-full (the default for a database on another machine), or sslmode=disable for a database on this machine.".into());
            }
            Some(_) => {
                return Err("The connection string sets sslmode to a value that is not a mode Postgres knows. Use disable, require, verify-ca or verify-full.".into());
            }
        };
        // Postgres does not encrypt Unix socket connections, whatever sslmode says.
        let ssl_mode = if is_socket(&host) { SslMode::Disable } else { ssl_mode };
        // Another machine: only full verification (design section 21.3). Refused here,
        // before any connection is made; the rule for this machine is the one above.
        if !is_loopback(&host) && ssl_mode != SslMode::VerifyFull {
            let host = value(&host);
            let why = match ssl_mode {
                SslMode::Disable => "with it the passwords and every value would cross the network unencrypted".to_string(),
                SslMode::Prefer => format!("it checks no certificate and lets anyone between Chopmark and {host} turn encryption off unseen"),
                SslMode::Require => format!(
                    "it does not check that the server's certificate names {host} (and without a root certificate file it checks no certificate at all)"
                ),
                _ => format!("it checks who issued the server's certificate, but not that it names {host}"),
            };
            return Err(format!(
                "The connection string asks for sslmode={}, but {host} is not this machine, and {why}. Chopmark made no connection. For a database on another machine only sslmode=verify-full is accepted; sslmode={} is not supported in this release.",
                ssl_mode.as_str(),
                ssl_mode.as_str()
            ));
        }
        Ok(ConnInfo { host, port: port.unwrap_or(5432), user, password, database, ssl_mode, root_cert, sni, keepalives, connect_timeout, login: Login::Role, serve: None })
    }
}

fn split_host_port(hostport: &str) -> Result<(String, Option<u16>), String> {
    if hostport.is_empty() {
        return Ok((String::new(), None));
    }
    let (host, port) = if let Some(rest) = hostport.strip_prefix('[') {
        let end = rest.find(']').ok_or("The connection string has an unclosed [ in its host.")?;
        let after = &rest[end + 1..];
        // Design section 17, finding 3: after the bracket comes the port, or nothing.
        if !after.is_empty() && !after.starts_with(':') {
            return Err("The connection string has text after a bracketed address that is not a port. Only a port may follow it (as [::1]:5432); Chopmark refuses the rest rather than ignore it.".into());
        }
        (rest[..end].to_string(), after.strip_prefix(':'))
    } else {
        let (h, p) = match hostport.rsplit_once(':') {
            Some((h, p)) => (percent_decode(h)?, Some(p)),
            None => (percent_decode(hostport)?, None),
        };
        if h.contains(':') {
            return Err("The connection string's host holds colons. An IPv6 address must be written in brackets, such as [::1] or [::1]:5432; a password must follow the user name and end with an @.".into());
        }
        (h, p)
    };
    let port = match port {
        Some(p) if !p.is_empty() => Some(p.parse::<u16>().map_err(|_| NOT_A_PORT.to_string())?),
        _ => None,
    };
    Ok((host, port))
}

fn percent_decode(text: &str) -> Result<String, String> {
    let b = text.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let h = b.get(i + 1..i + 3).ok_or("The connection string has a broken % escape.")?;
            let s = std::str::from_utf8(h).map_err(|_| "The connection string has a broken % escape.")?;
            out.push(u8::from_str_radix(s, 16).map_err(|_| "The connection string has a broken % escape.")?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| "The connection string is not UTF-8 after decoding.".into())
}

/// Percent-encodes like JavaScript's encodeURIComponent.
fn percent_encode(text: &str) -> String {
    let mut out = String::new();
    for b in text.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// A connection string for one of Chopmark's roles, built from the parts of the
/// developer's that say where the database is and how to reach it, and nothing
/// else: no other credentials, no other parameters (finding 11).
pub fn role_url(info: &ConnInfo, user: &str, password: &str, root_cert: Option<&str>) -> String {
    let mut params = Vec::new();
    let place = if is_socket(&info.host) {
        params.push(format!("host={}", percent_encode(&info.host)));
        params.push(format!("port={}", info.port));
        String::new()
    } else if info.host.contains(':') {
        format!("[{}]:{}", info.host, info.port)
    } else {
        format!("{}:{}", percent_encode(&info.host), info.port)
    };
    params.push(format!("sslmode={}", info.ssl_mode.as_str()));
    if let Some(root) = root_cert {
        params.push(format!("sslrootcert={}", percent_encode(root)));
    }
    // The other ways to reach the database that Chopmark honours.
    if !info.sni {
        params.push("sslsni=0".into());
    }
    if !info.keepalives {
        params.push("keepalives=0".into());
    }
    if let Some(seconds) = info.connect_timeout {
        params.push(format!("connect_timeout={seconds}"));
    }
    format!("postgresql://{}:{}@{place}/{}?{}", percent_encode(user), percent_encode(password), percent_encode(&info.database), params.join("&"))
}

// ---- errors ------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct DbError {
    pub severity: String,
    pub code: String,
    pub message: String,
    pub detail: Option<String>,
}

#[derive(Clone, Debug)]
pub enum PgError {
    /// An error the server reported.
    Db(DbError),
    /// The conversation with the server broke: closed, reset, timed out or garbled.
    Lost(String),
    /// Chopmark refused to send something (for example a NUL in SQL text), or
    /// refused what the server offered (for example at login).
    Refused(String),
    /// Rows larger than the connection's stopping budget arrived; Chopmark
    /// stopped reading and closed the connection. The number is the budget.
    TooLarge(u64),
}

impl PgError {
    pub fn code(&self) -> Option<&str> {
        match self {
            PgError::Db(e) => Some(&e.code),
            _ => None,
        }
    }

    /// True when the client cannot know what the server did with the last
    /// thing it sent. A plain error reported on a live connection is not a loss.
    pub fn conversation_lost(&self) -> bool {
        match self {
            PgError::Db(e) => {
                e.severity == "FATAL" || e.severity == "PANIC" || e.code.starts_with("08") || matches!(e.code.as_str(), "57P01" | "57P02" | "57P03")
            }
            PgError::Lost(_) => true,
            PgError::Refused(_) | PgError::TooLarge(_) => false,
        }
    }
}

impl std::fmt::Display for PgError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PgError::Db(e) => {
                write!(f, "{}", e.message)?;
                if let Some(d) = &e.detail {
                    write!(f, " {d}")?;
                }
                write!(f, " (SQLSTATE {})", e.code)
            }
            PgError::Lost(m) | PgError::Refused(m) => f.write_str(m),
            PgError::TooLarge(budget) => write!(f, "the rows are larger than the limit of {budget} bytes"),
        }
    }
}

fn lost(e: std::io::Error) -> PgError {
    match e.kind() {
        std::io::ErrorKind::UnexpectedEof => PgError::Lost("Connection terminated unexpectedly".into()),
        _ => PgError::Lost(format!("Connection lost: {e}")),
    }
}

fn db_error(fields: &mut postgres_protocol::message::backend::ErrorFields<'_>) -> Result<DbError, PgError> {
    let mut e = DbError { severity: String::new(), code: String::new(), message: String::new(), detail: None };
    let mut localized = String::new();
    while let Some(field) = fields.next().map_err(|e| PgError::Lost(format!("A garbled error message: {e}")))? {
        let value = String::from_utf8_lossy(field.value_bytes()).into_owned();
        match field.type_() {
            b'V' => e.severity = value,
            b'S' => localized = value,
            b'C' => e.code = value,
            b'M' => e.message = value,
            b'D' => e.detail = Some(value),
            _ => {}
        }
    }
    if e.severity.is_empty() {
        e.severity = localized;
    }
    Ok(e)
}

fn error_body(body: &ErrorResponseBody) -> Result<DbError, PgError> {
    db_error(&mut body.fields())
}

// ---- the reply to COMMIT ---------------------------------------------------------

/// What the server's reply to COMMIT said, as far as Chopmark can be sure.
#[derive(Clone, Debug, PartialEq)]
pub enum CommitReply {
    /// CommandComplete "COMMIT", then ReadyForQuery idle, and nothing else.
    Committed,
    /// A complete, well-formed refusal: CommandComplete "ROLLBACK" or one ERROR, then
    /// ReadyForQuery idle, and nothing else. The transaction did not commit.
    RolledBack(String),
    /// Anything else, once COMMIT may have been sent: the outcome is not known.
    Unknown(String),
    /// COMMIT was never sent (it could not be encoded).
    NotSent(String),
}

/// One message of the reply to COMMIT.
#[derive(Clone, Debug)]
pub enum CommitEvent {
    Complete(String),
    Error(DbError),
    Ready(u8),
    Other(String),
}

/// Decides what a complete reply to COMMIT (ending in ReadyForQuery) says.
pub fn judge_commit_reply(events: &[CommitEvent]) -> CommitReply {
    let unknown = |why: String| CommitReply::Unknown(format!("the reply to COMMIT was not one Chopmark can be sure of: {why}"));
    let Some((CommitEvent::Ready(status), before)) = events.split_last() else {
        return unknown("it did not end with ReadyForQuery".into());
    };
    if *status != b'I' {
        return unknown(format!("ReadyForQuery said the transaction status is {:?}, not idle", *status as char));
    }
    match before {
        [CommitEvent::Complete(tag)] if tag == "COMMIT" => CommitReply::Committed,
        [CommitEvent::Complete(tag)] if tag == "ROLLBACK" => {
            CommitReply::RolledBack("the database answered COMMIT with ROLLBACK, so the transaction did not commit".into())
        }
        [CommitEvent::Error(e)] if e.severity == "ERROR" && !PgError::Db(e.clone()).conversation_lost() && !e.code.is_empty() => {
            CommitReply::RolledBack(format!("the database refused to commit: {}", PgError::Db(e.clone())))
        }
        [] => unknown("it held no answer".into()),
        other => unknown(
            other
                .iter()
                .map(|e| match e {
                    CommitEvent::Complete(tag) => format!("the command tag {tag:?}"),
                    CommitEvent::Error(e) => format!("the error {:?} ({} {})", e.message, e.severity, e.code),
                    CommitEvent::Ready(s) => format!("ReadyForQuery {:?}", *s as char),
                    CommitEvent::Other(what) => what.clone(),
                })
                .collect::<Vec<_>>()
                .join(", then "),
        ),
    }
}

// ---- results -------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct Field {
    pub name: String,
    pub type_oid: u32,
    pub type_modifier: i32,
}

#[derive(Clone, Debug, Default)]
pub struct QueryResult {
    pub fields: Vec<Field>,
    pub rows: Vec<Vec<Cell>>,
    pub tag: String,
    /// True when rows were left out because they did not fit the connection's row budget.
    pub cut: bool,
}

/// What every cell counts beyond its text, so that empty cells cannot slip
/// under a byte limit (design section 16.1, "Limits"): the two quotes the text
/// takes in JSON. A null counts 4, as `null` does.
pub const CELL_OVERHEAD: u64 = 2;

/// The size of a row as the byte limits count it: each cell's text and
/// CELL_OVERHEAD, 4 for null. Never more than the row's JSON takes.
pub fn row_size(cells: &[Cell]) -> u64 {
    cells.iter().map(|c| c.as_ref().map(|t| t.len() as u64 + CELL_OVERHEAD).unwrap_or(4)).sum()
}

fn severity_rank(e: &DbError) -> u8 {
    match e.severity.as_str() {
        "PANIC" => 3,
        "FATAL" => 2,
        _ => 1,
    }
}

impl QueryResult {
    /// The row count in the command tag ("UPDATE 1" gives 1).
    pub fn affected(&self) -> u64 {
        self.tag.rsplit(' ').next().and_then(|n| n.parse().ok()).unwrap_or(0)
    }

    /// The only row's cells; an error when there is not exactly one row.
    pub fn one(&self) -> Result<&Vec<Cell>, PgError> {
        if self.rows.len() == 1 { Ok(&self.rows[0]) } else { Err(PgError::Refused(format!("expected one row, got {}", self.rows.len()))) }
    }
}

fn fields_of(body: &RowDescriptionBody) -> Result<Vec<Field>, PgError> {
    let mut out = Vec::new();
    let mut it = body.fields();
    while let Some(f) = it.next().map_err(|e| PgError::Lost(format!("A garbled row description: {e}")))? {
        out.push(Field { name: f.name().to_string(), type_oid: f.type_oid(), type_modifier: f.type_modifier() });
    }
    Ok(out)
}

/// One row's cells: the bytes Postgres sent, as UTF-8 text, or null.
pub fn cells_of(body: &DataRowBody) -> Result<Vec<Cell>, PgError> {
    let buffer = body.buffer();
    let mut out = Vec::new();
    let mut ranges = body.ranges();
    while let Some(range) = ranges.next().map_err(|e| PgError::Lost(format!("A garbled row: {e}")))? {
        match range {
            None => out.push(None),
            Some(r) => out.push(Some(text_cell(&buffer[r])?)),
        }
    }
    Ok(out)
}

/// The only conversion a value ever goes through: bytes to UTF-8 text.
pub fn text_cell(bytes: &[u8]) -> Result<String, PgError> {
    String::from_utf8(bytes.to_vec()).map_err(|_| PgError::Lost("The server sent text that is not UTF-8, although client_encoding is UTF8.".into()))
}

// ---- the connection -------------------------------------------------------------

enum Stream {
    Tcp(TcpStream),
    Tls(Box<tokio_rustls::client::TlsStream<TcpStream>>),
    #[cfg(unix)]
    Unix(tokio::net::UnixStream),
}

/// What to do with rows past a connection's row budget.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OverBudget {
    /// Read past them and mark the result as cut (read).
    Drop,
    /// Stop reading at once and close the connection (previews and apply).
    Stop,
}

#[derive(Clone, Copy, Debug)]
pub struct RowBudget {
    pub bytes: u64,
    pub over: OverBudget,
}

pub struct Conn {
    stream: Option<Stream>,
    rbuf: BytesMut,
    wbuf: BytesMut,
    params: Vec<(String, String)>,
    tx_status: u8,
    /// The longest Chopmark waits for the server's whole reply to one statement.
    reply_timeout: Option<Duration>,
    /// When set, at most this many bytes of rows are kept per result.
    row_budget: Option<RowBudget>,
    /// The most a catalog query's answer may hold (catalogMaxBytes; design section 16.1, "Limits").
    catalog_budget: u64,
    /// The process id and secret key the server sent at login, to cancel a statement.
    cancel: Option<(i32, i32)>,
    /// Where the connection goes, for a cancel request (design section 22.4).
    info: ConnInfo,
    /// Set before the first byte of a command is written, cleared when its reply has been read
    /// to ReadyForQuery (audit R1-3). Still set when a call was stopped from outside (its future
    /// dropped by a timeout around it, a request that went away, an aborted task): the command
    /// may be half written, or its reply still on the way, so the connection is never used
    /// again. Every way a call ends by itself either reads ReadyForQuery or closes the socket.
    in_flight: bool,
}

/// What cancels the statement a connection is running: the process id and secret
/// key Postgres sent at login, and where to send them. The request goes to the same
/// address, under the same encryption rule, as the connection (design section 22.4).
#[derive(Clone)]
pub struct CancelKey {
    info: ConnInfo,
    process_id: i32,
    secret_key: i32,
}

/// The longest a cancel request may take, from connecting to sending it.
pub const CANCEL_WAIT: Duration = Duration::from_secs(10);

/// Holds a permit for database work until the work's statement is known to be stopped
/// (design section 22.4). When the work ends normally, `done` gives the permit back.
/// When Chopmark stops waiting while its task still runs, `cancel` sends the cancel
/// request first. When the task itself is dropped (the request was dropped), the
/// guard sends the cancel request in the background and gives the permit back only
/// once that is done, or CANCEL_WAIT has passed.
pub struct CancelGuard {
    key: Option<CancelKey>,
    permit: Option<tokio::sync::OwnedSemaphorePermit>,
}

impl CancelGuard {
    pub fn new(key: Option<CancelKey>, permit: Option<tokio::sync::OwnedSemaphorePermit>) -> CancelGuard {
        CancelGuard { key, permit }
    }

    /// The work ended and its connection is closed: nothing is left to cancel.
    pub fn done(mut self) {
        self.key = None;
    }

    /// Chopmark stopped waiting: cancel the statement, then give the permit back.
    pub async fn cancel(mut self) {
        if let Some(key) = self.key.take() {
            let _ = key.send().await;
        }
        self.permit = None;
    }
}

impl Drop for CancelGuard {
    fn drop(&mut self) {
        let Some(key) = self.key.take() else { return };
        let permit = self.permit.take();
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                let _ = key.send().await;
                drop(permit);
            });
        }
    }
}

impl CancelKey {
    /// Sends Postgres's cancel request (length 16, code 80877102, process id, secret
    /// key) on a new connection, within CANCEL_WAIT. Postgres answers nothing; it
    /// closes the connection once it has read the request.
    pub async fn send(&self) -> Result<(), PgError> {
        let send = async {
            let (mut stream, _) = Conn::stream(&self.info).await?;
            let mut request = Vec::with_capacity(16);
            request.extend_from_slice(&16i32.to_be_bytes());
            request.extend_from_slice(&80877102i32.to_be_bytes());
            request.extend_from_slice(&self.process_id.to_be_bytes());
            request.extend_from_slice(&self.secret_key.to_be_bytes());
            let written = match &mut stream {
                Stream::Tcp(s) => s.write_all(&request).await,
                Stream::Tls(s) => match s.write_all(&request).await {
                    Ok(()) => s.flush().await,
                    Err(e) => Err(e),
                },
                #[cfg(unix)]
                Stream::Unix(s) => s.write_all(&request).await,
            };
            written.map_err(lost)?;
            // Wait for the server to close its end, so the request is known to be read.
            let mut rest = [0u8; 1];
            let _ = match &mut stream {
                Stream::Tcp(s) => s.read(&mut rest).await,
                Stream::Tls(s) => s.read(&mut rest).await,
                #[cfg(unix)]
                Stream::Unix(s) => s.read(&mut rest).await,
            };
            Ok(())
        };
        match tokio::time::timeout(CANCEL_WAIT, send).await {
            Ok(result) => result,
            Err(_) => Err(PgError::Lost(format!("The cancel request was not sent within {} seconds.", CANCEL_WAIT.as_secs()))),
        }
    }
}

pub use crate::config::DEFAULT_CATALOG_BUDGET;

/// What the next thing from the server is.
enum Next {
    Message(Message),
    /// A data row too large for the row budget, read past without keeping it.
    DroppedRow,
    /// An error too long to keep whole: its first part, and a note that it was cut.
    CutError(DbError),
}

/// A data row whose message is longer than this cannot fit the budget.
#[derive(Clone, Copy)]
struct RowLimit {
    longest: u64,
    over: OverBudget,
}

/// The default deadline for one reply; callers whose statements may run longer set their own.
pub const DEFAULT_REPLY_TIMEOUT: Duration = Duration::from_secs(60);

/// A reply deadline comfortably past a server-side timeout, so the server's own timeout fires first.
pub fn reply_deadline(server_timeout_ms: u64) -> Duration {
    Duration::from_millis(server_timeout_ms.saturating_add(30_000)).max(DEFAULT_REPLY_TIMEOUT)
}

impl Conn {
    /// Opens a connection, authenticates, and fixes the session settings. The
    /// connection string's connect_timeout, when it has one, replaces `timeout`
    /// (0: wait as long as it takes).
    pub async fn connect(info: &ConnInfo, purpose: &str, timeout: Duration) -> Result<Conn, PgError> {
        let application_name = format!("chopmark {purpose}");
        let result = match info.connect_timeout {
            Some(0) => Self::open(info, &application_name).await,
            Some(seconds) => Self::open_within(info, &application_name, Duration::from_secs(seconds)).await,
            None => Self::open_within(info, &application_name, timeout).await,
        };
        // Ruling C4 of round P3: a login as one of serve's roles that the server refuses (a wrong
        // password, one past its VALID UNTIL, a role that may not log in, a connection limit) is
        // written to serve's log, as well as said to whoever asked.
        if info.serve.is_some()
            && let Err(e) = &result
            && let Some(line) = refused_login_line(&info.user, e)
        {
            crate::util::log_line(&line);
        }
        result
    }

    async fn open_within(info: &ConnInfo, application_name: &str, timeout: Duration) -> Result<Conn, PgError> {
        match tokio::time::timeout(timeout, Self::open(info, application_name)).await {
            Ok(result) => result,
            Err(_) => Err(PgError::Lost(format!("Timed out connecting to {}:{} after {} seconds.", value(&info.host), info.port, timeout.as_secs()))),
        }
    }

    /// A TCP connection to the first address of the host that answers, with
    /// keepalives on unless the connection string turned them off. "localhost"
    /// is 127.0.0.1 and nothing else, and a literal address is used as written
    /// (design section 22.1); only another machine's name is asked of the resolver.
    async fn tcp(info: &ConnInfo) -> Result<TcpStream, PgError> {
        let fixed = fixed_address(&info.host);
        let failed = |e: std::io::Error| {
            if let Some(address) = fixed.filter(|_| info.host.eq_ignore_ascii_case("localhost")) {
                return PgError::Lost(format!(
                    "Could not connect to {}:{}: nothing answers at {address}:{} ({}). Chopmark takes localhost to mean {address} and nothing else. If Postgres listens only on ::1, write [::1] as the host.",
                    value(&info.host),
                    info.port,
                    info.port,
                    match e.kind() {
                        std::io::ErrorKind::ConnectionRefused => "the connection was refused".to_string(),
                        std::io::ErrorKind::TimedOut => "the connection timed out".to_string(),
                        _ => e.to_string(),
                    }
                ));
            }
            let why = match e.kind() {
                std::io::ErrorKind::ConnectionRefused => "nothing is listening there; is Postgres running on that host and port?".to_string(),
                std::io::ErrorKind::TimedOut => "the connection timed out".to_string(),
                _ => e.to_string(),
            };
            PgError::Lost(format!("Could not connect to {}:{}: {why}", value(&info.host), info.port))
        };
        let addresses: Vec<std::net::SocketAddr> = match fixed {
            Some(ip) => vec![std::net::SocketAddr::new(ip, info.port)],
            None => tokio::net::lookup_host((info.host.as_str(), info.port)).await.map_err(failed)?.collect(),
        };
        let mut last = std::io::Error::new(std::io::ErrorKind::NotFound, "the host name has no address");
        for address in addresses {
            let socket = if address.is_ipv4() { tokio::net::TcpSocket::new_v4() } else { tokio::net::TcpSocket::new_v6() };
            let attempt = async {
                let socket = socket?;
                socket.set_keepalive(info.keepalives)?;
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

    /// The stream to the server, encrypted as the connection string's mode says, and
    /// whether the server's certificate was verified. Both a connection and a cancel
    /// request (design section 22.4) go this way.
    async fn stream(info: &ConnInfo) -> Result<(Stream, bool), PgError> {
        Ok(if is_socket(&info.host) {
            #[cfg(unix)]
            {
                let path = format!("{}/.s.PGSQL.{}", info.host.trim_end_matches('/'), info.port);
                (
                    Stream::Unix(tokio::net::UnixStream::connect(&path).await.map_err(|e| PgError::Lost(format!("Could not connect to the socket {}: {e}", value(&path))))?),
                    false,
                )
            }
            #[cfg(not(unix))]
            {
                return Err(PgError::Refused("Unix sockets are not available on this system.".into()));
            }
        } else {
            // A bad sslrootcert is said before any network traffic.
            let tls = match info.ssl_mode {
                SslMode::Disable => None,
                mode => Some(crate::tls::client_config(mode, info.root_cert.as_deref(), info.sni).map_err(PgError::Refused)?),
            };
            let mut tcp = Self::tcp(info).await?;
            match tls {
                None => (Stream::Tcp(tcp), false),
                Some(tls) => match Self::start_tls(&mut tcp, info).await? {
                    true => {
                        let name = crate::tls::server_name(&info.host).map_err(PgError::Refused)?;
                        let encrypted = tokio_rustls::TlsConnector::from(tls.config)
                            .connect(name, tcp)
                            .await
                            .map_err(|e| PgError::Refused(crate::tls::handshake_error(&info.host, info.port, &e, &crate::tls::POSTGRES_TLS)))?;
                        (Stream::Tls(Box::new(encrypted)), tls.verified)
                    }
                    false => (Stream::Tcp(tcp), false),
                },
            }
        })
    }

    async fn open(info: &ConnInfo, application_name: &str) -> Result<Conn, PgError> {
        let (stream, verified) = Self::stream(info).await?;
        let mut conn = Conn {
            stream: Some(stream),
            rbuf: BytesMut::with_capacity(16 * 1024),
            wbuf: BytesMut::new(),
            params: Vec::new(),
            tx_status: b'I',
            reply_timeout: Some(DEFAULT_REPLY_TIMEOUT),
            row_budget: None,
            catalog_budget: DEFAULT_CATALOG_BUDGET,
            cancel: None,
            info: info.clone(),
            in_flight: false,
        };
        let startup = [("user", info.user.as_str()), ("database", info.database.as_str()), ("application_name", application_name), ("client_encoding", "UTF8")];
        frontend::startup_message(startup, &mut conn.wbuf).map_err(|e| PgError::Refused(format!("Could not encode the startup message: {e}")))?;
        conn.flush().await?;
        conn.authenticate(info, verified).await?;
        // Ruling C2 of round P3: a later session of serve whose login names another major version
        // than serve start found, or none, is refused before anything is sent on it; and serve's
        // log says so once, with what to do (ruling F1).
        if let Some(sessions) = info.serve.as_ref()
            && let Some(major) = sessions.major.get()
        {
            let login = conn.parameter("server_version").map(str::to_string);
            match later_session_disagreement(login.as_deref(), *major) {
                Some(why) => {
                    sessions.refused_for_version(&why, &version_changed_note(login.as_deref(), *major), &version_changed_server_found(login.as_deref(), *major, sessions.version.get().map(String::as_str)));
                    conn.close().await;
                    return Err(PgError::Refused(why));
                }
                None => sessions.version_agreed(),
            }
        }
        // Fixed settings, then a check of every one the server reports back.
        let mut sql: Vec<String> = SESSION_SETTINGS.iter().map(|s| format!("SET {} = {}", s.name, s.sql)).collect();
        // For speed only, so it is not one of the settings above, which are checked. The catalog
        // queries are long and return little: compiling one takes longer than running it, and
        // Postgres decides to compile by an estimate that is far too high for them. Before 11 there
        // is no such setting, and init must still get to say that the server is too old.
        if conn.server_major() >= 11 {
            sql.push("SET jit = off".into());
        }
        conn.simple(&sql.join("; ")).await?;
        for (name, expected) in REPORTED {
            let actual = conn.parameter(name).unwrap_or("");
            if actual != expected {
                return Err(PgError::Refused(format!(
                    "The server reports {name} = {actual:?} after Chopmark set it to {expected:?}; Chopmark will not work with text forms it cannot fix."
                )));
            }
        }
        Ok(conn)
    }

    /// Postgres's start of encryption: the request, then one byte of answer.
    /// True means the server agreed; false means it declined and the mode allows that.
    async fn start_tls(tcp: &mut TcpStream, info: &ConnInfo) -> Result<bool, PgError> {
        // Length 8, then the request code 80877103.
        let request = [0u8, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f];
        tcp.write_all(&request).await.map_err(lost)?;
        // Exactly one byte: anything the server sends after it belongs to the handshake.
        let mut answer = [0u8; 1];
        tcp.read_exact(&mut answer).await.map_err(lost)?;
        match answer[0] {
            b'S' => Ok(true),
            b'N' if info.ssl_mode == SslMode::Prefer => Ok(false),
            b'N' => Err(PgError::Refused(format!(
                "The server at {}:{} does not accept encrypted connections, and sslmode={} needs one. Chopmark did not log in.",
                value(&info.host),
                info.port,
                info.ssl_mode.as_str()
            ))),
            _ => Err(PgError::Refused(format!(
                "The server at {}:{} answered the request for encryption with something other than yes or no. Chopmark did not log in.",
                value(&info.host),
                info.port
            ))),
        }
    }

    /// The login, as a strict sequence. Anything out of order ends it, and
    /// nothing more is sent: in particular no password after a change of method.
    /// The first request the server makes is judged by `login_allowed` (design
    /// section 16.1, "Login"); a request it does not allow ends the connection
    /// with nothing sent.
    async fn authenticate(&mut self, info: &ConnInfo, verified: bool) -> Result<(), PgError> {
        let host = format!("{}:{}", value(&info.host), info.port);
        let allowed = |method: Method| login_allowed(info.login, method, info.password.is_some(), is_loopback(&info.host), verified, &info.user, &host);
        enum Stage {
            Start,
            ScramStarted(Box<sasl::ScramSha256>),
            ScramProofSent(Box<sasl::ScramSha256>),
            ScramVerified,
            PasswordSent,
            In,
        }
        let need_password = || {
            info.password
                .clone()
                .ok_or_else(|| PgError::Refused(format!("The server asks for a password for {}, but the connection string has none.", info.user)))
        };
        let mut stage = Stage::Start;
        loop {
            let message = match self.next_message(None).await? {
                Next::Message(m) => m,
                Next::DroppedRow => continue,
                Next::CutError(e) => {
                    self.stream = None;
                    return Err(PgError::Db(e));
                }
            };
            let what = match &message {
                Message::AuthenticationOk => Some("to log in"),
                Message::AuthenticationCleartextPassword => Some("a cleartext password"),
                Message::AuthenticationMd5Password(_) => Some("an MD5 password"),
                Message::AuthenticationSasl(_) => Some("a SCRAM login"),
                Message::AuthenticationSaslContinue(_) => Some("the next SCRAM step"),
                Message::AuthenticationSaslFinal(_) => Some("the end of a SCRAM login"),
                Message::AuthenticationGss
                | Message::AuthenticationSspi
                | Message::AuthenticationKerberosV5
                | Message::AuthenticationScmCredential
                | Message::AuthenticationGssContinue(_) => Some("a login method Chopmark does not support"),
                _ => None,
            };
            let refuse = |conn: &mut Conn, why: String| {
                conn.stream = None;
                PgError::Refused(why)
            };
            stage = match (stage, message) {
                (Stage::Start, Message::AuthenticationOk) => {
                    allowed(Method::Nothing).map_err(|why| refuse(self, why))?;
                    Stage::In
                }
                (Stage::PasswordSent | Stage::ScramVerified, Message::AuthenticationOk) => Stage::In,
                (Stage::ScramStarted(_) | Stage::ScramProofSent(_), Message::AuthenticationOk) => {
                    self.stream = None;
                    return Err(PgError::Refused(
                        "The server said the login succeeded without proving that it knows the password (it sent no final SCRAM message). It may not be the server it claims to be; Chopmark closed the connection.".into(),
                    ));
                }
                (Stage::Start, Message::AuthenticationCleartextPassword) => {
                    allowed(Method::Cleartext).map_err(|why| refuse(self, why))?;
                    frontend::password_message(need_password()?.as_bytes(), &mut self.wbuf).map_err(|e| PgError::Refused(e.to_string()))?;
                    self.flush().await?;
                    Stage::PasswordSent
                }
                (Stage::Start, Message::AuthenticationMd5Password(body)) => {
                    allowed(Method::Md5).map_err(|why| refuse(self, why))?;
                    let hash = md5_hash(info.user.as_bytes(), need_password()?.as_bytes(), body.salt());
                    frontend::password_message(hash.as_bytes(), &mut self.wbuf).map_err(|e| PgError::Refused(e.to_string()))?;
                    self.flush().await?;
                    Stage::PasswordSent
                }
                (Stage::Start, Message::AuthenticationSasl(body)) => {
                    allowed(Method::Scram).map_err(|why| refuse(self, why))?;
                    let mut mechanisms = body.mechanisms();
                    let mut has_scram = false;
                    while let Some(m) = mechanisms.next().map_err(|e| PgError::Lost(e.to_string()))? {
                        has_scram |= m == sasl::SCRAM_SHA_256;
                    }
                    if !has_scram {
                        self.stream = None;
                        return Err(PgError::Refused("The server offers no SASL mechanism Chopmark supports (it needs SCRAM-SHA-256).".into()));
                    }
                    // Channel binding is not done; the gs2 header says so ("n").
                    let s = sasl::ScramSha256::new(need_password()?.as_bytes(), sasl::ChannelBinding::unsupported());
                    frontend::sasl_initial_response(sasl::SCRAM_SHA_256, s.message(), &mut self.wbuf).map_err(|e| PgError::Refused(e.to_string()))?;
                    self.flush().await?;
                    Stage::ScramStarted(Box::new(s))
                }
                (Stage::ScramStarted(mut s), Message::AuthenticationSaslContinue(body)) => {
                    scram_iterations_allowed(body.data()).map_err(|why| refuse(self, why))?;
                    if let Err(e) = s.update(body.data()) {
                        self.stream = None;
                        return Err(PgError::Refused(format!("The server's SCRAM message was not valid: {e}. Chopmark closed the connection.")));
                    }
                    frontend::sasl_response(s.message(), &mut self.wbuf).map_err(|e| PgError::Refused(e.to_string()))?;
                    self.flush().await?;
                    Stage::ScramProofSent(s)
                }
                (Stage::ScramProofSent(mut s), Message::AuthenticationSaslFinal(body)) => {
                    if let Err(e) = s.finish(body.data()) {
                        self.stream = None;
                        return Err(PgError::Refused(format!(
                            "The server did not prove that it knows the password (its final SCRAM message did not verify: {e}). Chopmark closed the connection."
                        )));
                    }
                    Stage::ScramVerified
                }
                (Stage::In, Message::BackendKeyData(body)) => {
                    self.cancel = Some((body.process_id(), body.secret_key()));
                    Stage::In
                }
                (Stage::In, Message::ReadyForQuery(body)) => {
                    self.tx_status = body.status();
                    return Ok(());
                }
                (_, Message::ErrorResponse(body)) => {
                    let e = error_body(&body)?;
                    self.stream = None;
                    return Err(PgError::Db(e));
                }
                (Stage::Start, _) if what == Some("a login method Chopmark does not support") => {
                    self.stream = None;
                    return Err(PgError::Refused("The server asked for an authentication method Chopmark does not support.".into()));
                }
                (_, _) => {
                    self.stream = None;
                    return Err(PgError::Refused(match what {
                        Some(asked) => format!(
                            "The server changed the login method in the middle of the login (it asked for {asked} out of order). Chopmark closed the connection without sending anything more."
                        ),
                        None => "The server sent a message Chopmark did not expect during the login. Chopmark closed the connection.".into(),
                    }));
                }
            };
        }
    }

    pub fn parameter(&self, name: &str) -> Option<&str> {
        self.params.iter().rev().find(|(n, _)| n == name).map(|(_, v)| v.as_str())
    }

    /// Whether text placed in SQL as a literal is safe on this connection.
    pub fn standard_conforming_strings(&self) -> bool {
        self.parameter("standard_conforming_strings") == Some("on")
    }

    /// The transaction status from the last ReadyForQuery: I (idle), T (in a transaction), E (failed transaction).
    pub fn transaction_status(&self) -> u8 {
        self.tx_status
    }

    /// Sets the deadline for each reply (None: wait as long as the server takes).
    /// It should be longer than the statement and lock timeouts set on the server,
    /// so that those fire first; when it passes, the conversation counts as lost.
    pub fn set_reply_timeout(&mut self, timeout: Option<Duration>) {
        self.reply_timeout = timeout;
    }

    /// Keeps at most this many bytes of rows per result (see `row_size`). Past it,
    /// rows are read past and `cut` is set (Drop), or the conversation stops (Stop).
    pub fn set_row_budget(&mut self, budget: Option<RowBudget>) {
        self.row_budget = budget;
    }

    async fn read_more(&mut self) -> Result<(), PgError> {
        let n = match self.stream.as_mut() {
            Some(Stream::Tcp(s)) => s.read_buf(&mut self.rbuf).await,
            Some(Stream::Tls(s)) => s.read_buf(&mut self.rbuf).await,
            #[cfg(unix)]
            Some(Stream::Unix(s)) => s.read_buf(&mut self.rbuf).await,
            None => return Err(PgError::Lost("The connection is closed.".into())),
        };
        match n {
            Ok(0) => {
                self.stream = None;
                Err(PgError::Lost("Connection terminated unexpectedly".into()))
            }
            Ok(_) => Ok(()),
            Err(e) => {
                self.stream = None;
                Err(lost(e))
            }
        }
    }

    /// Reads past `total` bytes without keeping them.
    async fn discard(&mut self, total: usize) -> Result<(), PgError> {
        let mut remaining = total;
        let take = remaining.min(self.rbuf.len());
        self.rbuf.advance(take);
        remaining -= take;
        while remaining > 0 {
            self.read_more().await?;
            let take = remaining.min(self.rbuf.len());
            self.rbuf.advance(take);
            remaining -= take;
        }
        Ok(())
    }

    async fn flush(&mut self) -> Result<(), PgError> {
        let data = self.wbuf.split();
        let result = match self.stream.as_mut() {
            Some(Stream::Tcp(s)) => s.write_all(&data).await,
            Some(Stream::Tls(s)) => match s.write_all(&data).await {
                Ok(()) => s.flush().await,
                Err(e) => Err(e),
            },
            #[cfg(unix)]
            Some(Stream::Unix(s)) => s.write_all(&data).await,
            None => return Err(PgError::Lost("The connection is closed.".into())),
        };
        result.map_err(|e| {
            self.stream = None;
            lost(e)
        })
    }

    /// Keeps the first part of an error or notice that is too long to keep
    /// whole, and reads past the rest. Returns the error, marked as cut, or
    /// None for a notice (which is dropped).
    async fn cut_message(&mut self, kind: u8, length: usize) -> Result<Option<DbError>, PgError> {
        let keep = 5 + ERROR_KEEP;
        while self.rbuf.len() < keep {
            self.read_more().await?;
        }
        let head = self.rbuf.split_to(keep);
        self.discard(1 + length - keep).await?;
        if kind != b'E' {
            return Ok(None);
        }
        // Whole fields up to the last NUL, then the field that was cut, closed.
        let body = &head[5..];
        let whole = body.iter().rposition(|b| *b == 0).map(|i| i + 1).unwrap_or(0);
        let mut fields = body[..whole].to_vec();
        if body.len() - whole > 1 {
            fields.extend_from_slice(&body[whole..]);
            fields.push(0);
        }
        fields.push(0);
        let mut frame = BytesMut::with_capacity(fields.len() + 5);
        frame.extend_from_slice(b"E");
        frame.extend_from_slice(&((fields.len() + 4) as u32).to_be_bytes());
        frame.extend_from_slice(&fields);
        let Ok(Some(Message::ErrorResponse(body))) = Message::parse(&mut frame) else {
            self.stream = None;
            return Err(PgError::Lost("A garbled error message from the server.".into()));
        };
        let mut e = error_body(&body)?;
        e.message =
            format!("{}… (cut: the server's message was {} bytes; Chopmark kept the first {})", e.message.trim_end_matches('\u{fffd}'), length + 1, ERROR_KEEP);
        Ok(Some(e))
    }

    /// The next message, skipping notices. Each message's length is checked
    /// before it is read (design section 15.1, finding 9). With `rows`, a data
    /// row longer than `rows.longest` is read past (Drop) or ends the
    /// conversation (Stop) without being kept.
    async fn next_message(&mut self, rows: Option<RowLimit>) -> Result<Next, PgError> {
        loop {
            if self.rbuf.len() >= 5 {
                let kind = self.rbuf[0];
                let length = u32::from_be_bytes([self.rbuf[1], self.rbuf[2], self.rbuf[3], self.rbuf[4]]) as usize;
                if length < 4 {
                    self.stream = None;
                    return Err(PgError::Lost("A garbled message from the server (its length is less than 4).".into()));
                }
                match (kind, rows) {
                    (b'D', Some(limit)) if length as u64 > limit.longest => match limit.over {
                        OverBudget::Drop => {
                            self.discard(length + 1).await?;
                            return Ok(Next::DroppedRow);
                        }
                        OverBudget::Stop => {
                            self.stream = None;
                            return Err(PgError::TooLarge(limit.longest));
                        }
                    },
                    (b'D', Some(_)) => {}
                    (b'E' | b'N', _) if length > ERROR_KEEP + 4 => match self.cut_message(kind, length).await? {
                        Some(e) => return Ok(Next::CutError(e)),
                        None => continue,
                    },
                    (b'S', _) if length > MAX_PARAMETER_MESSAGE + 4 => {
                        self.stream = None;
                        return Err(PgError::Refused(format!(
                            "The server sent a parameter message of {length} bytes, more than the {MAX_PARAMETER_MESSAGE} bytes Chopmark accepts for one. Chopmark closed the connection."
                        )));
                    }
                    _ if length > MAX_MESSAGE => {
                        self.stream = None;
                        return Err(PgError::Lost(format!(
                            "The server sent a message of {length} bytes, more than the {MAX_MESSAGE} bytes Chopmark accepts for one message. Chopmark closed the connection without reading it."
                        )));
                    }
                    _ => {}
                }
            }
            match Message::parse(&mut self.rbuf) {
                Ok(Some(Message::ParameterStatus(body))) => {
                    if let (Ok(n), Ok(v)) = (body.name(), body.value()) {
                        // One value per name, and only so many names (design section 16.1, "Limits").
                        match self.params.iter().position(|(name, _)| name == n) {
                            Some(i) => self.params[i].1 = v.to_string(),
                            None if self.params.len() >= MAX_PARAMETERS => {
                                self.stream = None;
                                return Err(PgError::Refused(format!(
                                    "The server sent parameter messages for more than {MAX_PARAMETERS} different parameters; Postgres reports about 14. Chopmark closed the connection without keeping them."
                                )));
                            }
                            None => self.params.push((n.to_string(), v.to_string())),
                        }
                    }
                    continue;
                }
                Ok(Some(Message::NoticeResponse(_))) | Ok(Some(Message::NotificationResponse(_))) => continue,
                Ok(Some(message)) => return Ok(Next::Message(message)),
                Ok(None) => {}
                Err(e) => {
                    self.stream = None;
                    return Err(PgError::Lost(format!("A garbled message from the server: {e}")));
                }
            }
            self.read_more().await?;
        }
    }

    /// Marks a command as in flight before any of it is written. A connection whose last
    /// call was stopped before its reply was read is dropped here instead (audit R1-3): what
    /// it would read next could be that call's reply.
    fn begin_command(&mut self) -> Result<(), PgError> {
        if self.in_flight {
            self.wbuf.clear();
            self.stream = None;
            return Err(PgError::Lost(STOPPED_CALL.into()));
        }
        self.in_flight = true;
        Ok(())
    }

    /// Sends what is written and reads the whole reply, within the reply deadline.
    async fn round_trip(&mut self) -> Result<Vec<QueryResult>, PgError> {
        self.begin_command()?;
        let deadline = self.reply_timeout;
        let exchange = async {
            self.flush().await?;
            self.collect().await
        };
        let result = match deadline {
            Some(d) => match tokio::time::timeout(d, exchange).await {
                Ok(r) => r,
                Err(_) => {
                    self.stream = None;
                    Err(PgError::Lost(format!("No reply from the server within {} seconds.", d.as_secs())))
                }
            },
            None => exchange.await,
        };
        if matches!(result, Err(PgError::Lost(_)) | Err(PgError::TooLarge(_))) {
            // A conversation that went wrong, or was stopped midway, is never continued.
            self.stream = None;
        }
        result
    }

    /// Reads replies up to ReadyForQuery. Returns every result, or the most severe error.
    /// Only a ReadyForQuery closes a reply: an error followed by the connection
    /// closing is a lost conversation, because Postgres can report an error after
    /// a COMMIT has already been made durable.
    async fn collect(&mut self) -> Result<Vec<QueryResult>, PgError> {
        let mut results = Vec::new();
        let mut current = QueryResult::default();
        let mut kept: u64 = 0;
        let mut error: Option<DbError> = None;
        loop {
            // A row message longer than this cannot fit what is left of the budget: cell text
            // is at most its length less framing. Drop leaves room for that framing; Stop is exact enough.
            let limit = self.row_budget.map(|b| {
                let left = b.bytes.saturating_sub(kept);
                RowLimit { longest: left + if b.over == OverBudget::Drop { 70_000 } else { 8_192 }, over: b.over }
            });
            let next = match self.next_message(limit).await {
                Ok(n) => n,
                Err(PgError::TooLarge(_)) => {
                    self.stream = None;
                    return Err(PgError::TooLarge(self.row_budget.map(|b| b.bytes).unwrap_or(0)));
                }
                Err(lost_error) => {
                    return Err(match error {
                        Some(e) if severity_rank(&e) >= 2 => PgError::Db(e),
                        Some(e) => {
                            PgError::Lost(format!("{} (SQLSTATE {}), and then the connection closed before the server said it was ready", e.message, e.code))
                        }
                        None => lost_error,
                    });
                }
            };
            let message = match next {
                Next::DroppedRow => {
                    current.cut = true;
                    continue;
                }
                Next::CutError(e) => {
                    if error.as_ref().is_none_or(|first| severity_rank(&e) > severity_rank(first)) {
                        error = Some(e);
                    }
                    continue;
                }
                Next::Message(m) => m,
            };
            match message {
                Message::ParseComplete | Message::BindComplete | Message::NoData | Message::CloseComplete | Message::ParameterDescription(_) => {}
                Message::RowDescription(body) => current.fields = fields_of(&body)?,
                Message::DataRow(body) => {
                    let cells = cells_of(&body)?;
                    if current.cut {
                        continue;
                    }
                    if let Some(budget) = self.row_budget {
                        let size = row_size(&cells);
                        if kept + size > budget.bytes {
                            if budget.over == OverBudget::Stop {
                                self.stream = None;
                                return Err(PgError::TooLarge(budget.bytes));
                            }
                            current.cut = true;
                            continue;
                        }
                        kept += size;
                    }
                    current.rows.push(cells);
                }
                Message::CommandComplete(body) => {
                    current.tag = body.tag().map_err(|e| PgError::Lost(e.to_string()))?.to_string();
                    results.push(std::mem::take(&mut current));
                    if self.row_budget.is_some_and(|b| b.over == OverBudget::Drop) {
                        kept = 0;
                    }
                }
                Message::EmptyQueryResponse | Message::PortalSuspended => {
                    results.push(std::mem::take(&mut current));
                    if self.row_budget.is_some_and(|b| b.over == OverBudget::Drop) {
                        kept = 0;
                    }
                }
                Message::ErrorResponse(body) => {
                    let e = error_body(&body)?;
                    if error.as_ref().is_none_or(|first| severity_rank(&e) > severity_rank(first)) {
                        error = Some(e);
                    }
                }
                Message::ReadyForQuery(body) => {
                    self.tx_status = body.status();
                    self.in_flight = false;
                    return match error {
                        Some(e) => Err(PgError::Db(e)),
                        None => Ok(results),
                    };
                }
                _ => {
                    // COPY and anything else Chopmark never asks for.
                    self.stream = None;
                    return Err(PgError::Lost("The server answered with a message Chopmark did not expect.".into()));
                }
            }
        }
    }

    /// Runs SQL written by Chopmark, without parameters, through the simple
    /// query protocol. Results come back as text.
    pub async fn simple(&mut self, sql: &str) -> Result<Vec<QueryResult>, PgError> {
        if let Err(e) = frontend::query(sql, &mut self.wbuf) {
            // Nothing half-written may stay behind to garble the next message.
            self.wbuf.clear();
            return Err(PgError::Refused(format!("Chopmark could not send the statement: {e}")));
        }
        self.round_trip().await
    }

    /// Sends COMMIT and reads the reply strictly (design section 18, finding 4).
    /// Once COMMIT may have reached the server, only a complete, plain success reply
    /// is Committed, and only a complete, well-formed refusal by the server is
    /// RolledBack. Everything else is Unknown: a reply cut short, garbled or with
    /// anything in it Postgres does not send, a deadline passed, and every error
    /// Chopmark raises itself while reading (its own limits on what the server
    /// sends included).
    pub async fn commit(&mut self) -> CommitReply {
        if let Err(e) = frontend::query("COMMIT", &mut self.wbuf) {
            self.wbuf.clear();
            return CommitReply::NotSent(format!("Chopmark could not encode COMMIT: {e}"));
        }
        if let Err(e) = self.begin_command() {
            // An earlier call's outcome is not known on this connection: neither is this one's.
            return CommitReply::Unknown(e.to_string());
        }
        let deadline = self.reply_timeout;
        let exchange = async {
            self.flush().await?;
            self.commit_reply().await
        };
        let read = match deadline {
            Some(d) => match tokio::time::timeout(d, exchange).await {
                Ok(r) => r,
                Err(_) => Err(PgError::Lost(format!("No reply from the server within {} seconds.", d.as_secs()))),
            },
            None => exchange.await,
        };
        let reply = match read {
            Ok(events) => judge_commit_reply(&events),
            Err(e) => CommitReply::Unknown(e.to_string()),
        };
        if !matches!(reply, CommitReply::Committed) {
            // A conversation that did not end plainly is never continued.
            self.stream = None;
        }
        reply
    }

    /// The messages of the reply to COMMIT, up to and including ReadyForQuery.
    /// Notices and parameter messages are taken as next_message takes them; anything
    /// that cannot be read is an error, which makes the outcome unknown.
    async fn commit_reply(&mut self) -> Result<Vec<CommitEvent>, PgError> {
        let mut events = Vec::new();
        loop {
            let message = match self.next_message(None).await? {
                Next::Message(m) => m,
                Next::DroppedRow => {
                    events.push(CommitEvent::Other("a data row".into()));
                    continue;
                }
                Next::CutError(e) => {
                    events.push(CommitEvent::Error(e));
                    continue;
                }
            };
            match message {
                Message::CommandComplete(body) => events.push(CommitEvent::Complete(body.tag().map_err(|e| PgError::Lost(format!("A garbled command tag: {e}")))?.to_string())),
                Message::ErrorResponse(body) => events.push(CommitEvent::Error(error_body(&body)?)),
                Message::ReadyForQuery(body) => {
                    self.tx_status = body.status();
                    self.in_flight = false;
                    events.push(CommitEvent::Ready(body.status()));
                    return Ok(events);
                }
                Message::DataRow(_) => events.push(CommitEvent::Other("a data row".into())),
                Message::RowDescription(_) => events.push(CommitEvent::Other("a row description".into())),
                _ => events.push(CommitEvent::Other("a message Chopmark did not expect".into())),
            }
        }
    }

    /// Runs one statement through the simple query protocol and returns its command tag.
    pub async fn execute(&mut self, sql: &str) -> Result<String, PgError> {
        let results = self.simple(sql).await?;
        Ok(results.last().map(|r| r.tag.clone()).unwrap_or_default())
    }

    /// Runs one statement through the extended protocol: parameters as
    /// untyped text, results as text. More than one statement is refused by
    /// the server.
    pub async fn query(&mut self, sql: &str, params: &[Option<&str>]) -> Result<QueryResult, PgError> {
        if let Err(e) = self.encode_extended(sql, params) {
            // Nothing half-written may stay behind to garble the next message.
            self.wbuf.clear();
            return Err(e);
        }
        let mut results = self.round_trip().await?;
        Ok(results.pop().unwrap_or_default())
    }

    /// Parse, Bind (parameters as untyped text, results as text), Describe, Execute, Sync.
    fn encode_extended(&mut self, sql: &str, params: &[Option<&str>]) -> Result<(), PgError> {
        let refused = |e: std::io::Error| PgError::Refused(format!("Chopmark could not send the statement: {e}"));
        frontend::parse("", sql, params.iter().map(|_| 0u32), &mut self.wbuf).map_err(refused)?;
        let bound = frontend::bind(
            "",
            "",
            [0i16],
            params.iter(),
            |value, buf| match value {
                Some(text) => {
                    buf.extend_from_slice(text.as_bytes());
                    Ok(postgres_protocol::IsNull::No)
                }
                None => Ok(postgres_protocol::IsNull::Yes),
            },
            // No result format codes: every column comes back as text.
            std::iter::empty::<i16>(),
            &mut self.wbuf,
        );
        if bound.is_err() {
            return Err(PgError::Refused("Chopmark could not encode the parameters.".into()));
        }
        frontend::describe(b'P', "", &mut self.wbuf).map_err(refused)?;
        frontend::execute("", 0, &mut self.wbuf).map_err(refused)?;
        frontend::sync(&mut self.wbuf);
        Ok(())
    }

    /// Sets the fixed settings again for the current transaction only (design
    /// section 15.1, finding 3), and checks them in the same round trip (section
    /// 16.1): whatever happened to the session before, this transaction starts
    /// with them. Returns why, when one does not hold.
    pub async fn fix_settings_for_transaction(&mut self) -> Result<Option<String>, PgError> {
        let mut sql: Vec<String> = SESSION_SETTINGS.iter().map(|s| format!("SET LOCAL {} = {}", s.name, s.sql)).collect();
        sql.push(settings_query());
        let results = self.simple(&sql.join("; ")).await?;
        Ok(settings_difference(results.last().and_then(|r| r.rows.first())))
    }

    /// Checks that every fixed setting still has its value. A function that runs
    /// can change them (set_config), and then the same text could stand for a
    /// different value; Chopmark checks right before it reads an image, after the
    /// last statement that can run code, and after the last read of each
    /// transaction. Returns why, when one changed.
    pub async fn settings_changed(&mut self) -> Result<Option<String>, PgError> {
        let results = self.simple(&settings_query()).await?;
        Ok(settings_difference(results.last().and_then(|r| r.rows.first())))
    }

    /// The major version the server named at login (16 for "16.15 (Homebrew)"), or None when it
    /// named none, or a text that does not start with a digit.
    pub fn login_major(&self) -> Option<u32> {
        self.parameter("server_version").and_then(major_of)
    }

    /// The major version every check that differs between versions asks as (ruling C2 of round
    /// P3): the one the server named at login, which init and serve start compare with
    /// server_version_num, and which every later session of serve must name. When it named none,
    /// the newest: every check that exists on the newest version runs, and a statement the server
    /// does not know fails the call. No check is left out because the version is not known.
    pub fn server_major(&self) -> u32 {
        self.login_major().unwrap_or(NEWEST_MAJOR)
    }

    /// Sets the most a catalog query's answer may hold (catalogMaxBytes).
    pub fn set_catalog_budget(&mut self, bytes: u64) {
        self.catalog_budget = bytes.max(1);
    }

    /// A query of the catalogs, held to the catalog budget while its rows arrive
    /// (design section 16.1, "Limits"). Past the budget Chopmark stops reading,
    /// closes the connection and says so.
    pub async fn catalog_query(&mut self, sql: &str, params: &[Option<&str>]) -> Result<QueryResult, PgError> {
        let previous = self.row_budget;
        let budget = self.catalog_budget;
        self.row_budget = Some(RowBudget { bytes: budget, over: OverBudget::Stop });
        let result = self.query(sql, params).await;
        self.row_budget = previous;
        result.map_err(|e| match e {
            PgError::TooLarge(_) => PgError::Refused(format!(
                "the database's answer to a question about its catalogs was larger than the limit of {budget} bytes (catalogMaxBytes); Chopmark stopped reading it. Raise the limit with CHOPMARK_LIMIT_CATALOG_MAX_BYTES if this database really has that much to say"
            )),
            other => other,
        })
    }

    /// A connection over a socket that is already past the login, for the unit tests of the
    /// conversation itself (the server's side is the test's).
    #[cfg(test)]
    fn over(stream: TcpStream) -> Conn {
        Conn {
            stream: Some(Stream::Tcp(stream)),
            rbuf: BytesMut::with_capacity(16 * 1024),
            wbuf: BytesMut::new(),
            params: Vec::new(),
            tx_status: b'I',
            reply_timeout: None,
            row_budget: None,
            catalog_budget: DEFAULT_CATALOG_BUDGET,
            cancel: None,
            info: ConnInfo::parse("postgresql://u@127.0.0.1:1/db?sslmode=disable").expect("a test connection string"),
            in_flight: false,
        }
    }

    /// Ends the conversation politely, waiting at most two seconds.
    pub async fn close(mut self) {
        if self.stream.is_none() {
            return;
        }
        // After a stopped call the server may be reading half a command: it gets no more bytes.
        if self.in_flight {
            self.stream = None;
            return;
        }
        frontend::terminate(&mut self.wbuf);
        let _ = tokio::time::timeout(Duration::from_secs(2), self.flush()).await;
        self.stream = None;
    }

    /// As `close`, then waits, at most `limit`, until the server has closed the socket. A
    /// backend leaves pg_stat_activity before it closes its socket, so once this returns
    /// within the limit, this session is no longer listed there (init counts the roles' other
    /// sessions right after its own login checks, ruling P2-3).
    pub async fn close_and_wait(mut self, limit: Duration) {
        if self.stream.is_none() {
            return;
        }
        if self.in_flight {
            self.stream = None;
            return;
        }
        frontend::terminate(&mut self.wbuf);
        let _ = tokio::time::timeout(limit, async {
            self.flush().await?;
            // Ends when the server closes its end (read_more then gives an error).
            loop {
                self.rbuf.clear();
                self.read_more().await?;
            }
            #[allow(unreachable_code)]
            Ok::<(), PgError>(())
        })
        .await;
        self.stream = None;
    }

    /// False once the conversation was lost or ended (the socket is gone), and while a call
    /// that was stopped before its reply was read leaves the conversation in an unknown place.
    pub fn is_open(&self) -> bool {
        self.stream.is_some() && !self.in_flight
    }

    /// The process id of this connection's backend, when the server sent one at login.
    pub fn backend_pid(&self) -> Option<i32> {
        self.cancel.map(|(process_id, _)| process_id)
    }

    /// What cancels this connection's statement, when the server sent a key at login.
    pub fn cancel_key(&self) -> Option<CancelKey> {
        self.cancel.map(|(process_id, secret_key)| CancelKey { info: self.info.clone(), process_id, secret_key })
    }

    /// Drops the socket at once, without telling the server.
    pub fn destroy(mut self) {
        self.stream = None;
    }
}

/// Why a call is refused on a connection whose last call was stopped before its reply was read.
const STOPPED_CALL: &str = "an earlier call on this connection was stopped before its reply was read, so Chopmark does not use the connection again";

/// One SELECT of every fixed setting, in the order of SESSION_SETTINGS.
fn settings_query() -> String {
    let columns: Vec<String> = SESSION_SETTINGS.iter().map(|s| format!("pg_catalog.current_setting('{}')", s.name)).collect();
    format!("SELECT {}", columns.join(", "))
}

/// Why the settings read back are not the fixed ones, or None when they are.
fn settings_difference(row: Option<&Vec<Cell>>) -> Option<String> {
    for (i, s) in SESSION_SETTINGS.iter().enumerate() {
        let actual = row.and_then(|r| r.get(i)).cloned().flatten().unwrap_or_default();
        if actual != s.value {
            return Some(format!(
                "the session setting {} is now {actual:?}, not {:?}: something in the database (a function that ran, most likely) changed it, so the same text could stand for a different value. Chopmark does not compare or write text whose meaning depends on a setting it did not choose",
                s.name, s.value
            ));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    // ---- a call stopped from outside (audit R1-3) ---------------------------------------
    //
    // A future can be dropped at any await: by a timeout around it, by a request that goes
    // away, by a task that is aborted. The conversation is then in an unknown place: a
    // command half written, or its reply not read. These tests drop a call at each await of
    // round_trip, collect, commit, commit_reply and flush, then show that the connection is
    // never used again: it no longer counts as open, and the next call fails as a lost
    // conversation, without sending anything and without reading the dropped call's reply.


    /// A connection and the server's end of its socket.
    async fn pair() -> (Conn, TcpStream) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (client, server) = tokio::join!(TcpStream::connect(address), listener.accept());
        (Conn::over(client.unwrap()), server.unwrap().0)
    }

    fn message(kind: u8, body: &[u8]) -> Vec<u8> {
        let mut out = vec![kind];
        out.extend_from_slice(&((body.len() + 4) as u32).to_be_bytes());
        out.extend_from_slice(body);
        out
    }

    fn row_description(names: &[&str]) -> Vec<u8> {
        let mut body = (names.len() as i16).to_be_bytes().to_vec();
        for name in names {
            body.extend_from_slice(name.as_bytes());
            body.push(0);
            body.extend_from_slice(&0i32.to_be_bytes()); // table
            body.extend_from_slice(&0i16.to_be_bytes()); // column
            body.extend_from_slice(&25i32.to_be_bytes()); // text
            body.extend_from_slice(&(-1i16).to_be_bytes());
            body.extend_from_slice(&(-1i32).to_be_bytes());
            body.extend_from_slice(&0i16.to_be_bytes());
        }
        message(b'T', &body)
    }

    fn data_row(cells: &[&str]) -> Vec<u8> {
        let mut body = (cells.len() as i16).to_be_bytes().to_vec();
        for cell in cells {
            body.extend_from_slice(&(cell.len() as i32).to_be_bytes());
            body.extend_from_slice(cell.as_bytes());
        }
        message(b'D', &body)
    }

    fn complete(tag: &str) -> Vec<u8> {
        let mut body = tag.as_bytes().to_vec();
        body.push(0);
        message(b'C', &body)
    }

    fn ready() -> Vec<u8> {
        message(b'Z', b"I")
    }

    /// The whole reply to a simple query that returns one row of one column.
    fn reply_of(column: &str, value: &str) -> Vec<u8> {
        [row_description(&[column]), data_row(&[value]), complete("SELECT 1"), ready()].concat()
    }

    /// Reads one message the client sent.
    async fn take_message(server: &mut TcpStream) -> (u8, Vec<u8>) {
        let mut head = [0u8; 5];
        server.read_exact(&mut head).await.unwrap();
        let length = u32::from_be_bytes([head[1], head[2], head[3], head[4]]) as usize;
        let mut body = vec![0u8; length - 4];
        server.read_exact(&mut body).await.unwrap();
        (head[0], body)
    }

    /// Runs `call` and drops it if it has not finished within 200 ms.
    async fn dropped<T>(call: impl std::future::Future<Output = T>) {
        assert!(tokio::time::timeout(Duration::from_millis(200), call).await.is_err(), "the call finished; it was meant to be dropped");
    }

    /// After a dropped call: the connection is not open, and the next call is refused as a
    /// lost conversation, at once, sending nothing.
    async fn never_used_again(mut conn: Conn, server: &mut TcpStream, stale_reply: &[u8]) {
        assert!(!conn.is_open(), "a connection whose call was dropped still counts as open");
        // The dropped call's reply arrives after all: it must not be taken for the next one's.
        server.write_all(stale_reply).await.unwrap();
        let next = tokio::time::timeout(Duration::from_secs(2), conn.simple("SELECT 'second' AS b")).await.expect("the next call waited");
        match next {
            Err(PgError::Lost(_)) => {}
            Err(e) => panic!("the next call failed otherwise: {e}"),
            Ok(results) => panic!("the next call read another call's reply: {:?}", results.iter().map(|r| (&r.fields, &r.rows, &r.tag)).collect::<Vec<_>>()),
        }
        assert!(!conn.is_open());
        // Ruling P2-4 (P1A-22): only Unknown, as the newer test requires (ruling B9): a COMMIT asked
        // for on a connection out of step was not sent, but whether the transaction it would end
        // committed is not known to the caller.
        assert!(matches!(conn.commit().await, CommitReply::Unknown(_)), "COMMIT on a connection whose call was dropped is not Unknown");
    }

    #[tokio::test]
    async fn a_call_dropped_while_its_command_is_written_leaves_the_connection_unusable() {
        // round_trip -> flush: the server reads nothing, so a large command cannot be written whole.
        let (mut conn, mut server) = pair().await;
        let big = format!("SELECT '{}'", "x".repeat(32 * 1024 * 1024));
        dropped(conn.simple(&big)).await;
        never_used_again(conn, &mut server, &[]).await;
    }

    #[tokio::test]
    async fn a_call_dropped_before_its_reply_leaves_the_connection_unusable() {
        // round_trip -> collect -> next_message -> read_more: the command was sent, no reply yet.
        let (mut conn, mut server) = pair().await;
        let first = async {
            let (kind, _) = take_message(&mut server).await;
            assert_eq!(kind, b'Q');
        };
        let (_, ()) = tokio::join!(dropped(conn.simple("SELECT 'first' AS a, pg_sleep(1)")), first);
        never_used_again(conn, &mut server, &reply_of("a", "first")).await;
    }

    #[tokio::test]
    async fn a_call_dropped_in_the_middle_of_its_reply_leaves_the_connection_unusable() {
        // collect, after the row description and one row, waiting for the rest.
        let (mut conn, mut server) = pair().await;
        let first = async {
            take_message(&mut server).await;
            server.write_all(&[row_description(&["a"]), data_row(&["one"])].concat()).await.unwrap();
        };
        let (_, ()) = tokio::join!(dropped(conn.simple("SELECT a FROM t")), first);
        never_used_again(conn, &mut server, &[data_row(&["two"]), complete("SELECT 2"), ready()].concat()).await;
    }

    #[tokio::test]
    async fn a_call_dropped_while_a_row_is_read_past_leaves_the_connection_unusable() {
        // collect -> next_message -> discard: a row larger than the budget is being read past.
        let (mut conn, mut server) = pair().await;
        conn.set_row_budget(Some(RowBudget { bytes: 10, over: OverBudget::Drop }));
        let first = async {
            take_message(&mut server).await;
            let row = data_row(&[&"y".repeat(200_000)]);
            server.write_all(&[row_description(&["a"])[..].to_vec(), row[..1000].to_vec()].concat()).await.unwrap();
        };
        let (_, ()) = tokio::join!(dropped(conn.simple("SELECT a FROM t")), first);
        conn.set_row_budget(None);
        never_used_again(conn, &mut server, &[]).await;
    }

    #[tokio::test]
    async fn a_commit_dropped_before_its_reply_leaves_the_connection_unusable() {
        // commit -> commit_reply: COMMIT was sent; whether it committed is not known here, and a
        // ROLLBACK on the same connection must never answer for it (the audit's live case).
        let (mut conn, mut server) = pair().await;
        let first = async {
            let (kind, body) = take_message(&mut server).await;
            assert_eq!((kind, body.as_slice()), (b'Q', &b"COMMIT\0"[..]));
        };
        let (_, ()) = tokio::join!(dropped(conn.commit()), first);
        assert!(!conn.is_open(), "a connection whose COMMIT was dropped still counts as open");
        server.write_all(&[complete("COMMIT"), ready()].concat()).await.unwrap();
        let rollback = tokio::time::timeout(Duration::from_secs(2), conn.execute("ROLLBACK")).await.expect("ROLLBACK waited");
        assert!(matches!(rollback, Err(PgError::Lost(_))), "ROLLBACK answered for a dropped COMMIT: {rollback:?}");
    }

    #[tokio::test]
    async fn a_commit_dropped_in_the_middle_of_its_reply_leaves_the_connection_unusable() {
        // commit_reply, after CommandComplete, waiting for ReadyForQuery.
        let (mut conn, mut server) = pair().await;
        let first = async {
            take_message(&mut server).await;
            server.write_all(&complete("COMMIT")).await.unwrap();
        };
        let (_, ()) = tokio::join!(dropped(conn.commit()), first);
        never_used_again(conn, &mut server, &ready()).await;
    }

    #[tokio::test]
    async fn a_commit_dropped_while_it_is_written_leaves_the_connection_unusable() {
        // commit -> flush: the socket is full (the server reads nothing), so COMMIT waits to be written.
        let (mut conn, mut server) = pair().await;
        let Some(Stream::Tcp(socket)) = conn.stream.as_mut() else { unreachable!() };
        let filler = vec![0u8; 64 * 1024];
        while socket.try_write(&filler).is_ok() {}
        dropped(conn.commit()).await;
        never_used_again(conn, &mut server, &[]).await;
    }

    #[tokio::test]
    async fn a_completed_call_leaves_the_connection_as_it_was() {
        // The marker changes nothing for a call that ends: the next call is answered as before.
        let (mut conn, mut server) = pair().await;
        let serve = async {
            take_message(&mut server).await;
            server.write_all(&reply_of("a", "first")).await.unwrap();
            take_message(&mut server).await;
            server.write_all(&reply_of("b", "second")).await.unwrap();
        };
        let calls = async {
            let first = conn.simple("SELECT 'first' AS a").await.unwrap();
            assert!(conn.is_open());
            let second = conn.simple("SELECT 'second' AS b").await.unwrap();
            (first, second)
        };
        let ((first, second), ()) = tokio::join!(calls, serve);
        assert_eq!(first[0].rows, vec![vec![Some("first".to_string())]]);
        assert_eq!(second[0].rows, vec![vec![Some("second".to_string())]]);
        assert!(conn.is_open());
    }

    // ---- ruling P1-2: what the next call sends, and what a normal sequence sends ----------
    //
    // The tests above show that the call after a dropped one fails and does not read the
    // dropped call's reply. The ruling also says that such a call sends nothing, that the
    // connection is closed and never used again, that the error says so, and that the bytes
    // of every normal call stay as they were. The server's side here writes nothing after the
    // drop, so the client holds no unread byte when it closes and the server sees an orderly
    // end of stream with everything the client sent before it.

    /// Everything the client sends from now on, and whether it closed the socket within two
    /// seconds (an end of stream or a reset).
    async fn rest_of_stream(server: &mut TcpStream) -> (Vec<u8>, bool) {
        let mut got = Vec::new();
        let ended = tokio::time::timeout(Duration::from_secs(2), server.read_to_end(&mut got)).await.is_ok();
        (got, ended)
    }

    /// After a call was dropped on `conn`: the next call fails as a lost conversation that says
    /// the connection is out of step and not used again; COMMIT, an extended query and close
    /// send nothing either; the client closes the socket and has sent nothing since the
    /// dropped call's command.
    async fn next_call_fails_closed_and_sends_nothing(mut conn: Conn, server: &mut TcpStream) {
        let next = tokio::time::timeout(Duration::from_secs(2), conn.simple("SELECT 'second' AS b"))
            .await
            .expect("the next call waited for a reply: it sent its command on a connection that is out of step");
        let error = match next {
            Err(e) => e,
            Ok(results) => panic!("the next call was answered: {:?}", results.iter().map(|r| (&r.rows, &r.tag)).collect::<Vec<_>>()),
        };
        assert!(matches!(error, PgError::Lost(_)), "the next call failed otherwise: {error:?}");
        assert!(error.conversation_lost());
        let said = error.to_string().to_lowercase();
        assert!(["earlier call", "previous call", "out of step"].iter().any(|w| said.contains(w)), "the error does not say the connection is out of step: {said}");
        assert!(["closed", "not use the connection again", "never used again"].iter().any(|w| said.contains(w)), "the error does not say the connection is closed: {said}");
        assert!(!conn.is_open());
        assert!(conn.query("SELECT $1::text AS c", &[Some("third")]).await.is_err(), "an extended query was answered");
        // Ruling B9 (P1A-9): Unknown only. NotSent would say "not applied", which is false when the
        // dropped call was itself a COMMIT whose outcome nobody read.
        let commit = conn.commit().await;
        assert!(matches!(commit, CommitReply::Unknown(_)), "COMMIT on a connection out of step must be Unknown: {commit:?}");
        conn.close().await;
        let (sent, ended) = rest_of_stream(server).await;
        assert!(ended, "the client did not close the connection");
        assert!(sent.is_empty(), "the client sent {} bytes after the dropped call's command: {:?}", sent.len(), String::from_utf8_lossy(&sent));
    }

    #[tokio::test]
    async fn p1_2_after_a_call_dropped_in_the_middle_of_its_reply_the_next_call_sends_nothing() {
        let (mut conn, mut server) = pair().await;
        let first = async {
            let (kind, body) = take_message(&mut server).await;
            assert_eq!((kind, body.as_slice()), (b'Q', &b"SELECT a FROM t\0"[..]));
            server.write_all(&[row_description(&["a"]), data_row(&["one"])].concat()).await.unwrap();
        };
        let (_, ()) = tokio::join!(dropped(conn.simple("SELECT a FROM t")), first);
        next_call_fails_closed_and_sends_nothing(conn, &mut server).await;
    }

    #[tokio::test]
    async fn p1_2_after_a_call_dropped_before_its_reply_the_next_call_sends_nothing() {
        // Sent, and no byte of the reply yet; an extended query this time.
        let (mut conn, mut server) = pair().await;
        let first = async {
            for kind in [b'P', b'B', b'D', b'E', b'S'] {
                assert_eq!(take_message(&mut server).await.0, kind);
            }
        };
        let (_, ()) = tokio::join!(dropped(conn.query("SELECT $1::text AS a", &[Some("first")])), first);
        next_call_fails_closed_and_sends_nothing(conn, &mut server).await;
    }

    #[tokio::test]
    async fn p1_2_after_a_commit_dropped_before_ready_for_query_the_next_call_sends_nothing() {
        // The audit's live case, one step on: COMMIT's CommandComplete was read, its
        // ReadyForQuery was not. A ROLLBACK must not be sent, nor anything else.
        let (mut conn, mut server) = pair().await;
        let first = async {
            let (kind, body) = take_message(&mut server).await;
            assert_eq!((kind, body.as_slice()), (b'Q', &b"COMMIT\0"[..]));
            server.write_all(&complete("COMMIT")).await.unwrap();
        };
        let (_, ()) = tokio::join!(dropped(conn.commit()), first);
        let rollback = tokio::time::timeout(Duration::from_secs(2), conn.execute("ROLLBACK"))
            .await
            .expect("ROLLBACK waited for a reply: it was sent on a connection that is out of step");
        assert!(matches!(rollback, Err(PgError::Lost(_))), "ROLLBACK after a dropped COMMIT: {rollback:?}");
        next_call_fails_closed_and_sends_nothing(conn, &mut server).await;
    }

    /// Reads one message the client sent and returns its bytes as they came.
    async fn take_raw(server: &mut TcpStream) -> Vec<u8> {
        let mut head = [0u8; 5];
        server.read_exact(&mut head).await.unwrap();
        let length = u32::from_be_bytes([head[1], head[2], head[3], head[4]]) as usize;
        let mut body = vec![0u8; length - 4];
        server.read_exact(&mut body).await.unwrap();
        [head.to_vec(), body].concat()
    }

    /// An extended query's five messages, written out by hand from the protocol's definition
    /// (not with the encoder the client uses): Parse with every parameter's type left to the
    /// server, Bind with one format code (text) for every parameter and none for the results,
    /// Describe of the unnamed portal, Execute with no row limit, Sync.
    fn extended_by_hand(sql: &str, params: &[Option<&str>]) -> Vec<u8> {
        let mut parse = vec![0u8];
        parse.extend_from_slice(sql.as_bytes());
        parse.push(0);
        parse.extend_from_slice(&(params.len() as i16).to_be_bytes());
        for _ in params {
            parse.extend_from_slice(&0i32.to_be_bytes());
        }
        let mut bind = vec![0u8, 0u8];
        bind.extend_from_slice(&1i16.to_be_bytes());
        bind.extend_from_slice(&0i16.to_be_bytes());
        bind.extend_from_slice(&(params.len() as i16).to_be_bytes());
        for p in params {
            match p {
                Some(text) => {
                    bind.extend_from_slice(&(text.len() as i32).to_be_bytes());
                    bind.extend_from_slice(text.as_bytes());
                }
                None => bind.extend_from_slice(&(-1i32).to_be_bytes()),
            }
        }
        bind.extend_from_slice(&0i16.to_be_bytes());
        let mut execute = vec![0u8];
        execute.extend_from_slice(&0i32.to_be_bytes());
        [message(b'P', &parse), message(b'B', &bind), message(b'D', b"P\0"), message(b'E', &execute), message(b'S', b"")].concat()
    }

    #[tokio::test]
    async fn p1_2_a_normal_sequence_sends_and_reads_exactly_what_it_did() {
        // BEGIN, two extended queries (one with a NULL parameter), a simple query, COMMIT and
        // close: every byte the client sends is compared with the protocol written out by hand,
        // and every reply is read as before. The in-flight mark adds no byte and drops none.
        let (mut conn, mut server) = pair().await;
        let row_with_null = {
            let mut body = 2i16.to_be_bytes().to_vec();
            body.extend_from_slice(&1i32.to_be_bytes());
            body.extend_from_slice(b"y");
            body.extend_from_slice(&(-1i32).to_be_bytes());
            message(b'D', &body)
        };
        let in_transaction = message(b'Z', b"T");
        let serve = async {
            let mut got = Vec::new();
            got.extend(take_raw(&mut server).await);
            server.write_all(&[complete("BEGIN"), in_transaction.clone()].concat()).await.unwrap();
            for _ in 0..5 {
                got.extend(take_raw(&mut server).await);
            }
            server
                .write_all(&[message(b'1', b""), message(b'2', b""), row_description(&["v"]), data_row(&["x"]), complete("SELECT 1"), in_transaction.clone()].concat())
                .await
                .unwrap();
            for _ in 0..5 {
                got.extend(take_raw(&mut server).await);
            }
            server
                .write_all(&[message(b'1', b""), message(b'2', b""), row_description(&["y", "n"]), row_with_null.clone(), complete("SELECT 1"), in_transaction.clone()].concat())
                .await
                .unwrap();
            got.extend(take_raw(&mut server).await);
            server.write_all(&[row_description(&["s"]), data_row(&["on"]), complete("SELECT 1"), in_transaction.clone()].concat()).await.unwrap();
            got.extend(take_raw(&mut server).await);
            server.write_all(&[complete("COMMIT"), ready()].concat()).await.unwrap();
            let (rest, ended) = rest_of_stream(&mut server).await;
            got.extend(rest);
            assert!(ended, "close did not end the connection");
            got
        };
        let calls = async {
            assert_eq!(conn.execute("BEGIN").await.unwrap(), "BEGIN");
            assert_eq!(conn.transaction_status(), b'T');
            assert!(conn.is_open());
            let one = conn.query("SELECT $1::text AS v", &[Some("x")]).await.unwrap();
            assert_eq!((one.fields.iter().map(|f| f.name.clone()).collect::<Vec<_>>(), one.rows.clone(), one.tag.clone()), (vec!["v".to_string()], vec![vec![Some("x".to_string())]], "SELECT 1".to_string()));
            assert!(conn.is_open());
            let two = conn.query("SELECT $1::text AS y, $2::text AS n", &[Some("y"), None]).await.unwrap();
            assert_eq!(two.rows, vec![vec![Some("y".to_string()), None]]);
            let three = conn.simple("SELECT current_setting('standard_conforming_strings') AS s").await.unwrap();
            assert_eq!(three[0].rows, vec![vec![Some("on".to_string())]]);
            assert!(conn.is_open());
            assert!(matches!(conn.commit().await, CommitReply::Committed));
            assert_eq!(conn.transaction_status(), b'I');
            assert!(conn.is_open(), "a connection whose COMMIT was answered whole stays open");
            conn.close().await;
        };
        let (got, ()) = tokio::join!(serve, calls);
        let expected = [
            message(b'Q', b"BEGIN\0"),
            extended_by_hand("SELECT $1::text AS v", &[Some("x")]),
            extended_by_hand("SELECT $1::text AS y, $2::text AS n", &[Some("y"), None]),
            message(b'Q', b"SELECT current_setting('standard_conforming_strings') AS s\0"),
            message(b'Q', b"COMMIT\0"),
            message(b'X', b""),
        ]
        .concat();
        assert_eq!(got, expected, "the bytes sent differ:\n got      {:?}\n expected {:?}", String::from_utf8_lossy(&got), String::from_utf8_lossy(&expected));
    }

    use super::*;

    #[test]
    fn parses_connection_strings() {
        let c = ConnInfo::parse("postgres://app_owner:p%40ss%3Aword@127.0.0.1:54321/app").unwrap();
        assert_eq!(
            (c.host.as_str(), c.port, c.user.as_str(), c.password.as_deref(), c.database.as_str()),
            ("127.0.0.1", 54321, "app_owner", Some("p@ss:word"), "app")
        );
        let c = ConnInfo::parse("postgresql://u@[::1]/db?sslmode=disable").unwrap();
        assert_eq!((c.host.as_str(), c.port, c.password), ("::1", 5432, None));
        let c = ConnInfo::parse("postgres://u:p@/db?host=/tmp&port=5433").unwrap();
        assert_eq!((c.host.as_str(), c.port), ("/tmp", 5433));
        let c = ConnInfo::parse("postgres://u:p@db.example.com").unwrap();
        assert_eq!((c.host.as_str(), c.database.as_str()), ("db.example.com", "u"));
        assert!(ConnInfo::parse("mysql://u@h/db").is_err());
        assert!(ConnInfo::parse("postgres://u@h:notaport/db").is_err());
    }

    #[test]
    fn encryption_defaults_to_full_verification_away_from_this_machine() {
        let mode = |url: &str| ConnInfo::parse(url).map(|c| c.ssl_mode);
        // This machine: no encryption unless asked.
        assert_eq!(mode("postgres://u:p@127.0.0.1/db"), Ok(SslMode::Disable));
        assert_eq!(mode("postgres://u:p@localhost/db"), Ok(SslMode::Disable));
        assert_eq!(mode("postgres://u:p@[::1]/db"), Ok(SslMode::Disable));
        assert_eq!(mode("postgres://u:p@/db?host=/var/run/postgresql"), Ok(SslMode::Disable));
        assert_eq!(mode("postgres://u:p@/db?host=/var/run/postgresql&sslmode=verify-full"), Ok(SslMode::Disable), "Postgres does not encrypt sockets");
        assert_eq!(mode("postgres://u:p@localhost/db?sslmode=prefer"), Ok(SslMode::Prefer));
        assert_eq!(mode("postgres://u:p@127.0.0.1/db?sslmode=verify-full"), Ok(SslMode::VerifyFull));
        // Another machine: full verification, and nothing else (design section 21.3).
        assert_eq!(mode("postgres://u:p@db.example.com/db"), Ok(SslMode::VerifyFull));
        assert_eq!(mode("postgres://u:p@10.0.0.5/db?sslmode=verify-full"), Ok(SslMode::VerifyFull));
        assert_eq!(mode("postgres://u:p@db.example.com/db?sslmode=verify-full&sslrootcert=/etc/ca.pem"), Ok(SslMode::VerifyFull));
        for (url, why) in [
            ("postgres://u:p@db.example.com/db?sslmode=disable", "would cross the network unencrypted"),
            ("postgres://u:p@db.example.com/db?sslmode=prefer", "turn encryption off unseen"),
            ("postgres://u:p@10.0.0.5/db?sslmode=require", "does not check that the server's certificate names 10.0.0.5"),
            ("postgres://u:p@10.0.0.5/db?sslmode=require&sslrootcert=/etc/ca.pem", "does not check that the server's certificate names 10.0.0.5"),
            ("postgres://u:p@db.example.com/db?sslmode=verify-ca&sslrootcert=/etc/ca.pem", "not that it names db.example.com"),
            ("postgres://u:p@db.example.com/db?sslmode=verify-ca", "not that it names db.example.com"),
        ] {
            let refused = mode(url).unwrap_err();
            let asked = url.split("sslmode=").nth(1).unwrap().split('&').next().unwrap();
            assert!(refused.starts_with(&format!("The connection string asks for sslmode={asked}, but ")), "{url}: {refused}");
            assert!(refused.contains(why), "{url}: {refused}");
            assert!(refused.contains("Chopmark made no connection."), "{url}: {refused}");
            assert!(refused.ends_with(&format!("only sslmode=verify-full is accepted; sslmode={asked} is not supported in this release.")), "{url}: {refused}");
            assert!(!refused.contains("--allow-unencrypted-remote-database"), "{url}: {refused}");
        }
        // This machine keeps its rule.
        assert_eq!(mode("postgres://u:p@127.0.0.1/db?sslmode=require"), Ok(SslMode::Require));
        assert_eq!(mode("postgres://u:p@localhost/db?sslmode=verify-ca&sslrootcert=/etc/ca.pem"), Ok(SslMode::VerifyCa));
        // Unknown and unsupported modes are refused everywhere.
        assert!(mode("postgres://u:p@127.0.0.1/db?sslmode=allow").unwrap_err().contains("sslmode=allow"));
        assert!(mode("postgres://u:p@127.0.0.1/db?sslmode=sometimes").unwrap_err().contains("not a mode Postgres knows"));
        let c = ConnInfo::parse("postgres://u:p@db.example.com/db?sslrootcert=/etc/ca.pem").unwrap();
        assert_eq!(c.root_cert.as_deref(), Some("/etc/ca.pem"));
    }

    #[test]
    fn demands_chopmark_cannot_meet_are_refused_not_ignored() {
        for (query, word) in [
            ("channel_binding=require", "channel_binding=require"),
            ("sslcert=/c.crt", "sslcert"),
            ("sslkey=/c.key", "sslkey"),
            ("require_auth=scram-sha-256", "require_auth"),
            ("gssencmode=require", "gssencmode"),
            ("target_session_attrs=read-write", "target_session_attrs"),
            ("options=-c%20search_path%3Dx", "options"),
            // Slice 6 (design section 18, finding 6): a name neither Chopmark nor Postgres knows is not shown.
            ("schema=public", "neither Chopmark nor Postgres knows"),
        ] {
            let error = ConnInfo::parse(&format!("postgres://u:p@127.0.0.1/db?{query}")).unwrap_err();
            assert!(error.contains(word), "{query}: {error}");
        }
        assert!(ConnInfo::parse("postgres://u:p@h1,h2/db").unwrap_err().contains("more than one host"));
        // Slice 4: application_name moved from "ignored" to "refused" (design section 16.1, "Certificates").
        for harmless in ["channel_binding=prefer", "fallback_application_name=x", "connect_timeout=10", "gssencmode=disable", "sslsni=1"] {
            assert!(ConnInfo::parse(&format!("postgres://u:p@127.0.0.1/db?{harmless}")).is_ok(), "{harmless}");
        }
    }

    #[test]
    fn options_chopmark_would_only_ignore_are_refused_and_the_ones_it_honours_are_kept() {
        // Design section 16.1: an option not honoured exactly as Postgres documents it is refused.
        for (query, word) in [
            ("application_name=x", "application_name"),
            ("keepalives_idle=5", "keepalives_idle"),
            ("keepalives_interval=5", "keepalives_interval"),
            ("keepalives_count=3", "keepalives_count"),
            ("tcp_user_timeout=100", "tcp_user_timeout"),
            ("sslcompression=1", "sslcompression"),
            ("load_balance_hosts=random", "load_balance_hosts"),
            ("client_encoding=LATIN1", "client_encoding"),
            ("client_encoding=auto", "client_encoding"),
            ("sslsni=yes", "sslsni"),
        ] {
            let error = ConnInfo::parse(&format!("postgres://u:p@127.0.0.1/db?{query}")).unwrap_err();
            assert!(error.contains(word), "{query}: {error}");
        }
        let c = ConnInfo::parse("postgres://u:p@db.example.com/db?sslsni=0&keepalives=0&connect_timeout=1&client_encoding=utf-8&sslcompression=0&load_balance_hosts=disable").unwrap();
        assert_eq!((c.sni, c.keepalives, c.connect_timeout), (false, false, Some(2)), "a timeout of 1 counts as 2, as in libpq");
        assert_eq!(ConnInfo::parse("postgres://u:p@h/db?connect_timeout=-3").unwrap().connect_timeout, Some(0));
        let d = ConnInfo::parse("postgres://u:p@h/db").unwrap();
        assert_eq!((d.sni, d.keepalives, d.connect_timeout, d.login), (true, true, None, Login::Role));
        let url = role_url(&c, "r", "p", None);
        assert!(url.ends_with("sslmode=verify-full&sslsni=0&keepalives=0&connect_timeout=2"), "{url}");
        let back = ConnInfo::parse(&url).unwrap();
        assert_eq!((back.sni, back.keepalives, back.connect_timeout), (false, false, Some(2)));
    }

    #[test]
    fn third_review_connection_strings_as_a_table() {
        // Design section 17, finding 3. Each row: the part after "postgres://u:p@", and
        // Ok(mode) when it must be accepted with that mode, or Err(words the refusal holds).
        let refused = |words: &'static str| Err::<SslMode, &str>(words);
        let cases: &[(&str, Result<SslMode, &str>)] = &[
            // Every recognised option with a value Postgres does not know.
            ("127.0.0.1/db?sslmode=sometimes", refused("not a mode Postgres knows")),
            // Slice 6 (design section 18, finding 6): no text of the connection string is shown back.
            ("127.0.0.1/db?channel_binding=always", refused("not a value Postgres knows for channel_binding")),
            ("127.0.0.1/db?gssencmode=sometimes", refused("not a value Postgres knows for gssencmode")),
            ("127.0.0.1/db?target_session_attrs=whatever", refused("not a value Postgres knows for target_session_attrs")),
            ("127.0.0.1/db?sslnegotiation=sideways", refused("not a value Postgres knows for sslnegotiation")),
            ("127.0.0.1/db?ssl_min_protocol_version=TLSv9", refused("not a value Postgres knows for ssl_min_protocol_version")),
            ("127.0.0.1/db?ssl_max_protocol_version=SSLv3", refused("not a value Postgres knows for ssl_max_protocol_version")),
            ("127.0.0.1/db?sslcertmode=sometimes", refused("not a value Postgres knows for sslcertmode")),
            ("127.0.0.1/db?sslsni=2", refused("not a value Postgres knows for sslsni")),
            ("127.0.0.1/db?sslsni=yes", refused("not a value Postgres knows for sslsni")),
            ("127.0.0.1/db?keepalives=yes", refused("keepalives to a value that is not a whole number")),
            ("127.0.0.1/db?connect_timeout=soon", refused("connect_timeout to a value that is not a whole number")),
            ("127.0.0.1/db?client_encoding=klingon", refused("client_encoding")),
            ("127.0.0.1/db?sslcompression=maybe", refused("not a value Postgres knows for sslcompression")),
            ("127.0.0.1/db?load_balance_hosts=roundrobin", refused("not a value Postgres knows for load_balance_hosts")),
            ("127.0.0.1/db?port=fifty", refused("The port in the connection string is not a number")),
            ("127.0.0.1/db?port=70000", refused("The port in the connection string is not a number")),
            ("127.0.0.1:fifty/db", refused("The port in the connection string is not a number")),
            // The values Postgres knows that Chopmark honours are accepted.
            ("127.0.0.1/db?sslcertmode=disable", Ok(SslMode::Disable)),
            ("127.0.0.1/db?sslcertmode=allow", Ok(SslMode::Disable)),
            ("127.0.0.1/db?sslsni=1&keepalives=2&gssencmode=prefer&target_session_attrs=any&sslnegotiation=postgres", Ok(SslMode::Disable)),
            // The values Postgres knows that Chopmark does not honour are refused too.
            ("127.0.0.1/db?sslcertmode=require", refused("sslcertmode=require")),
            ("127.0.0.1/db?sslnegotiation=direct", refused("sslnegotiation=direct")),
            ("127.0.0.1/db?ssl_min_protocol_version=TLSv1.3", refused("ssl_min_protocol_version")),
            // sslrootcert with no mode: the chain is verified, on this machine as elsewhere.
            ("127.0.0.1/db?sslrootcert=/etc/ca.pem", Ok(SslMode::VerifyCa)),
            ("localhost/db?sslrootcert=/etc/ca.pem", Ok(SslMode::VerifyCa)),
            ("[::1]/db?sslrootcert=/etc/ca.pem", Ok(SslMode::VerifyCa)),
            ("db.example.com/db?sslrootcert=/etc/ca.pem", Ok(SslMode::VerifyFull)),
            ("127.0.0.1/db?sslrootcert=/etc/ca.pem&sslmode=require", Ok(SslMode::Require)),
            // sslrootcert with encryption off, or with a mode that lets the server turn it off: refused.
            ("127.0.0.1/db?sslrootcert=/etc/ca.pem&sslmode=disable", refused("sslmode=disable, which turns encryption off")),
            ("127.0.0.1/db?sslrootcert=/etc/ca.pem&sslmode=prefer", refused("sslmode=prefer, which lets the server turn encryption off")),
            ("db.example.com/db?sslrootcert=/etc/ca.pem&sslmode=disable", refused("sslmode=disable, which turns encryption off")),
            // A Unix socket is never encrypted, by Postgres; the root is unused there, as in libpq.
            ("/db?host=/tmp&sslrootcert=/etc/ca.pem", Ok(SslMode::Disable)),
            // A fragment, or any #, is refused.
            ("127.0.0.1/db#frag", refused("holds a #")),
            ("127.0.0.1/db?fallback_application_name=a#b", refused("holds a #")),
            ("127.0.0.1/db#?sslmode=verify-full", refused("holds a #")),
            // Trailing text after a bracketed address, and an unbracketed IPv6 address, are refused.
            ("[::1]junk/db", refused("text after a bracketed address that is not a port")),
            ("[::1]junk:5432/db", refused("text after a bracketed address that is not a port")),
            ("::1/db", refused("must be written in brackets")),
            ("[::1]:5433/db", Ok(SslMode::Disable)),
            // A parameter given twice, or in the address and again as a parameter.
            ("127.0.0.1/db?host=db.example.com", refused("gives \"host\" twice")),
            ("127.0.0.1:5432/db?port=6543", refused("gives \"port\" twice")),
            ("127.0.0.1/db?dbname=other", refused("gives \"dbname\" twice")),
            ("127.0.0.1/db?user=other", refused("gives \"user\" twice")),
            ("127.0.0.1/db?sslmode=disable&sslmode=verify-full", refused("gives \"sslmode\" twice")),
        ];
        let mut wrong = Vec::new();
        for (rest, expected) in cases {
            let url = format!("postgres://u:p@{rest}");
            let got = ConnInfo::parse(&url).map(|c| c.ssl_mode);
            let ok = match (expected, &got) {
                (Ok(mode), Ok(m)) => mode == m,
                (Err(words), Err(e)) => e.contains(words),
                _ => false,
            };
            if !ok {
                wrong.push(format!("{url}: expected {expected:?}, got {got:?}"));
            }
        }
        assert!(wrong.is_empty(), "{} of {} cases wrong:\n{}", wrong.len(), cases.len(), wrong.join("\n"));
    }

    #[test]
    fn no_refusal_shows_any_part_of_a_password_however_the_string_is_written() {
        // Design section 18, finding 6. Each string holds the password "Zq7xWvKp/Pt9LmQr" (or its
        // halves) somewhere a mistake in writing it can put it; no refusal may show either half.
        let secret = ["Zq7xWvKp", "Pt9LmQr"];
        for url in [
            "postgresql://owner:Zq7xWvKp/Pt9LmQr@127.0.0.1:1/app",
            "postgresql://owner:Zq7xWvKp?Pt9LmQr@127.0.0.1:1/app",
            "postgresql://owner:Zq7xWvKp/Pt9LmQr@127.0.0.1/app?sslmode=disable",
            "postgresql://127.0.0.1:1/app?user=owner&password=Zq7xWvKp&Pt9LmQr=x",
            "postgresql://127.0.0.1:1/app?user=owner&password=Zq7xWvKp&Pt9LmQr=x&Pt9LmQr=y",
            "postgresql://127.0.0.1:1/app?user=owner&password=Zq7xWvKp&sslmode=Pt9LmQr",
            "postgresql://127.0.0.1:1/app?user=owner&password=Zq7xWvKp&keepalives=Pt9LmQr",
            "postgresql://127.0.0.1:1/app?user=owner&password=Zq7xWvKp&channel_binding=Pt9LmQr",
            "postgresql://127.0.0.1:1/app?user=owner&password=Zq7xWvKp&sslrootcert=system&sslmode=Pt9LmQr",
            "postgresql://owner:Zq7xWvKp@127.0.0.1:Pt9LmQr/app",
            "postgresql://owner:Zq7xWvKp@[::1]Pt9LmQr/app",
            "postgresql://Zq7xWvKp:Pt9LmQr/app",
            "postgresql://owner:Zq7xWvKp@127.0.0.1/app?Pt9LmQr",
        ] {
            let error = ConnInfo::parse(url).expect_err(url);
            for part in secret {
                assert!(!error.contains(part), "{url}: {error}");
            }
        }
        // An @ in the database name or a parameter must be written %40 (an @ in a password too).
        assert!(ConnInfo::parse("postgresql://u:p@h/db?sslrootcert=/home/a@b/ca.pem").unwrap_err().contains("%40"));
        assert!(ConnInfo::parse("postgresql://u:p@h/db?sslrootcert=/home/a%40b/ca.pem").is_ok());
        assert_eq!(ConnInfo::parse("postgresql://u:p%2Fq%3Fr@h/db").unwrap().password.as_deref(), Some("p/q?r"));
        assert_eq!(ConnInfo::parse("postgres://u:p@127.0.0.1:5433/app").unwrap().describe(), "app on 127.0.0.1:5433 as u");
        assert_eq!(ConnInfo::parse("postgres://u:p@[::1]/app").unwrap().describe(), "app on [::1]:5432 as u");
    }

    #[test]
    fn sslrootcert_system_means_verify_full_as_in_postgres_16() {
        let mode = |url: &str| ConnInfo::parse(url).map(|c| c.ssl_mode);
        assert_eq!(mode("postgres://u:p@127.0.0.1/db?sslrootcert=system"), Ok(SslMode::VerifyFull));
        assert_eq!(mode("postgres://u:p@db.example.com/db?sslrootcert=system&sslmode=verify-full"), Ok(SslMode::VerifyFull));
        for weak in ["require", "verify-ca", "disable", "prefer"] {
            let error = ConnInfo::parse(&format!("postgres://u:p@127.0.0.1/db?sslrootcert=system&sslmode={weak}")).unwrap_err();
            assert!(error.contains("sslrootcert=system") && error.contains("verify-full"), "{weak}: {error}");
        }
    }

    #[test]
    fn localhost_is_127_0_0_1_and_nothing_else_and_a_literal_address_is_itself() {
        use std::net::IpAddr;
        let v4: IpAddr = "127.0.0.1".parse().unwrap();
        assert_eq!(fixed_address("localhost"), Some(v4));
        assert_eq!(fixed_address("LocalHost"), Some(v4));
        // An empty host becomes localhost when the string is read.
        let empty = ConnInfo::parse("postgres://u:p@/db?port=5433").unwrap();
        assert_eq!(fixed_address(&empty.host), Some(v4));
        assert_eq!(fixed_address("::1"), Some("::1".parse().unwrap()));
        assert_eq!(fixed_address("127.0.0.2"), Some("127.0.0.2".parse().unwrap()));
        assert_eq!(fixed_address("db.example.com"), None);
    }

    #[test]
    fn a_scram_login_asking_for_fewer_than_4096_iterations_is_refused() {
        assert_eq!(scram_iterations(b"r=abc,s=c2FsdA==,i=4096"), Some(4096));
        assert!(scram_iterations_allowed(b"r=abc,s=c2FsdA==,i=4096").is_ok());
        assert!(scram_iterations_allowed(b"r=abc,s=c2FsdA==,i=600000").is_ok());
        let error = scram_iterations_allowed(b"r=abc,s=c2FsdA==,i=4095").unwrap_err();
        assert!(error.contains("4095 iterations") && error.contains("sent no proof"), "{error}");
        assert!(scram_iterations_allowed(b"r=abc,s=c2FsdA==,i=1").is_err());
        assert!(scram_iterations_allowed(b"r=abc,s=c2FsdA==").is_err());
        assert!(scram_iterations_allowed(b"r=abc,s=c2FsdA==,i=-5").is_err());
    }

    #[test]
    fn the_login_rules_as_a_truth_table() {
        use Login::*;
        use Method::*;
        // (whose, method, password given, local host, verified certificate) -> allowed
        let cases = [
            // The reader and the writer: SCRAM only.
            (Role, Scram, true, true, false, true),
            (Role, Scram, true, false, true, true),
            (Role, Nothing, true, true, true, false),
            (Role, Nothing, false, true, true, false),
            (Role, Cleartext, true, true, true, false),
            (Role, Md5, true, false, true, false),
            (Role, Cleartext, true, true, false, false),
            // The owner: SCRAM always.
            (Owner, Scram, true, false, false, true),
            // Cleartext or MD5 only with a password and over a verified certificate.
            (Owner, Cleartext, true, true, false, false),
            (Owner, Md5, true, false, false, false),
            (Owner, Cleartext, true, false, true, true),
            (Owner, Md5, true, true, true, true),
            (Owner, Cleartext, false, true, true, false),
            // No challenge at all: only without a password, and only on this machine.
            (Owner, Nothing, true, true, false, false),
            (Owner, Nothing, true, true, true, false),
            (Owner, Nothing, false, false, true, false),
            (Owner, Nothing, false, true, false, true),
        ];
        for (whose, method, password, local, verified, allowed) in cases {
            let result = login_allowed(whose, method, password, local, verified, "u", "h:5432");
            assert_eq!(result.is_ok(), allowed, "{whose:?} {method:?} password={password} local={local} verified={verified}: {result:?}");
        }
        assert!(login_allowed(Role, Md5, true, true, true, "chopmark_reader", "h:1").unwrap_err().contains("SCRAM-SHA-256"));
        assert!(login_allowed(Owner, Nothing, true, true, false, "o", "h:1").unwrap_err().contains("without asking for a password"));
        assert!(login_allowed(Owner, Cleartext, true, true, false, "o", "h:1").unwrap_err().contains("verify-ca or verify-full"));
    }

    #[test]
    fn every_cell_counts_at_least_its_overhead() {
        // Design section 16.1: an empty cell is not free.
        assert_eq!(row_size(&vec![Some(String::new()); 100]), 200);
        assert_eq!(row_size(&[None, Some("ab".into())]), 8);
        // Never more than the JSON of the cells (["","ab"] without the commas and brackets).
        let cells = vec![Some(String::new()), Some("x\"y".into()), None];
        assert!(row_size(&cells) <= serde_json::to_string(&cells).unwrap().len() as u64);
    }

    #[test]
    fn role_strings_keep_only_where_and_how_to_connect() {
        // Finding 11: the owner's credentials, given as parameters, are not carried over.
        // (Slice 4 refuses application_name, so the other parameter here is fallback_application_name.)
        let owner = ConnInfo::parse("postgres://127.0.0.1:5432/app?user=owner&password=secret&fallback_application_name=x").unwrap();
        let url = role_url(&owner, "chopmark_reader", "abc-_DEF", None);
        assert_eq!(url, "postgresql://chopmark_reader:abc-_DEF@127.0.0.1:5432/app?sslmode=disable");
        assert!(!url.contains("secret") && !url.contains("owner"));
        let remote = ConnInfo::parse("postgres://o:s@db.example.com:6543/my%20db?sslmode=verify-full&sslrootcert=/etc/root.pem").unwrap();
        let url = role_url(&remote, "r", "p w", Some("/etc/root.pem"));
        assert_eq!(url, "postgresql://r:p%20w@db.example.com:6543/my%20db?sslmode=verify-full&sslrootcert=%2Fetc%2Froot.pem");
        let back = ConnInfo::parse(&url).unwrap();
        assert_eq!(
            (back.host.as_str(), back.port, back.user.as_str(), back.password.as_deref(), back.database.as_str(), back.ssl_mode, back.root_cert.as_deref()),
            ("db.example.com", 6543, "r", Some("p w"), "my db", SslMode::VerifyFull, Some("/etc/root.pem"))
        );
        let socket = ConnInfo::parse("postgres://o:s@/app?host=/tmp&port=5433").unwrap();
        let back = ConnInfo::parse(&role_url(&socket, "r", "p", None)).unwrap();
        assert_eq!((back.host.as_str(), back.port, back.database.as_str()), ("/tmp", 5433, "app"));
        let v6 = ConnInfo::parse("postgres://o:s@[::1]:5433/app").unwrap();
        assert_eq!(role_url(&v6, "r", "p", None), "postgresql://r:p@[::1]:5433/app?sslmode=disable");
    }

    #[test]
    fn cells_are_utf8_text_or_null_and_nothing_else() {
        // A DataRow body: 3 columns: 't', NULL, 'x  ' (char(3) keeps its padding).
        let mut raw = BytesMut::new();
        raw.extend_from_slice(b"D");
        let body: Vec<u8> = [&3u16.to_be_bytes()[..], &1i32.to_be_bytes(), b"t", &(-1i32).to_be_bytes(), &3i32.to_be_bytes(), b"x  "].concat();
        raw.extend_from_slice(&((body.len() + 4) as i32).to_be_bytes());
        raw.extend_from_slice(&body);
        let Some(Message::DataRow(row)) = Message::parse(&mut raw).unwrap() else { panic!("not a data row") };
        assert_eq!(cells_of(&row).unwrap(), vec![Some("t".to_string()), None, Some("x  ".to_string())]);
        assert!(text_cell(&[0xff, 0xfe]).is_err());
        assert_eq!(text_cell("Zürich 東京 😀".as_bytes()).unwrap(), "Zürich 東京 😀");
    }

    #[test]
    fn only_a_plain_reply_to_commit_decides_its_outcome() {
        // Design section 18, finding 4.
        use CommitEvent::*;
        let error = |severity: &str, code: &str| Error(DbError { severity: severity.into(), code: code.into(), message: "m".into(), detail: None });
        let complete = |tag: &str| Complete(tag.into());
        assert_eq!(judge_commit_reply(&[complete("COMMIT"), Ready(b'I')]), CommitReply::Committed);
        assert!(matches!(judge_commit_reply(&[complete("ROLLBACK"), Ready(b'I')]), CommitReply::RolledBack(_)));
        assert!(matches!(judge_commit_reply(&[error("ERROR", "40001"), Ready(b'I')]), CommitReply::RolledBack(why) if why.contains("SQLSTATE 40001")));
        for unclear in [
            vec![complete("COMMIT"), error("ERROR", "XX000"), Ready(b'I')],
            vec![error("ERROR", "XX000"), complete("COMMIT"), Ready(b'I')],
            vec![complete("COMMIT"), Other("a data row".into()), Ready(b'I')],
            vec![complete("COMMIT"), Ready(b'T')],
            vec![complete("COMMIT"), Ready(b'E')],
            vec![error("ERROR", "XX000"), Ready(b'E')],
            vec![error("FATAL", "57P01"), Ready(b'I')],
            vec![error("ERROR", "08006"), Ready(b'I')],
            vec![error("ERROR", ""), Ready(b'I')],
            vec![complete("COMMIT"), complete("COMMIT"), Ready(b'I')],
            vec![complete("SELECT 1"), Ready(b'I')],
            vec![Ready(b'I')],
            vec![complete("COMMIT")],
            vec![],
        ] {
            assert!(matches!(judge_commit_reply(&unclear), CommitReply::Unknown(_)), "{unclear:?}");
        }
    }

    #[test]
    fn classifies_lost_conversations() {
        let db = |severity: &str, code: &str| PgError::Db(DbError { severity: severity.into(), code: code.into(), message: "m".into(), detail: None });
        assert!(!db("ERROR", "23505").conversation_lost());
        assert!(db("FATAL", "XX000").conversation_lost());
        assert!(db("ERROR", "08006").conversation_lost());
        assert!(db("FATAL", "57P01").conversation_lost());
        assert!(PgError::Lost("x".into()).conversation_lost());
        assert!(!PgError::Refused("x".into()).conversation_lost());
        assert_eq!(
            PgError::Db(DbError {
                severity: "ERROR".into(),
                code: "23505".into(),
                message: "duplicate key".into(),
                detail: Some("Key (a)=(1) exists.".into()),
            })
            .to_string(),
            "duplicate key Key (a)=(1) exists. (SQLSTATE 23505)"
        );
    }
}

#[cfg(test)]
mod version_tests {
    // Rulings C2 and C4 of round P3.
    use super::*;

    #[test]
    fn c2_a_version_text_names_its_major_version_or_none() {
        assert_eq!(major_of("16.15 (Homebrew)"), Some(16));
        assert_eq!(major_of("14.12"), Some(14));
        assert_eq!(major_of("9.6.3"), Some(9));
        assert_eq!(major_of("18beta1"), Some(18));
        assert_eq!(major_of(""), None);
        assert_eq!(major_of("PgBouncer"), None);
        // Ruling F6 of round P3: white space around the text is left out, as a sentence shows it.
        assert_eq!(major_of(" 16"), Some(16));
        assert_eq!(major_of("\u{1}16"), None);
        assert_eq!(shown_version("16.15 (Homebrew)"), "16.15");
        // A character that is not printable ASCII is a token, never dropped: what is shown starts
        // with the digits major_of read.
        assert_eq!(shown_version("1\u{1b}[2J6"), "1<U+001B>[2J6");
        assert_eq!(shown_version("\u{1}15.20"), "<U+0001>15.20");
        assert_eq!(shown_version(&"9".repeat(100)).len(), 32);
        // Unknown, a check asks as the newest version: no part is left out.
        assert!(NEWEST_MAJOR > 100);
    }

    #[test]
    fn c2_at_init_and_serve_start_the_login_and_server_version_num_must_agree() {
        assert_eq!(version_disagreement(Some("16.15 (Homebrew)"), 160015), None);
        assert_eq!(version_disagreement(Some("15.8"), 150020), None, "the minor version does not count");
        assert_eq!(
            version_disagreement(Some("14.12"), 160015).as_deref(),
            Some("The server named Postgres 14.12 at login, but its server_version_num is 160015 (Postgres 16).")
        );
        assert_eq!(
            version_disagreement(None, 150020).as_deref(),
            Some("The server named no version at login, but its server_version_num is 150020 (Postgres 15).")
        );
        assert_eq!(
            version_disagreement(Some("pooled"), 160015).as_deref(),
            Some("The server gave \"pooled\" as its version at login, which names none, but its server_version_num is 160015 (Postgres 16).")
        );
        // An unreadable server_version_num is said apart, by VERSION_UNREAD.
        assert_eq!(version_disagreement(Some("16.15"), 0), None);
        assert_eq!(VERSION_UNREAD, "Chopmark could not read the server's version.");
    }

    #[test]
    fn c2_a_later_session_of_serve_must_name_the_version_serve_start_found() {
        assert_eq!(later_session_disagreement(Some("16.4"), 16), None);
        let stale = later_session_disagreement(Some("14.12"), 16).unwrap();
        assert!(stale.starts_with("The server named Postgres 14.12 at login, but serve found Postgres 16 when it started."), "{stale}");
        assert!(stale.ends_with("so it refused this session"), "{stale}");
        assert!(later_session_disagreement(None, 15).unwrap().starts_with("The server named no version at login, but serve found Postgres 15"));
        assert!(later_session_disagreement(Some("x.y"), 15).is_some());
        // Outside serve no session carries a version to name.
        assert!(ConnInfo::parse("postgresql://u@127.0.0.1:1/db?sslmode=disable").unwrap().serve.is_none());
    }

    #[test]
    fn c4_a_refused_login_makes_one_line_for_the_log_and_nothing_else_does() {
        let db = |code: &str, message: &str| PgError::Db(DbError { severity: "FATAL".into(), code: code.into(), message: message.into(), detail: None });
        assert_eq!(
            refused_login_line("pw_writer", &db("28P01", "password authentication failed for user \"pw_writer\"")).as_deref(),
            Some("chopmark: the server refused a login as pw_writer: password authentication failed for user \"pw_writer\" (SQLSTATE 28P01)")
        );
        assert!(refused_login_line("r", &db("28000", "role \"r\" is not permitted to log in")).is_some());
        assert!(refused_login_line("r", &db("53300", "too many connections for role \"r\"")).is_some());
        assert!(refused_login_line("r", &db("57P03", "the database system is starting up")).is_none());
        assert!(refused_login_line("r", &PgError::Lost("Could not connect".into())).is_none());
        // A line holds no control character, whatever the server said.
        let line = refused_login_line("r", &db("28P01", "bad\n\u{1b}[2Jline")).unwrap();
        assert!(!line.chars().any(char::is_control), "{line:?}");
    }

    /// Whether a sentence shows the login version as one that names `major` and still says that
    /// it differs: the contradiction ruling F6 of round P3 removes.
    fn contradicts(text: &str, major: u32) -> bool {
        let Some(at) = text.find("named Postgres ") else { return false };
        let shown = &text[at + "named Postgres ".len()..];
        major_of(shown) == Some(major) && text.contains(" but ")
    }

    #[test]
    fn f6_a_version_text_is_trimmed_and_filtered_so_its_sentence_cannot_contradict_itself() {
        // A leading space: read as the server's own version, so no refusal at all.
        assert_eq!(version_disagreement(Some(" 15.20"), 150020), None);
        assert_eq!(later_session_disagreement(Some(" 15.20"), 15), None);
        // A control character first: refused, and shown with its token, as a version that names none.
        let said = version_disagreement(Some("\u{1}15.20"), 150020).unwrap();
        assert_eq!(said, "The server gave \"<U+0001>15.20\" as its version at login, which names none, but its server_version_num is 150020 (Postgres 15).");
        assert!(!said.chars().any(char::is_control) && !contradicts(&said, 15), "{said}");
        let later = later_session_disagreement(Some("\u{1}15.20"), 15).unwrap();
        assert!(later.starts_with("The server gave \"<U+0001>15.20\" as its version at login, which names none, but serve found Postgres 15"), "{later}");
        // A character inside: the digits before it are the major version, and they are what is shown first.
        for login in ["1\u{1}6.1", "16\u{200B}.1", "\u{200B}16.1", "\t16.1\u{1}", "1\u{1b}[2J6"] {
            for num in [160001_u32, 10001] {
                if let Some(said) = version_disagreement(Some(login), num) {
                    assert!(!contradicts(&said, num / 10000) && !said.chars().any(|c| c.is_control() || crate::page::is_unseen(c)), "{login:?} {num}: {said}");
                }
            }
        }
    }

    #[test]
    fn f1_a_session_refused_for_its_version_is_logged_once_and_the_page_gets_the_same_words() {
        let note = version_changed_note(Some("14.12 (Homebrew)"), 15);
        assert_eq!(
            note,
            "The server named Postgres 14.12 at login, but serve found Postgres 15 when it started, so serve refuses each session whose login does not name Postgres 15. Stop serve and start it again: it reads the server's version again when it starts. If serve then does not start, something between Chopmark and the server, such as a pooler or proxy, may hide or change the server's version."
        );
        // Ruling K1 of round P3: each such session, not every session.
        assert!(!note.contains("every session"));
        assert!(version_changed_note(None, 16).starts_with("The server named no version at login, but serve found Postgres 16 when it started, so serve refuses each session whose login does not name Postgres 16."));
        let sessions = ServeSessions::default();
        let why = later_session_disagreement(Some("14.12"), 15).unwrap();
        let refused = PgError::Refused(why.clone());
        assert_eq!(sessions.version_note_for(&refused), None, "nothing refused yet");
        let server = version_changed_server(Some("14.12 (Homebrew)"), 15);
        assert_eq!(server, "Postgres 14.12 at login now; Postgres 15 when serve started");
        assert_eq!(version_changed_server(None, 16), "No version at login now; Postgres 16 when serve started");
        sessions.refused_for_version(&why, &note, &server);
        assert_eq!(sessions.version_note_for(&refused), Some(crate::engine::SessionsRefused { note: note.clone(), server: server.clone() }));
        // Another failure is not the version's.
        assert_eq!(sessions.version_note_for(&PgError::Refused("Could not encode the startup message".into())), None);
        assert_eq!(sessions.version_note_for(&PgError::Lost(why.clone())), None);
        // A session that names the version serve start found ends it.
        sessions.version_agreed();
        assert_eq!(sessions.version_note_for(&refused), None);
    }

    #[test]
    fn r25_the_refused_server_fact_names_the_version_serve_start_read() {
        // Ruling R25 of the owner's decisions (B19's own test): the version serve itself read at
        // its start, as the banner names it, in full when it is of the major version serve found.
        assert_eq!(version_changed_server_found(Some("14.12 (Homebrew)"), 16, Some("16.15 (Homebrew)")), "Postgres 14.12 at login now; Postgres 16.15 when serve started");
        // Of another major version than serve found, or not read: the major alone, as before.
        assert_eq!(version_changed_server_found(Some("14.12"), 15, Some("16.15")), "Postgres 14.12 at login now; Postgres 15 when serve started");
        assert_eq!(version_changed_server_found(Some("14.12"), 15, None), version_changed_server(Some("14.12"), 15));
        assert_eq!(version_changed_server_found(None, 16, Some("16.4")), "No version at login now; Postgres 16.4 when serve started");
    }
}
