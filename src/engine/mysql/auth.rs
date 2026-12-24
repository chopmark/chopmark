// The MySQL login (PLAN 6.4, 6.11): Handshake v10, SSLRequest,
// HandshakeResponse41, and caching_sha2_password as a strict state machine.
//
// What is sent, and when:
//   - Nothing at all before the channel is proven: TLS verified as the address
//     asks, or a Unix socket whose peer runs as the recorded user. A `Login`
//     takes the `Channel` that says which, and wire.rs makes one only after the
//     check passed. The SSLRequest (capabilities only) is the one packet sent
//     before TLS.
//   - In the handshake response: the caching_sha2_password scramble,
//     XOR(SHA256(password), SHA256(SHA256(SHA256(password)) || nonce)), never
//     the password; one zero byte when there is no password (as MySQL's own
//     client sends).
//   - The password itself, followed by a NUL, only when the server answers
//     "perform full authentication" (AuthMoreData 0x04). The channel is always
//     proven by then. The RSA public key is never asked for (0x02 is never
//     sent): a server that is not MySQL would hand over its own.
//
// What no MySQL login proves (audit M1-9): anything about the server. A server
// that knows no password can answer the scramble with "fast authentication
// succeeded" (0x01 0x03) and OK, and the client logs in; the nonce crosses
// before any proof on every channel, so anyone on the path can change it and
// force a full login; and the scramble lets whoever receives it guess the
// password offline at three SHA-256 per guess (Chopmark's own accounts have 32
// random bytes, so only the owner's password at init is exposed to guessing).
// Only the channel check (TLS verified, or the socket's peer user) protects the
// password, as in MySQL's own client.
//
// Refused, with nothing more sent: a switch to any plugin but
// caching_sha2_password (mysql_clear_password would ask for the password in
// clear, mysql_native_password is a SHA-1 scheme MySQL itself has removed), a
// second switch, a public key offered, a second authentication factor
// (MULTI_FACTOR_AUTHENTICATION), any packet out of place, and an OK that comes
// straight after a scramble for a password, which MySQL never sends. That last
// refusal proves nothing about the server either: it stops only a server that
// skips one step.
//
// Not caught here: a server started with --skip-grant-tables. MySQL 26.10 then
// asks for full authentication and accepts any password (checked live), so the
// password crosses the proven channel to the real server process, which lets
// anyone in. Its CURRENT_USER() is then not the account (from memory, not
// checked: "skip-grants user@skip-grants host"), so the adapter's check that
// CURRENT_USER() is exactly its account (PLAN 6.2 row 38) is what refuses it.

use super::url::{Secret, wipe};
use super::wire::{OkPacket, Reader, ServerError, parse_err, parse_ok, printable};
use sha2::{Digest, Sha256};

/// Capability flags (MySQL's include/mysql_com.h).
pub mod caps {
    pub const LONG_PASSWORD: u32 = 1;
    pub const FOUND_ROWS: u32 = 1 << 1;
    pub const LONG_FLAG: u32 = 1 << 2;
    pub const CONNECT_WITH_DB: u32 = 1 << 3;
    pub const NO_SCHEMA: u32 = 1 << 4;
    pub const COMPRESS: u32 = 1 << 5;
    pub const ODBC: u32 = 1 << 6;
    pub const LOCAL_FILES: u32 = 1 << 7;
    pub const IGNORE_SPACE: u32 = 1 << 8;
    pub const PROTOCOL_41: u32 = 1 << 9;
    pub const INTERACTIVE: u32 = 1 << 10;
    pub const SSL: u32 = 1 << 11;
    pub const IGNORE_SIGPIPE: u32 = 1 << 12;
    pub const TRANSACTIONS: u32 = 1 << 13;
    pub const RESERVED: u32 = 1 << 14;
    pub const SECURE_CONNECTION: u32 = 1 << 15;
    pub const MULTI_STATEMENTS: u32 = 1 << 16;
    pub const MULTI_RESULTS: u32 = 1 << 17;
    pub const PS_MULTI_RESULTS: u32 = 1 << 18;
    pub const PLUGIN_AUTH: u32 = 1 << 19;
    pub const CONNECT_ATTRS: u32 = 1 << 20;
    pub const PLUGIN_AUTH_LENENC_CLIENT_DATA: u32 = 1 << 21;
    pub const CAN_HANDLE_EXPIRED_PASSWORDS: u32 = 1 << 22;
    pub const SESSION_TRACK: u32 = 1 << 23;
    pub const DEPRECATE_EOF: u32 = 1 << 24;
    pub const OPTIONAL_RESULTSET_METADATA: u32 = 1 << 25;
    pub const ZSTD_COMPRESSION_ALGORITHM: u32 = 1 << 26;
    pub const QUERY_ATTRIBUTES: u32 = 1 << 27;
    pub const MULTI_FACTOR_AUTHENTICATION: u32 = 1 << 28;
    pub const CAPABILITY_EXTENSION: u32 = 1 << 29;
    pub const SSL_VERIFY_SERVER_CERT: u32 = 1 << 30;
    pub const REMEMBER_OPTIONS: u32 = 1 << 31;

    /// What Chopmark always asks for. CLIENT_FOUND_ROWS makes an UPDATE report the rows it
    /// matched, which the adapter's "exactly 1" check relies on (PLAN 6.9).
    pub const ALWAYS: u32 = FOUND_ROWS | LONG_FLAG | PROTOCOL_41 | TRANSACTIONS | SECURE_CONNECTION | PLUGIN_AUTH | DEPRECATE_EOF;

    /// What Chopmark never asks for: each would let the server do something the client
    /// does not handle (read a local file, run several statements, send several results,
    /// compress, add session-state data, skip metadata, take query attributes, ask for a
    /// second factor, log in with an expired password) or change how SQL is parsed
    /// (IGNORE_SPACE).
    pub const NEVER: u32 = NO_SCHEMA
        | COMPRESS
        | ODBC
        | LOCAL_FILES
        | IGNORE_SPACE
        | INTERACTIVE
        | MULTI_STATEMENTS
        | MULTI_RESULTS
        | PS_MULTI_RESULTS
        | CONNECT_ATTRS
        | PLUGIN_AUTH_LENENC_CLIENT_DATA
        | CAN_HANDLE_EXPIRED_PASSWORDS
        | SESSION_TRACK
        | OPTIONAL_RESULTSET_METADATA
        | ZSTD_COMPRESSION_ALGORITHM
        | QUERY_ATTRIBUTES
        | MULTI_FACTOR_AUTHENTICATION
        | CAPABILITY_EXTENSION
        | SSL_VERIFY_SERVER_CERT
        | REMEMBER_OPTIONS;
}

/// The only authentication plugin Chopmark speaks.
pub const CACHING_SHA2_PASSWORD: &str = "caching_sha2_password";
/// utf8mb4_0900_ai_ci, the collation id sent in the handshake response (one byte only;
/// the adapter fixes the session's character sets and collation with SET afterwards).
pub const HANDSHAKE_COLLATION: u8 = 255;
/// The length of the server's nonce for caching_sha2_password.
pub const NONCE_LEN: usize = 20;
/// The longest packet accepted during the login (a handshake is under 200 bytes).
pub const MAX_LOGIN_PACKET: usize = 64 * 1024;
/// The most Chopmark offers as its max_packet_size.
pub const MAX_OFFERED_PACKET: u32 = 1 << 30;

/// AuthMoreData answers of caching_sha2_password.
const FAST_AUTH_SUCCESS: u8 = 0x03;
const PERFORM_FULL_AUTHENTICATION: u8 = 0x04;

/// The server's first packet.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Handshake {
    pub server_version: Vec<u8>,
    /// The connection id (MySQL's thread id), low 32 bits.
    pub connection_id: u32,
    pub nonce: [u8; NONCE_LEN],
    pub capabilities: u32,
    pub collation: u8,
    pub status: u16,
    pub plugin: Vec<u8>,
}

impl Handshake {
    /// The server version as text, made printable.
    pub fn version(&self) -> String {
        printable(&self.server_version, 200)
    }
}

/// Reads Protocol::HandshakeV10 strictly. A packet starting with 0xFF is an ERR and is
/// handled by the caller before this.
pub fn parse_handshake(p: &[u8]) -> Result<Handshake, String> {
    let mut r = Reader::new(p);
    let protocol = r.u8()?;
    if protocol != 10 {
        return Err(format!("the server's first packet is not a protocol 10 handshake (it starts with byte {protocol})"));
    }
    let server_version = r.nul_terminated()?.to_vec();
    let connection_id = r.u32()?;
    let part1 = r.take(8)?;
    if r.u8()? != 0 {
        return Err("the handshake's filler byte is not 0".into());
    }
    let low = r.u16()? as u32;
    let collation = r.u8()?;
    let status = r.u16()?;
    let high = r.u16()? as u32;
    let capabilities = low | (high << 16);
    let data_len = r.u8()? as usize;
    // Ten reserved bytes: zeros in MySQL. They are not interpreted.
    r.take(10)?;
    for (flag, name) in
        [(caps::PROTOCOL_41, "CLIENT_PROTOCOL_41"), (caps::SECURE_CONNECTION, "CLIENT_SECURE_CONNECTION"), (caps::PLUGIN_AUTH, "CLIENT_PLUGIN_AUTH")]
    {
        if capabilities & flag == 0 {
            return Err(format!("the server does not offer {name}, which every MySQL server Chopmark supports offers"));
        }
    }
    // auth-plugin-data-part-2 is MAX(13, auth_plugin_data_len - 8) bytes; for
    // caching_sha2_password the whole is a 20-byte nonce and a terminating NUL (21).
    if data_len != NONCE_LEN + 1 {
        return Err(format!("the handshake's nonce is {data_len} bytes long with its terminator; caching_sha2_password uses {}", NONCE_LEN + 1));
    }
    let part2 = r.take(13)?;
    if part2[12] != 0 {
        return Err("the handshake's nonce is not terminated".into());
    }
    let plugin = r.nul_terminated()?.to_vec();
    if !r.is_done() {
        return Err(format!("the handshake has {} bytes after its last field", r.left()));
    }
    let mut nonce = [0u8; NONCE_LEN];
    nonce[..8].copy_from_slice(part1);
    nonce[8..].copy_from_slice(&part2[..12]);
    Ok(Handshake { server_version, connection_id, nonce, capabilities, collation, status, plugin })
}

/// The capabilities Chopmark asks for, given what the server offers. Refused when the
/// server lacks one Chopmark needs (TLS when TLS was asked for among them).
pub fn client_flags(server: u32, tls: bool, with_database: bool) -> Result<u32, String> {
    let mut flags = caps::ALWAYS;
    if tls {
        flags |= caps::SSL;
    }
    if with_database {
        flags |= caps::CONNECT_WITH_DB;
    }
    let missing = flags & !server;
    if missing & caps::SSL != 0 {
        return Err("The server does not offer TLS (its handshake lacks CLIENT_SSL), and the address asks for a TLS connection. Chopmark does not fall back to an unencrypted one: it sent nothing and closed the connection. Turn TLS on in the server, or connect over its Unix socket.".into());
    }
    if missing != 0 {
        let names: Vec<&str> = [
            (caps::FOUND_ROWS, "CLIENT_FOUND_ROWS"),
            (caps::LONG_FLAG, "CLIENT_LONG_FLAG"),
            (caps::PROTOCOL_41, "CLIENT_PROTOCOL_41"),
            (caps::TRANSACTIONS, "CLIENT_TRANSACTIONS"),
            (caps::SECURE_CONNECTION, "CLIENT_SECURE_CONNECTION"),
            (caps::PLUGIN_AUTH, "CLIENT_PLUGIN_AUTH"),
            (caps::DEPRECATE_EOF, "CLIENT_DEPRECATE_EOF"),
            (caps::CONNECT_WITH_DB, "CLIENT_CONNECT_WITH_DB"),
        ]
        .iter()
        .filter(|(f, _)| missing & f != 0)
        .map(|(_, n)| *n)
        .collect();
        return Err(format!(
            "The server does not offer {}, which Chopmark needs (MySQL 8.0 and later offer them all). Chopmark sent nothing and closed the connection.",
            names.join(", ")
        ));
    }
    debug_assert_eq!(flags & caps::NEVER, 0);
    Ok(flags)
}

/// Protocol::SSLRequest: the first 32 bytes of a HandshakeResponse41, with CLIENT_SSL.
pub fn ssl_request(flags: u32, max_packet: u32) -> Vec<u8> {
    let mut p = Vec::with_capacity(32);
    p.extend_from_slice(&flags.to_le_bytes());
    p.extend_from_slice(&max_packet.min(MAX_OFFERED_PACKET).to_le_bytes());
    p.push(HANDSHAKE_COLLATION);
    p.extend_from_slice(&[0u8; 23]);
    p
}

/// Protocol::HandshakeResponse41, naming caching_sha2_password.
pub fn handshake_response(flags: u32, max_packet: u32, user: &str, auth: &[u8], database: Option<&str>) -> Result<Vec<u8>, String> {
    if user.as_bytes().contains(&0) || database.is_some_and(|d| d.as_bytes().contains(&0)) {
        return Err("a user or database name holds a NUL character".into());
    }
    if auth.len() > 255 {
        return Err("the authentication data is longer than 255 bytes".into());
    }
    let mut p = ssl_request(flags, max_packet);
    p.extend_from_slice(user.as_bytes());
    p.push(0);
    p.push(auth.len() as u8);
    p.extend_from_slice(auth);
    if flags & caps::CONNECT_WITH_DB != 0 {
        p.extend_from_slice(database.unwrap_or("").as_bytes());
        p.push(0);
    }
    p.extend_from_slice(CACHING_SHA2_PASSWORD.as_bytes());
    p.push(0);
    Ok(p)
}

/// caching_sha2_password's scramble:
/// XOR(SHA256(password), SHA256(SHA256(SHA256(password)) || nonce)).
pub fn scramble(password: &[u8], nonce: &[u8; NONCE_LEN]) -> [u8; 32] {
    let mut stage1 = [0u8; 32];
    stage1.copy_from_slice(Sha256::digest(password).as_slice());
    let mut stage2 = [0u8; 32];
    stage2.copy_from_slice(Sha256::digest(stage1).as_slice());
    let mut h = Sha256::new();
    h.update(stage2);
    h.update(nonce);
    let mut out = [0u8; 32];
    out.copy_from_slice(h.finalize().as_slice());
    for (o, s) in out.iter_mut().zip(stage1.iter()) {
        *o ^= s;
    }
    wipe(&mut stage1);
    wipe(&mut stage2);
    out
}

/// What made the channel safe for the password (PLAN 6.4). wire.rs makes one only after
/// the check it names has passed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Channel {
    /// TLS, the certificate verified as the address asked (VERIFY_CA or VERIFY_IDENTITY).
    VerifiedTls,
    /// A Unix socket whose peer runs as the recorded user id.
    CheckedSocket,
}

/// What to do after a packet of the login.
#[derive(Debug, PartialEq, Eq)]
pub enum Step {
    /// Send this payload (a scramble or the empty-password byte; never the password).
    Send(Vec<u8>),
    /// Send this payload, which is the password and a NUL, in clear over the proven
    /// channel; wipe it once written.
    SendPassword(Secret),
    /// Read the next packet.
    Read,
    /// The login succeeded.
    Done(OkPacket),
}

#[derive(Debug, PartialEq, Eq)]
pub enum LoginError {
    /// The server refused the login (an ERR packet).
    Server(ServerError),
    /// Chopmark refused what the server asked or sent; nothing more is sent.
    Refused(String),
}

/// Which way the login went: useful to tests and to messages.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LoginPath {
    /// The account has no password: one zero byte, then OK.
    NoPassword,
    /// The scramble matched the server's cache (AuthMoreData 0x03).
    FastAuth,
    /// The server asked for the password itself (AuthMoreData 0x04) and got it over the proven channel.
    FullAuth,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum State {
    Start,
    AwaitReply { switched: bool },
    AwaitOkAfterFastAuth,
    AwaitOkAfterPassword,
    Finished,
}

/// The login's state machine. It does no input or output: wire.rs sends what it says.
pub struct Login<'a> {
    user: &'a str,
    password: Option<&'a Secret>,
    channel: Channel,
    state: State,
    path: Option<LoginPath>,
}

impl<'a> Login<'a> {
    pub fn new(user: &'a str, password: Option<&'a Secret>, channel: Channel) -> Login<'a> {
        Login { user, password: password.filter(|p| !p.is_empty()), channel, state: State::Start, path: None }
    }

    /// Which way the login went, once it is done.
    pub fn path(&self) -> Option<LoginPath> {
        self.path
    }

    /// The authentication data for the handshake response: the scramble of the
    /// handshake's nonce, or one zero byte without a password.
    pub fn first(&mut self, handshake: &Handshake) -> Result<Vec<u8>, LoginError> {
        if self.state != State::Start {
            return Err(LoginError::Refused("the login was started twice".into()));
        }
        self.state = State::AwaitReply { switched: false };
        Ok(self.auth_data(&handshake.nonce))
    }

    fn auth_data(&self, nonce: &[u8; NONCE_LEN]) -> Vec<u8> {
        match self.password {
            Some(p) => scramble(p.expose(), nonce).to_vec(),
            None => vec![0],
        }
    }

    fn refuse(&mut self, why: String) -> Result<Step, LoginError> {
        self.state = State::Finished;
        Err(LoginError::Refused(why))
    }

    /// The next step, given the server's next packet.
    pub fn next(&mut self, p: &[u8]) -> Result<Step, LoginError> {
        let user = crate::term::value(self.user);
        let Some(&first) = p.first() else {
            return self.refuse("The server sent an empty packet during the login. Chopmark closed the connection.".into());
        };
        if first == 0xFF {
            self.state = State::Finished;
            return match parse_err(p, false) {
                Ok(e) => Err(LoginError::Server(e)),
                Err(why) => Err(LoginError::Refused(format!("The server sent a garbled error during the login ({why}). Chopmark closed the connection."))),
            };
        }
        match self.state {
            State::Start | State::Finished => self.refuse("The server sent a login packet when none was expected. Chopmark closed the connection.".into()),
            State::AwaitReply { switched } => match first {
                0x00 => {
                    if self.password.is_some() {
                        return self.refuse(format!(
                            "The server let {user} in without checking the password: it answered the caching_sha2_password scramble with OK, which MySQL never does (a server that sends the usual step first would not be caught, so this proves nothing about the server either way). Chopmark closed the connection without sending anything more."
                        ));
                    }
                    self.done(p)
                }
                0xFE => self.switch(p, switched),
                0x01 => {
                    let data = &p[1..];
                    if data == [FAST_AUTH_SUCCESS] {
                        self.state = State::AwaitOkAfterFastAuth;
                        Ok(Step::Read)
                    } else if data == [PERFORM_FULL_AUTHENTICATION] {
                        let Some(password) = self.password else {
                            return self.refuse(format!("The server asks for the password of {user} in full, but the address gives none. Chopmark closed the connection."));
                        };
                        // The channel is proven (a Login cannot exist without one); the
                        // match keeps that visible here, where the password leaves.
                        match self.channel {
                            Channel::VerifiedTls | Channel::CheckedSocket => {}
                        }
                        let mut payload = Vec::with_capacity(password.expose().len() + 1);
                        payload.extend_from_slice(password.expose());
                        payload.push(0);
                        self.state = State::AwaitOkAfterPassword;
                        Ok(Step::SendPassword(Secret::new(payload)))
                    } else if data.starts_with(b"-----BEGIN") {
                        self.refuse("The server offered an RSA public key to encrypt the password with. Chopmark never uses one (a server that is not MySQL would offer its own); it sends the password only over verified TLS or a checked Unix socket. It closed the connection without sending the password.".into())
                    } else {
                        self.refuse("The server sent caching_sha2_password data Chopmark does not know. Chopmark closed the connection without sending anything more.".into())
                    }
                }
                0x02 => self.refuse("The server asks for a second authentication factor. Chopmark's accounts log in with caching_sha2_password alone; it closed the connection without sending anything more.".into()),
                _ => self.refuse("The server sent a packet Chopmark did not expect during the login. Chopmark closed the connection.".into()),
            },
            State::AwaitOkAfterFastAuth | State::AwaitOkAfterPassword => match first {
                0x00 => self.done(p),
                _ => self.refuse("The server sent a packet Chopmark did not expect at the end of the login. Chopmark closed the connection.".into()),
            },
        }
    }

    fn done(&mut self, p: &[u8]) -> Result<Step, LoginError> {
        match parse_ok(p) {
            Ok(ok) => {
                self.path = Some(match self.state {
                    State::AwaitOkAfterFastAuth => LoginPath::FastAuth,
                    State::AwaitOkAfterPassword => LoginPath::FullAuth,
                    _ => LoginPath::NoPassword,
                });
                self.state = State::Finished;
                Ok(Step::Done(ok))
            }
            Err(why) => self.refuse(format!("The server's OK at the end of the login is garbled ({why}). Chopmark closed the connection.")),
        }
    }

    /// Protocol::AuthSwitchRequest: 0xFE, the plugin's name and a NUL, its data.
    fn switch(&mut self, p: &[u8], switched: bool) -> Result<Step, LoginError> {
        let user = crate::term::value(self.user);
        let mut r = Reader::new(&p[1..]);
        let Ok(plugin) = r.nul_terminated() else {
            return self
                .refuse("The server asked to switch the login method but named none. Chopmark closed the connection without sending anything more.".into());
        };
        let data = r.rest();
        if plugin != CACHING_SHA2_PASSWORD.as_bytes() {
            let named = printable(plugin, 64);
            let why = match named.as_str() {
                "mysql_clear_password" => " It would send the password in clear on request.",
                "mysql_native_password" => " It is a SHA-1 scheme that MySQL 8.4 disables and 9.0 removed.",
                "sha256_password" => " It is deprecated, and its exchange sends the password itself.",
                _ => "",
            };
            return self.refuse(format!(
                "The server asks {user} to log in with {named:?} instead of caching_sha2_password.{why} Chopmark's accounts log in with caching_sha2_password only; it closed the connection without sending anything more. Set the account's plugin with ALTER USER ... IDENTIFIED WITH caching_sha2_password."
            ));
        }
        if switched {
            return self.refuse(
                "The server asked to restart the caching_sha2_password login a second time. Chopmark closed the connection without sending anything more."
                    .into(),
            );
        }
        let nonce = match data {
            [n @ .., 0] if n.len() == NONCE_LEN => n,
            n if n.len() == NONCE_LEN => n,
            _ => {
                return self.refuse(
                    "The server restarted the login with a nonce that is not 20 bytes. Chopmark closed the connection without sending anything more.".into(),
                );
            }
        };
        let mut fixed = [0u8; NONCE_LEN];
        fixed.copy_from_slice(nonce);
        self.state = State::AwaitReply { switched: true };
        Ok(Step::Send(self.auth_data(&fixed)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The handshake MySQL 26.10.0 sent this client's test server (connection 11), without
    /// its 4-byte header.
    pub const LIVE_HANDSHAKE: &str = "0a32362e31302e30000b0000001f2a3810143c4d6000ffffff0200ffdf1500000000000000000000110772687b524c1a04693f780063616368696e675f736861325f70617373776f726400";

    pub fn hex(s: &str) -> Vec<u8> {
        (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
    }

    fn ok_packet() -> Vec<u8> {
        vec![0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]
    }

    #[test]
    fn reads_a_live_handshake() {
        let h = parse_handshake(&hex(LIVE_HANDSHAKE)).unwrap();
        assert_eq!(h.version(), "26.10.0");
        assert_eq!(h.connection_id, 11);
        assert_eq!(h.capabilities, 0xDFFF_FFFF);
        assert_eq!(h.collation, 255);
        assert_eq!(h.status, 2);
        assert_eq!(h.plugin, b"caching_sha2_password");
        assert_eq!(h.nonce, hex("1f2a3810143c4d60110772687b524c1a04693f78").as_slice());
        // What Chopmark asks of this server: no TLS on a socket, TLS on TCP.
        let flags = client_flags(h.capabilities, false, true).unwrap();
        assert_eq!(flags & caps::NEVER, 0);
        assert_eq!(flags & caps::SSL, 0);
        assert_ne!(client_flags(h.capabilities, true, false).unwrap() & caps::SSL, 0);
    }

    #[test]
    fn hostile_handshakes_are_refused() {
        let good = hex(LIVE_HANDSHAKE);
        // Every truncation.
        for n in 0..good.len() {
            assert!(parse_handshake(&good[..n]).is_err(), "truncated to {n}");
        }
        let mut v = good.clone();
        v[0] = 9;
        assert!(parse_handshake(&v).unwrap_err().contains("protocol 10"));
        let mut v = good.clone();
        v.push(0x41);
        assert!(parse_handshake(&v).unwrap_err().contains("after its last field"));
        // auth_plugin_data_len other than 21.
        let at = 1 + 8 + 4 + 8 + 1 + 2 + 1 + 2 + 2;
        let mut v = good.clone();
        v[at] = 0x14;
        assert!(parse_handshake(&v).unwrap_err().contains("nonce"));
        // Capabilities without PLUGIN_AUTH.
        // (the upper two capability bytes sit just before auth_plugin_data_len)
        let mut v = good.clone();
        v[at - 2] &= !((caps::PLUGIN_AUTH >> 16) as u8);
        assert!(parse_handshake(&v).unwrap_err().contains("CLIENT_PLUGIN_AUTH"));
        // A server without TLS, when TLS is asked for; one without CLIENT_DEPRECATE_EOF.
        let no_tls = 0xDFFF_FFFF & !caps::SSL;
        assert!(client_flags(no_tls, true, false).unwrap_err().contains("does not offer TLS"));
        assert!(client_flags(no_tls, false, false).is_ok());
        assert!(client_flags(0xDFFF_FFFF & !caps::DEPRECATE_EOF, false, false).unwrap_err().contains("CLIENT_DEPRECATE_EOF"));
    }

    #[test]
    fn packets_sent_at_login() {
        let ssl = ssl_request(caps::ALWAYS | caps::SSL, u32::MAX);
        assert_eq!(ssl.len(), 32);
        assert_eq!(u32::from_le_bytes(ssl[4..8].try_into().unwrap()), MAX_OFFERED_PACKET);
        assert_eq!(ssl[8], HANDSHAKE_COLLATION);
        let r = handshake_response(caps::ALWAYS | caps::CONNECT_WITH_DB, 1 << 24, "chopmark_reader", &[7; 32], Some("app")).unwrap();
        assert_eq!(&r[32..48], b"chopmark_reader\0");
        assert_eq!(r[48], 32);
        assert_eq!(&r[49..81], &[7u8; 32]);
        assert_eq!(&r[81..85], b"app\0");
        assert_eq!(&r[85..], b"caching_sha2_password\0");
        assert!(handshake_response(caps::ALWAYS, 0, "a\0b", &[], None).is_err());
        // Never asked for, whatever the server offers.
        let flags = client_flags(u32::MAX, true, true).unwrap();
        for never in [
            caps::LOCAL_FILES,
            caps::MULTI_STATEMENTS,
            caps::MULTI_RESULTS,
            caps::PS_MULTI_RESULTS,
            caps::SESSION_TRACK,
            caps::COMPRESS,
            caps::CAN_HANDLE_EXPIRED_PASSWORDS,
            caps::MULTI_FACTOR_AUTHENTICATION,
            caps::IGNORE_SPACE,
            caps::QUERY_ATTRIBUTES,
            caps::OPTIONAL_RESULTSET_METADATA,
        ] {
            assert_eq!(flags & never, 0, "{never:#x}");
        }
        assert_ne!(flags & caps::FOUND_ROWS, 0);
    }

    #[test]
    fn the_scramble_matches_an_independent_computation() {
        // Computed with Python's hashlib:
        //   s1 = sha256(b"secret"); s2 = sha256(s1); s3 = sha256(s2 + nonce); xor(s1, s3)
        let nonce: [u8; 20] = hex("1f2a3810143c4d60110772687b524c1a04693f78").try_into().unwrap();
        assert_eq!(scramble(b"secret", &nonce).to_vec(), hex(SECRET_SCRAMBLE));
        assert_ne!(scramble(b"secreT", &nonce), scramble(b"secret", &nonce));
    }

    /// See the_scramble_matches_an_independent_computation.
    const SECRET_SCRAMBLE: &str = "1b18de5f72e3cfe05f196ed8d436afe060e622332952cdf8557ee2d8fad28f9f";

    fn handshake() -> Handshake {
        parse_handshake(&hex(LIVE_HANDSHAKE)).unwrap()
    }

    #[test]
    fn fast_and_full_authentication() {
        let pw = Secret::new(b"pw".to_vec());
        // Fast: scramble, then 0x01 0x03, then OK.
        let mut l = Login::new("u", Some(&pw), Channel::CheckedSocket);
        assert_eq!(l.first(&handshake()).unwrap(), scramble(b"pw", &handshake().nonce).to_vec());
        assert_eq!(l.next(&[0x01, 0x03]).unwrap(), Step::Read);
        assert!(matches!(l.next(&ok_packet()).unwrap(), Step::Done(_)));
        assert!(l.next(&ok_packet()).is_err(), "nothing after the end");
        // Full: 0x01 0x04, the password and a NUL, then OK.
        let mut l = Login::new("u", Some(&pw), Channel::VerifiedTls);
        l.first(&handshake()).unwrap();
        assert_eq!(l.next(&[0x01, 0x04]).unwrap(), Step::SendPassword(Secret::new(b"pw\0".to_vec())));
        assert!(matches!(l.next(&ok_packet()).unwrap(), Step::Done(_)));
        // No password: one zero byte, then OK at once.
        let mut l = Login::new("root", None, Channel::CheckedSocket);
        assert_eq!(l.first(&handshake()).unwrap(), vec![0]);
        assert!(matches!(l.next(&ok_packet()).unwrap(), Step::Done(_)));
        // An empty password counts as none.
        let empty = Secret::new(Vec::new());
        let mut l = Login::new("root", Some(&empty), Channel::CheckedSocket);
        assert_eq!(l.first(&handshake()).unwrap(), vec![0]);
        // A switch to caching_sha2_password with a fresh nonce: once.
        let mut l = Login::new("u", Some(&pw), Channel::CheckedSocket);
        l.first(&handshake()).unwrap();
        let mut switch = vec![0xFE];
        switch.extend_from_slice(b"caching_sha2_password\0");
        switch.extend_from_slice(&[0x41; 20]);
        switch.push(0);
        assert_eq!(l.next(&switch).unwrap(), Step::Send(scramble(b"pw", &[0x41; 20]).to_vec()));
        assert!(matches!(l.next(&switch), Err(LoginError::Refused(why)) if why.contains("second time")));
    }

    #[test]
    fn every_step_off_the_list_is_refused_with_nothing_sent() {
        let pw = Secret::new(b"pw".to_vec());
        let switch_to = |plugin: &str| {
            let mut p = vec![0xFE];
            p.extend_from_slice(plugin.as_bytes());
            p.push(0);
            p.extend_from_slice(&[0x41; 20]);
            p.push(0);
            p
        };
        let cases: Vec<(Vec<u8>, &str)> = vec![
            (switch_to("mysql_clear_password"), "in clear"),
            (switch_to("mysql_native_password"), "SHA-1"),
            (switch_to("sha256_password"), "deprecated"),
            (switch_to("authentication_ldap_sasl_client"), "caching_sha2_password only"),
            (switch_to("caching_sha2_password\u{1b}[31m"), "caching_sha2_password only"),
            (vec![0xFE], "named none"),
            (
                {
                    let mut p = vec![0xFE];
                    p.extend_from_slice(b"caching_sha2_password\0");
                    p.extend_from_slice(&[1; 8]);
                    p
                },
                "not 20 bytes",
            ),
            (b"\x01-----BEGIN PUBLIC KEY-----\nMIIB...".to_vec(), "RSA public key"),
            (vec![0x01, 0x05], "does not know"),
            (vec![0x01], "does not know"),
            (vec![0x01, 0x03, 0x03], "does not know"),
            (vec![0x02, 0x41], "second authentication factor"),
            (ok_packet(), "without checking the password"),
            (vec![0x03, 0x00], "did not expect"),
            (vec![], "empty packet"),
            (vec![0x00], "without checking the password"),
        ];
        for (packet, words) in cases {
            let mut l = Login::new("u", Some(&pw), Channel::VerifiedTls);
            l.first(&handshake()).unwrap();
            match l.next(&packet) {
                Err(LoginError::Refused(why)) => assert!(why.contains(words), "{packet:?}: {why}"),
                other => panic!("{packet:?}: {other:?}"),
            }
            // Refused for good: the next packet changes nothing.
            assert!(l.next(&[0x01, 0x04]).is_err());
        }
        // After fast authentication only OK is accepted.
        let mut l = Login::new("u", Some(&pw), Channel::CheckedSocket);
        l.first(&handshake()).unwrap();
        l.next(&[0x01, 0x03]).unwrap();
        assert!(matches!(l.next(&[0x01, 0x04]), Err(LoginError::Refused(_))), "full authentication after fast success");
        // An ERR at any point is the server's refusal.
        let mut l = Login::new("u", Some(&pw), Channel::CheckedSocket);
        l.first(&handshake()).unwrap();
        let mut err = vec![0xFF, 0x15, 0x04, b'#'];
        err.extend_from_slice(b"28000Access denied for user 'u'@'localhost' (using password: YES)");
        assert!(matches!(l.next(&err), Err(LoginError::Server(e)) if e.code == 1045 && e.sql_state == "28000"));
        // No password, and the server asks for it in full.
        let mut l = Login::new("u", None, Channel::CheckedSocket);
        l.first(&handshake()).unwrap();
        assert!(matches!(l.next(&[0x01, 0x04]), Err(LoginError::Refused(why)) if why.contains("gives none")));
    }

    #[test]
    fn no_message_holds_the_password() {
        let pw = Secret::new(b"Zq7xWvKpPt9LmQr".to_vec());
        for packet in [vec![0x02], vec![0x01, 0x09], vec![0xFE, b'x', 0], vec![0x00, 0, 0, 2, 0, 0, 0]] {
            let mut l = Login::new("u", Some(&pw), Channel::CheckedSocket);
            l.first(&handshake()).unwrap();
            let e = format!("{:?}", l.next(&packet));
            assert!(!e.contains("Zq7xWvKp"), "{e}");
        }
    }
}
