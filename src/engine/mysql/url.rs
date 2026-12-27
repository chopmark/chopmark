// Chopmark's MySQL addresses (PLAN 6.4): which forms are accepted, and why
// every other one is refused before any connection is made.
//
// The three forms:
//
//   mysql://user:password@localhost/database?socket=/path/to/mysql.sock&socket-peer-uid=74
//       (or with no host at all; localhost here means the socket and nothing else)
//       A Unix socket on this machine. Before anything is read or sent, the
//       peer's user id (getpeereid on macOS and the BSDs, SO_PEERCRED on Linux,
//       through tokio) must be the one init recorded. MySQL counts a socket as
//       a secure transport, so a full caching_sha2_password login sends the
//       password over it; the peer check is what makes that safe.
//
//   mysql://user:password@127.0.0.1:3306/database?ssl-mode=VERIFY_CA&ssl-ca=/path/ca.pem
//       TLS to this machine (127.0.0.0/8, ::1 or localhost, which means
//       127.0.0.1 and nothing else), with the certificate chained to the one
//       CA file named. MySQL makes its own certificates at first start; they
//       name no host, so VERIFY_IDENTITY cannot pass with them, and pinning the
//       server's own ca.pem is the check that can.
//
//   mysql://user:password@db.example.com:3306/database?ssl-mode=VERIFY_IDENTITY[&ssl-ca=/path/ca.pem]
//       TLS to any host, with the certificate chained to the CA file named (or
//       to the operating system's authorities when none is named) and naming
//       the host.
//
// Refused, each with its reason: plain TCP (no ssl-mode), ssl-mode DISABLED,
// PREFERRED and REQUIRED, VERIFY_CA to another machine or without a CA file,
// a password anywhere but the address's user part, every option Chopmark would
// not honour exactly, and every option it does not know. No text of the
// address is ever printed back except the names Chopmark knows, since part of
// a password can end up anywhere in an address written by hand.
//
// The password is held in a `Secret`: never printed (its Debug says
// "<hidden>"), never part of a message, and overwritten with zeros when the
// last copy is dropped.

use std::fmt;

/// MySQL's port when the address names none.
pub const DEFAULT_PORT: u16 = 3306;

/// The parameter names Chopmark reads.
pub const SOCKET: &str = "socket";
pub const SOCKET_PEER_UID: &str = "socket-peer-uid";
pub const SSL_MODE: &str = "ssl-mode";
pub const SSL_CA: &str = "ssl-ca";

/// A password. Never printed, never compared in a message, zeroed when dropped.
#[derive(Clone, PartialEq, Eq)]
pub struct Secret(Vec<u8>);

impl Secret {
    pub fn new(bytes: Vec<u8>) -> Secret {
        Secret(bytes)
    }

    /// The bytes, for the login only.
    pub fn expose(&self) -> &[u8] {
        &self.0
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl Drop for Secret {
    fn drop(&mut self) {
        wipe(&mut self.0);
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Secret(<hidden>)")
    }
}

/// Overwrites bytes that held a secret. Best effort: copies made by the
/// allocator or by TLS buffers are out of reach. `black_box` keeps the writes
/// from being removed as dead stores.
pub fn wipe(bytes: &mut [u8]) {
    bytes.fill(0);
    std::hint::black_box(&*bytes);
}

/// What a TLS connection checks of the server's certificate.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TlsMode {
    /// The chain, to the roots of one CA file, and validity now. The host name is not
    /// looked at. This machine only.
    VerifyCa,
    /// The chain (to the CA file's roots, or else the operating system's) and the host name.
    VerifyIdentity,
}

impl TlsMode {
    pub fn as_str(self) -> &'static str {
        match self {
            TlsMode::VerifyCa => "VERIFY_CA",
            TlsMode::VerifyIdentity => "VERIFY_IDENTITY",
        }
    }
}

/// What the TLS configuration builder is asked for (the seam to the product's
/// src/tls.rs; see wire.rs, `TlsConfigBuilder`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TlsCheck {
    pub mode: TlsMode,
    /// ssl-ca: a PEM file of trusted roots. Always present for VerifyCa.
    pub ca_file: Option<String>,
    /// The host as written (localhost included), for messages and the certificate's name.
    pub host: String,
}

/// Where the server is. There is no variant for plain TCP: it cannot be expressed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Place {
    /// A Unix socket. `peer_uid` is the user id the process serving it must run as;
    /// a connection without one is refused (init learns it with `wire::socket_peer_uid`).
    Socket { path: String, peer_uid: Option<u32> },
    /// TCP, always with TLS verified as `check` says.
    Tls { host: String, port: u16, check: TlsCheck },
}

/// A parsed address. Its Debug never shows the password.
#[derive(Clone)]
pub struct MySqlUrl {
    pub user: String,
    password: Option<Secret>,
    pub database: Option<String>,
    pub place: Place,
}

impl fmt::Debug for MySqlUrl {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MySqlUrl")
            .field("user", &self.user)
            .field("password", &self.password.as_ref().map(|_| "<hidden>"))
            .field("database", &self.database)
            .field("place", &self.place)
            .finish()
    }
}

/// Said for an address that would connect over TCP without TLS (PLAN 6.4).
pub const PLAIN_TCP: &str = "The address would connect to MySQL over TCP without encryption. Chopmark refuses that, even to this machine: no MySQL login lets the server prove that it knows the password, and a full caching_sha2_password login sends the password itself, so anyone who takes the port, or sits between Chopmark and the server, would receive it. (MySQL's own default, ssl-mode=PREFERRED, falls back to that silently.) Connect over the Unix socket on this machine (?socket=/path/to/mysql.sock), or over TLS with the certificate verified: ?ssl-mode=VERIFY_CA&ssl-ca=<the server's ca.pem> on this machine, ?ssl-mode=VERIFY_IDENTITY for another one. Chopmark made no connection.";

/// Said when an @ comes after the first / or ?: the user part ends at the last @ before
/// them, so a password holding an unencoded /, ? or @ spills into the other parts.
const AT_IN_PATH: &str = "The address has an @ after its first / or ?. A password that holds /, ?, @, &, = or # must write them as %2F, %3F, %40, %26, %3D and %23 (and an @ anywhere else as %40); otherwise part of it is read as the host, the database or a parameter. Chopmark shows no part of the address, in case part of it is the password.";

const NOT_A_PORT: &str = "The port in the address is not a number from 1 to 65535.";

/// MySQL option names Chopmark knows but does not honour: named back when refused. Any
/// other unknown name is not shown, as it may be part of a password.
const KNOWN_UNSUPPORTED: &[(&str, &str)] = &[
    (
        "password",
        "a password belongs in the address's user part (mysql://user:password@...), percent-encoded; Chopmark does not take it as a parameter, where tools that print addresses with their user part hidden would still print it",
    ),
    ("user", "the user belongs in the address's user part (mysql://user:password@...)"),
    ("host", "the host belongs in the address (mysql://user:password@host:port/...)"),
    ("port", "the port belongs in the address (mysql://user:password@host:port/...)"),
    ("database", "the database belongs in the address's path (mysql://user:password@host/database)"),
    ("ssl-cert", "Chopmark never sends a client certificate"),
    ("ssl-key", "Chopmark never sends a client certificate"),
    ("ssl-capath", "name one CA file with ssl-ca instead"),
    ("ssl-crl", "Chopmark does not read certificate revocation lists"),
    ("ssl-crlpath", "Chopmark does not read certificate revocation lists"),
    ("ssl-cipher", "Chopmark uses its TLS library's safe defaults"),
    ("tls-version", "Chopmark uses its TLS library's safe defaults (TLS 1.2 and 1.3)"),
    ("tls-ciphersuites", "Chopmark uses its TLS library's safe defaults"),
    ("ssl-fips-mode", "Chopmark does not switch its cryptography provider"),
    ("ssl", "use ssl-mode=VERIFY_CA or VERIFY_IDENTITY"),
    ("get-server-public-key", "Chopmark never asks the server for its RSA key: a server that is not MySQL would hand over its own"),
    ("server-public-key-path", "Chopmark sends a password only over a verified TLS connection or a checked Unix socket, never encrypted to an RSA key"),
    ("local-infile", "Chopmark never lets the server read a file from this machine"),
    ("compress", "Chopmark does not compress its connections"),
    ("compression-algorithms", "Chopmark does not compress its connections"),
    ("zstd-compression-level", "Chopmark does not compress its connections"),
    ("default-auth", "Chopmark logs in with caching_sha2_password only"),
    ("enable-cleartext-plugin", "Chopmark never sends a password in clear on request"),
    ("plugin-dir", "Chopmark loads no plugins"),
    ("init-command", "Chopmark runs only statements it wrote itself"),
    ("charset", "Chopmark sets utf8mb4 itself"),
    ("default-character-set", "Chopmark sets utf8mb4 itself"),
    ("protocol", "the address's form says how to connect"),
    ("pipe", "named pipes are not supported"),
    ("shared-memory-base-name", "shared memory is not supported"),
    ("connect-timeout", "Chopmark sets its own time limits"),
    ("read-timeout", "Chopmark sets its own time limits"),
    ("write-timeout", "Chopmark sets its own time limits"),
    ("multi-statements", "Chopmark sends one statement at a time"),
    ("sslMode", "the name is ssl-mode"),
    ("allowPublicKeyRetrieval", "Chopmark never asks the server for its RSA key"),
    ("allowLoadLocalInfile", "Chopmark never lets the server read a file from this machine"),
    ("allowMultiQueries", "Chopmark sends one statement at a time"),
];

fn unsupported(name: &str, why: &str) -> String {
    format!(
        "The address sets {name}, which Chopmark does not support ({why}). It refuses the address rather than ignore what it asks for; remove {name} from it. Chopmark made no connection."
    )
}

/// This machine, as a TCP host: localhost, or a loopback address.
pub fn is_this_machine(host: &str) -> bool {
    host.eq_ignore_ascii_case("localhost") || host.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

/// The one address a host names without asking the system resolver: "localhost" is
/// 127.0.0.1 and nothing else, and a literal address is itself (as Chopmark's Postgres
/// client, design section 22.1). None for another machine's name.
pub fn fixed_address(host: &str) -> Option<std::net::IpAddr> {
    if host.eq_ignore_ascii_case("localhost") {
        return Some(std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST));
    }
    host.parse().ok()
}

/// A host name as a certificate can name it: letters, digits, '-' and '.' (or a literal
/// address, checked by the caller).
fn plain_host_name(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 253
        && host.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.')
        && !host.starts_with('.')
        && !host.starts_with('-')
}

/// Decodes % escapes. On a broken escape, what was decoded so far (which may be part of a
/// password) is wiped before the refusal (audit M1-14).
fn percent_decode(text: &str) -> Result<Vec<u8>, String> {
    let b = text.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            match b.get(i + 1..i + 3).filter(|h| h.iter().all(|c| c.is_ascii_hexdigit())) {
                Some(h) => {
                    let hex = |c: u8| (c as char).to_digit(16).unwrap_or(0) as u8;
                    out.push(hex(h[0]) * 16 + hex(h[1]));
                    i += 3;
                }
                None => {
                    wipe(&mut out);
                    return Err("The address has a broken % escape.".into());
                }
            }
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    Ok(out)
}

fn decode_text(text: &str, what: &str) -> Result<String, String> {
    let bytes = percent_decode(text)?;
    let s = String::from_utf8(bytes).map_err(|_| format!("The address's {what} is not UTF-8 after decoding."))?;
    if s.contains('\0') {
        return Err(format!("The address's {what} holds a NUL character, which MySQL's login cannot carry."));
    }
    Ok(s)
}

/// Percent-encodes like JavaScript's encodeURIComponent.
pub fn percent_encode(text: &str) -> String {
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

impl MySqlUrl {
    /// Reads a `mysql://` address, refusing every form 6.4 does not allow, before any
    /// connection is made. No refusal shows any text of the address that is not a name
    /// Chopmark knows.
    pub fn parse(url: &str) -> Result<MySqlUrl, String> {
        let rest = url.strip_prefix("mysql://").ok_or("The address must be a mysql:// URL.")?;
        if rest.contains('#') {
            return Err("The address holds a #. Chopmark refuses it rather than guess whether it starts a fragment or belongs to a value; write a # that belongs to a value (a password, say) as %23.".into());
        }
        if let Some(i) = rest.find(['/', '?'])
            && rest[i..].contains('@')
        {
            return Err(AT_IN_PATH.into());
        }
        if rest.chars().any(|c| c.is_whitespace() || c.is_control()) {
            return Err("The address holds a space or a control character. Write one that belongs to a value as a % escape (a space is %20).".into());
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
        let Some(userinfo) = userinfo else {
            return Err("The address names no user (mysql://user:password@...). Chopmark never logs in as MySQL's anonymous user.".into());
        };
        if userinfo.contains('@') {
            // Which @ ends the password cannot be known, and a part of it may be read as the
            // host (audit M3-14).
            return Err("The address holds more than one @ before its host. Write an @ that belongs to the user name or the password as %40. Chopmark shows no part of it.".into());
        }
        let (user_text, password_text) = match userinfo.split_once(':') {
            Some((u, p)) => (u, Some(p)),
            None => (userinfo, None),
        };
        let user = decode_text(user_text, "user name")?;
        if user.is_empty() {
            return Err("The address names no user (mysql://user:password@...). Chopmark never logs in as MySQL's anonymous user.".into());
        }
        let password = match password_text {
            Some(p) => {
                // Decoded without ever being put in a message.
                let bytes = percent_decode(p).map_err(|_| "The address's password has a broken % escape. Chopmark shows no part of it.".to_string())?;
                if bytes.contains(&0) {
                    let mut bytes = bytes;
                    wipe(&mut bytes);
                    return Err("The address's password holds a NUL character, which MySQL's login cannot carry. Chopmark shows no part of it.".into());
                }
                Some(Secret::new(bytes))
            }
            None => None,
        };
        if path.contains('/') {
            return Err("The address's path has more than one part. Name one database (mysql://user:password@host/database), and write a / that belongs to its name as %2F.".into());
        }
        let database = if path.is_empty() { None } else { Some(decode_text(path, "database name")?) };
        if hostport.contains(',') {
            return Err("The address names more than one host. Chopmark connects to one host; name only that one.".into());
        }
        let (host, port) = split_host_port(hostport)?;

        let mut socket: Option<String> = None;
        let mut peer_uid: Option<u32> = None;
        let mut ssl_mode: Option<String> = None;
        let mut ssl_ca: Option<String> = None;
        let mut given: Vec<String> = Vec::new();
        if let Some(q) = query {
            for pair in q.split('&') {
                if pair.is_empty() {
                    continue;
                }
                let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
                let k = String::from_utf8(percent_decode(k).map_err(|_| "The address has a parameter with a broken % escape.".to_string())?)
                    .map_err(|_| "The address has a parameter name that is not UTF-8.".to_string())?;
                let known = [SOCKET, SOCKET_PEER_UID, SSL_MODE, SSL_CA].contains(&k.as_str()) || KNOWN_UNSUPPORTED.iter().any(|(n, _)| *n == k);
                if given.contains(&k) {
                    let named = if known { format!("{k:?}") } else { "a parameter".into() };
                    return Err(format!("The address gives {named} twice. Chopmark refuses rather than guess which was meant; give it once."));
                }
                given.push(k.clone());
                match k.as_str() {
                    SOCKET => socket = Some(decode_text(v, "socket path")?),
                    SOCKET_PEER_UID => {
                        let text = decode_text(v, "socket-peer-uid")?;
                        if text.is_empty() || !text.bytes().all(|b| b.is_ascii_digit()) {
                            return Err("The address sets socket-peer-uid to a value that is not a user id (a whole number).".into());
                        }
                        peer_uid = Some(
                            text.parse::<u32>()
                                .map_err(|_| "The address sets socket-peer-uid to a value that is not a user id (a whole number).".to_string())?,
                        );
                    }
                    SSL_MODE => ssl_mode = Some(decode_text(v, "ssl-mode")?),
                    SSL_CA => {
                        let ca = decode_text(v, "ssl-ca")?;
                        if ca.is_empty() {
                            return Err("The address sets ssl-ca to nothing. Name the CA file, or remove ssl-ca.".into());
                        }
                        ssl_ca = Some(ca);
                    }
                    other => match KNOWN_UNSUPPORTED.iter().find(|(n, _)| *n == other) {
                        Some((name, why)) => return Err(unsupported(name, why)),
                        None => {
                            return Err("The address has a parameter that Chopmark does not know. Chopmark does not show its name: it may be part of a password whose & or = was not written as %26 or %3D. Remove it, or encode the password.".into());
                        }
                    },
                }
            }
        }

        let place = if let Some(path) = socket {
            // MySQL's own convention: localhost with a socket means the socket and nothing
            // else. Any other host, and any port, is refused with it.
            if !(host.is_empty() || host.eq_ignore_ascii_case("localhost")) || port.is_some() {
                return Err("The address names a socket together with a host other than localhost, or with a port. Chopmark connects one way only: for the socket, write localhost as the host, without a port, or leave the host out (mysql://user:password@localhost/database?socket=/path/to/mysql.sock).".into());
            }
            if ssl_mode.is_some() || ssl_ca.is_some() {
                return Err("The address asks for TLS (ssl-mode or ssl-ca) over a Unix socket. Chopmark does not encrypt a socket connection; the check that the process serving the socket runs as the expected user takes its place. Remove ssl-mode and ssl-ca, or connect over TCP with TLS instead.".into());
            }
            if !path.starts_with('/') {
                return Err("The address's socket path is not absolute. Give the whole path, starting with /.".into());
            }
            Place::Socket { path, peer_uid }
        } else {
            if peer_uid.is_some() {
                return Err("The address sets socket-peer-uid without a socket. It applies only to a Unix socket; remove it.".into());
            }
            let host = if host.is_empty() { "localhost".to_string() } else { host };
            if fixed_address(&host).is_none() && !plain_host_name(&host) {
                return Err("The address's host is not a host name (letters, digits, '-' and '.') or an IP address.".into());
            }
            let Some(mode_text) = ssl_mode else {
                return Err(PLAIN_TCP.into());
            };
            let mode = match mode_text.to_ascii_uppercase().as_str() {
                "VERIFY_CA" => TlsMode::VerifyCa,
                "VERIFY_IDENTITY" => TlsMode::VerifyIdentity,
                "DISABLED" => {
                    return Err("The address asks for ssl-mode=DISABLED, which sends everything in clear, the password included when the server asks for a full login. Chopmark does not connect to MySQL over TCP without TLS, even on this machine. Use ?socket=/path/to/mysql.sock on this machine, or ssl-mode=VERIFY_CA (this machine, with ssl-ca=<the server's ca.pem>) or VERIFY_IDENTITY. Chopmark made no connection.".into());
                }
                "PREFERRED" => {
                    return Err("The address asks for ssl-mode=PREFERRED, which checks no certificate and falls back to an unencrypted connection without saying so whenever the server, or anyone between, does not offer TLS; the password could then cross in clear. Use ssl-mode=VERIFY_CA (this machine, with ssl-ca=<the server's ca.pem>) or VERIFY_IDENTITY. Chopmark made no connection.".into());
                }
                "REQUIRED" => {
                    return Err("The address asks for ssl-mode=REQUIRED, which encrypts but checks no certificate: anyone between Chopmark and the server could pose as it and receive the password at a full login. Use ssl-mode=VERIFY_CA (this machine, with ssl-ca=<the server's ca.pem>) or VERIFY_IDENTITY. Chopmark made no connection.".into());
                }
                _ => {
                    return Err("The address sets ssl-mode to a value that is not one MySQL knows. Use VERIFY_CA (this machine) or VERIFY_IDENTITY.".into());
                }
            };
            if mode == TlsMode::VerifyCa && !is_this_machine(&host) {
                // The host is not shown: when a password holds an unencoded @ and the
                // address names no host, the password's tail is read as the host (audit M1-14).
                return Err("The address asks for ssl-mode=VERIFY_CA, but its host is not this machine, and VERIFY_CA checks who issued the server's certificate but not that it names the host. For a server on another machine only ssl-mode=VERIFY_IDENTITY is accepted. Chopmark made no connection.".into());
            }
            if mode == TlsMode::VerifyCa && ssl_ca.is_none() {
                return Err("The address asks for ssl-mode=VERIFY_CA without ssl-ca. VERIFY_CA checks who issued the server's certificate but not the host name in it, so with the operating system's certificate authorities it would accept a certificate anyone can get for a site of their own. Name the server's own CA file with ssl-ca=<path to ca.pem> (MySQL writes it into its data directory). Chopmark made no connection.".into());
            }
            let port = port.unwrap_or(DEFAULT_PORT);
            let check = TlsCheck { mode, ca_file: ssl_ca, host: host.clone() };
            Place::Tls { host, port, check }
        };
        Ok(MySqlUrl { user, password, database, place })
    }

    /// The password, for the login only.
    pub fn password(&self) -> Option<&Secret> {
        self.password.as_ref()
    }

    /// The same address with the user id the socket's server must run as.
    pub fn with_peer_uid(mut self, uid: u32) -> MySqlUrl {
        if let Place::Socket { peer_uid, .. } = &mut self.place {
            *peer_uid = Some(uid);
        }
        self
    }

    /// Where this connects and as whom, from the parts that are not secret:
    /// "app over the socket /var/run/mysqld/mysqld.sock as chopmark_reader",
    /// "app on 127.0.0.1:3306 (TLS, VERIFY_CA) as chopmark_reader", or
    /// "app on the address's host, port 3306 (TLS, VERIFY_IDENTITY) as chopmark_reader".
    pub fn describe(&self) -> String {
        let db = self.database.as_deref().map(|d| format!("{} ", crate::term::name(d))).unwrap_or_default();
        let user = crate::term::name(&self.user);
        match &self.place {
            Place::Socket { path, .. } => format!("{db}over the socket {path} as {user}"),
            // Another machine's name is not shown: it may be the tail of a password that holds an
            // unencoded @ (audit M3-14). VERIFY_CA names this machine only.
            Place::Tls { port, check, .. } if check.mode == TlsMode::VerifyIdentity => {
                format!("{db}on the address's host, port {port} (TLS, {}) as {user}", check.mode.as_str())
            }
            Place::Tls { host, port, check } => {
                let host = if host.contains(':') { format!("[{host}]") } else { host.clone() };
                format!("{db}on {host}:{port} (TLS, {}) as {user}", check.mode.as_str())
            }
        }
    }

    /// An address for one of Chopmark's own accounts: this address's place and checks,
    /// with another user and password, and nothing else of this one (no other
    /// credentials, no other parameters).
    pub fn role_url(&self, user: &str, password: &str) -> String {
        let db = self.database.as_deref().map(percent_encode).unwrap_or_default();
        let credentials = format!("{}:{}", percent_encode(user), percent_encode(password));
        match &self.place {
            Place::Socket { path, peer_uid } => {
                let mut params = vec![format!("{SOCKET}={}", percent_encode(path))];
                if let Some(uid) = peer_uid {
                    params.push(format!("{SOCKET_PEER_UID}={uid}"));
                }
                format!("mysql://{credentials}@localhost/{db}?{}", params.join("&"))
            }
            Place::Tls { host, port, check } => {
                let host = if host.contains(':') { format!("[{host}]") } else { percent_encode(host) };
                let mut params = vec![format!("{SSL_MODE}={}", check.mode.as_str())];
                if let Some(ca) = &check.ca_file {
                    params.push(format!("{SSL_CA}={}", percent_encode(ca)));
                }
                format!("mysql://{credentials}@{host}:{port}/{db}?{}", params.join("&"))
            }
        }
    }
}

fn split_host_port(hostport: &str) -> Result<(String, Option<u16>), String> {
    if hostport.is_empty() {
        return Ok((String::new(), None));
    }
    let (host, port) = if let Some(rest) = hostport.strip_prefix('[') {
        let end = rest.find(']').ok_or("The address has an unclosed [ in its host.")?;
        let after = &rest[end + 1..];
        if !after.is_empty() && !after.starts_with(':') {
            return Err("The address has text after a bracketed address that is not a port. Only a port may follow it (as [::1]:3306).".into());
        }
        let inside = &rest[..end];
        if inside.parse::<std::net::Ipv6Addr>().is_err() {
            return Err("The address has something in brackets that is not an IPv6 address.".into());
        }
        (inside.to_string(), after.strip_prefix(':'))
    } else {
        let (h, p) = match hostport.rsplit_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (hostport, None),
        };
        let h = decode_text(h, "host")?;
        if h.contains(':') {
            return Err("The address's host holds colons. An IPv6 address must be written in brackets, such as [::1]:3306; a password must follow the user name and end with an @.".into());
        }
        (h, p)
    };
    let port = match port {
        Some(p) if !p.is_empty() => {
            if !p.bytes().all(|b| b.is_ascii_digit()) {
                return Err(NOT_A_PORT.into());
            }
            match p.parse::<u16>() {
                Ok(0) | Err(_) => return Err(NOT_A_PORT.into()),
                Ok(n) => Some(n),
            }
        }
        Some(_) => return Err(NOT_A_PORT.into()),
        None => None,
    };
    Ok((host, port))
}

#[cfg(test)]
mod tests {
    use super::*;

    const CA: &str = "ssl-ca=/var/lib/mysql/ca.pem";

    #[test]
    fn the_three_accepted_forms() {
        let s = MySqlUrl::parse("mysql://chopmark_reader:p%40ss@/app?socket=/var/run/mysqld/mysqld.sock&socket-peer-uid=74").unwrap();
        assert_eq!(s.user, "chopmark_reader");
        assert_eq!(s.password().unwrap().expose(), b"p@ss");
        assert_eq!(s.database.as_deref(), Some("app"));
        assert_eq!(s.place, Place::Socket { path: "/var/run/mysqld/mysqld.sock".into(), peer_uid: Some(74) });

        let t = MySqlUrl::parse(&format!("mysql://u:p@127.0.0.1:33306/app?ssl-mode=VERIFY_CA&{CA}")).unwrap();
        assert_eq!(
            t.place,
            Place::Tls {
                host: "127.0.0.1".into(),
                port: 33306,
                check: TlsCheck { mode: TlsMode::VerifyCa, ca_file: Some("/var/lib/mysql/ca.pem".into()), host: "127.0.0.1".into() }
            }
        );
        for host in ["localhost", "LOCALHOST", "[::1]", "127.0.0.2"] {
            let u = MySqlUrl::parse(&format!("mysql://u:p@{host}/app?ssl-mode=verify_ca&{CA}")).unwrap();
            assert!(matches!(u.place, Place::Tls { port: DEFAULT_PORT, check: TlsCheck { mode: TlsMode::VerifyCa, .. }, .. }), "{host}");
        }
        // An empty host is localhost, which is 127.0.0.1.
        let e = MySqlUrl::parse(&format!("mysql://u:p@/app?ssl-mode=VERIFY_CA&{CA}")).unwrap();
        assert!(matches!(&e.place, Place::Tls { host, .. } if host == "localhost"));
        assert_eq!(fixed_address("localhost"), Some("127.0.0.1".parse().unwrap()));

        let r = MySqlUrl::parse("mysql://u:p@db.example.com/app?ssl-mode=VERIFY_IDENTITY").unwrap();
        assert!(
            matches!(&r.place, Place::Tls { host, port: 3306, check: TlsCheck { mode: TlsMode::VerifyIdentity, ca_file: None, .. } } if host == "db.example.com")
        );
        let r = MySqlUrl::parse(&format!("mysql://u:p@10.0.0.5:3307?ssl-mode=VERIFY_IDENTITY&{CA}")).unwrap();
        assert_eq!(r.database, None);
        assert!(matches!(&r.place, Place::Tls { port: 3307, check: TlsCheck { ca_file: Some(_), .. }, .. }));
        // No password: allowed by the address (the owner's socket login, say).
        assert!(MySqlUrl::parse("mysql://root@/?socket=/tmp/mysql.sock").unwrap().password().is_none());
    }

    #[test]
    fn plain_tcp_and_weak_modes_are_refused_with_the_reason() {
        for url in ["mysql://u:p@127.0.0.1/app", "mysql://u:p@localhost:3306/app", "mysql://u:p@db.example.com/app", "mysql://u:p@/app"] {
            let e = MySqlUrl::parse(url).unwrap_err();
            assert_eq!(e, PLAIN_TCP, "{url}");
            assert!(e.contains("no MySQL login lets the server prove") && e.contains("sends the password itself") && e.contains("made no connection"));
        }
        for (mode, words) in [
            ("DISABLED", "sends everything in clear"),
            ("disabled", "sends everything in clear"),
            ("PREFERRED", "falls back to an unencrypted connection without saying so"),
            ("REQUIRED", "checks no certificate"),
            ("sometimes", "not one MySQL knows"),
        ] {
            for host in ["127.0.0.1", "db.example.com"] {
                let e = MySqlUrl::parse(&format!("mysql://u:p@{host}/app?ssl-mode={mode}&{CA}")).unwrap_err();
                assert!(e.contains(words), "{host} {mode}: {e}");
            }
        }
        let e = MySqlUrl::parse(&format!("mysql://u:p@db.example.com/app?ssl-mode=VERIFY_CA&{CA}")).unwrap_err();
        assert!(e.contains("its host is not this machine") && e.contains("only ssl-mode=VERIFY_IDENTITY") && !e.contains("db.example.com"), "{e}");
        let e = MySqlUrl::parse("mysql://u:p@10.1.2.3/app?ssl-mode=VERIFY_CA&ssl-ca=/x.pem").unwrap_err();
        assert!(e.contains("not this machine"), "{e}");
        let e = MySqlUrl::parse("mysql://u:p@127.0.0.1/app?ssl-mode=VERIFY_CA").unwrap_err();
        assert!(e.contains("without ssl-ca"), "{e}");
    }

    #[test]
    fn sockets_are_strict() {
        let refused = |url: &str, words: &str| {
            let e = MySqlUrl::parse(url).unwrap_err();
            assert!(e.contains(words), "{url}: {e}");
        };
        refused("mysql://u:p@127.0.0.1/app?socket=/tmp/m.sock", "a host other than localhost, or with a port");
        refused("mysql://u:p@:3306/app?socket=/tmp/m.sock", "a host other than localhost, or with a port");
        refused("mysql://u:p@localhost:3306/app?socket=/tmp/m.sock", "a host other than localhost, or with a port");
        refused("mysql://u:p@/app?socket=/tmp/m.sock&ssl-mode=VERIFY_CA", "over a Unix socket");
        refused("mysql://u:p@/app?socket=/tmp/m.sock&ssl-ca=/x", "over a Unix socket");
        refused("mysql://u:p@/app?socket=m.sock", "not absolute");
        refused("mysql://u:p@/app?socket=/tmp/m.sock&socket-peer-uid=-1", "not a user id");
        refused("mysql://u:p@/app?socket=/tmp/m.sock&socket-peer-uid=4294967296", "not a user id");
        refused("mysql://u:p@/app?socket=/tmp/m.sock&socket-peer-uid=", "not a user id");
        refused("mysql://u:p@127.0.0.1/app?ssl-mode=VERIFY_CA&ssl-ca=/x&socket-peer-uid=5", "without a socket");
        let u = MySqlUrl::parse("mysql://u:p@/app?socket=%2Ftmp%2Fa%20b.sock").unwrap();
        assert_eq!(u.place, Place::Socket { path: "/tmp/a b.sock".into(), peer_uid: None });
        assert_eq!(u.clone().with_peer_uid(501).place, Place::Socket { path: "/tmp/a b.sock".into(), peer_uid: Some(501) });
    }

    #[test]
    fn demands_chopmark_cannot_meet_are_refused_by_name() {
        for (param, words) in [
            ("password=x", "user part"),
            ("user=x", "user part"),
            ("ssl-cert=/c", "client certificate"),
            ("get-server-public-key=1", "RSA key"),
            ("allowPublicKeyRetrieval=true", "RSA key"),
            ("local-infile=1", "read a file"),
            ("allowLoadLocalInfile=true", "read a file"),
            ("multi-statements=1", "one statement at a time"),
            ("allowMultiQueries=true", "one statement at a time"),
            ("enable-cleartext-plugin=1", "in clear"),
            ("compress=1", "compress"),
            ("schema=app", "does not know"),
        ] {
            let e = MySqlUrl::parse(&format!("mysql://u:p@127.0.0.1/app?ssl-mode=VERIFY_CA&{CA}&{param}")).unwrap_err();
            assert!(e.contains(words), "{param}: {e}");
        }
        let e = MySqlUrl::parse(&format!("mysql://u:p@127.0.0.1/app?ssl-mode=VERIFY_CA&{CA}&ssl-mode=VERIFY_IDENTITY")).unwrap_err();
        assert!(e.contains("\"ssl-mode\" twice"), "{e}");
        for bad in [
            "postgres://u:p@h/db",
            "mysql://:p@/app?socket=/tmp/m.sock",
            "mysql://@/app?socket=/tmp/m.sock",
            "mysql:///app?socket=/tmp/m.sock",
            "mysql://u:p@h1,h2/app?ssl-mode=VERIFY_IDENTITY",
            "mysql://u:p@::1/app?ssl-mode=VERIFY_IDENTITY",
            "mysql://u:p@[::1]x/app?ssl-mode=VERIFY_IDENTITY",
            "mysql://u:p@[nothex]/app?ssl-mode=VERIFY_IDENTITY",
            "mysql://u:p@h:0/app?ssl-mode=VERIFY_IDENTITY",
            "mysql://u:p@h:65536/app?ssl-mode=VERIFY_IDENTITY",
            "mysql://u:p@h:+1/app?ssl-mode=VERIFY_IDENTITY",
            "mysql://u:p@h:/app?ssl-mode=VERIFY_IDENTITY",
            "mysql://u:p@h_x/app?ssl-mode=VERIFY_IDENTITY",
            "mysql://u:p@h/a/b?ssl-mode=VERIFY_IDENTITY",
            "mysql://u:p@h/app#x",
            "mysql://u:p@h/app?ssl-mode=VERIFY_IDENTITY&ssl-ca=",
            "mysql://u%00x:p@/app?socket=/tmp/m.sock",
            "mysql://u:p@/a%00b?socket=/tmp/m.sock",
            "mysql://u:p%zz@/app?socket=/tmp/m.sock",
            "mysql://u:p @/app?socket=/tmp/m.sock",
        ] {
            assert!(MySqlUrl::parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn no_refusal_and_no_debug_shows_any_part_of_a_password() {
        let secret = ["Zq7xWvKp", "Pt9LmQr"];
        for url in [
            "mysql://owner:Zq7xWvKp/Pt9LmQr@127.0.0.1:1/app?ssl-mode=VERIFY_CA",
            "mysql://owner:Zq7xWvKp?Pt9LmQr@127.0.0.1:1/app",
            "mysql://owner:Zq7xWvKp@127.0.0.1/app?Pt9LmQr",
            "mysql://owner:Zq7xWvKp@127.0.0.1/app?ssl-mode=Pt9LmQr",
            "mysql://owner:Zq7xWvKp@127.0.0.1/app?x=Pt9LmQr",
            "mysql://owner:Zq7xWvKp@127.0.0.1/app?Pt9LmQr=1&Pt9LmQr=2",
            "mysql://owner:Zq7xWvKp@127.0.0.1:Pt9LmQr/app",
            "mysql://owner:Zq7xWvKp@[::1]Pt9LmQr/app",
            "mysql://owner:Zq7xWvKp@127.0.0.1/app?socket-peer-uid=Pt9LmQr",
            "mysql://owner:Zq7xWvKp%00Pt9LmQr@/app?socket=/tmp/m.sock",
            "mysql://owner:Zq7xWvKp%zzPt9LmQr@/app?socket=/tmp/m.sock",
            "mysql://owner:Zq7xWvKp@127.0.0.1/app?password=Pt9LmQr",
            "mysql://owner:Zq7xWvKp@127.0.0.1/app#Pt9LmQr",
            "mysql://owner:Zq7xWvKp@/app?ssl-mode=Pt9LmQr",
            "mysql://Zq7xWvKp:Pt9LmQr/app",
        ] {
            let e = MySqlUrl::parse(url).expect_err(url);
            for part in secret {
                assert!(!e.contains(part), "{url}: {e}");
            }
        }
        let ok = MySqlUrl::parse("mysql://owner:Zq7xWvKp@/app?socket=/tmp/m.sock").unwrap();
        for text in [format!("{ok:?}"), ok.describe(), format!("{:?}", ok.password())] {
            assert!(!text.contains("Zq7xWvKp"), "{text}");
        }
        assert_eq!(ok.describe(), "app over the socket /tmp/m.sock as owner");
        let t = MySqlUrl::parse(&format!("mysql://u:Zq7xWvKp@[::1]:3307/app?ssl-mode=VERIFY_CA&{CA}")).unwrap();
        assert_eq!(t.describe(), "app on [::1]:3307 (TLS, VERIFY_CA) as u");
    }

    #[test]
    fn role_addresses_keep_only_where_and_how_to_connect() {
        let owner = MySqlUrl::parse(&format!("mysql://root:owner-secret@127.0.0.1:33306/app?ssl-mode=VERIFY_CA&{CA}")).unwrap();
        let url = owner.role_url("chopmark_reader", "a/b c@d");
        assert_eq!(url, "mysql://chopmark_reader:a%2Fb%20c%40d@127.0.0.1:33306/app?ssl-mode=VERIFY_CA&ssl-ca=%2Fvar%2Flib%2Fmysql%2Fca.pem");
        assert!(!url.contains("owner-secret") && !url.contains("root"));
        let back = MySqlUrl::parse(&url).unwrap();
        assert_eq!((back.user.as_str(), back.password().unwrap().expose(), back.place.clone()), ("chopmark_reader", &b"a/b c@d"[..], owner.place.clone()));

        let socket = MySqlUrl::parse("mysql://root@/app?socket=/tmp/mysql.sock").unwrap().with_peer_uid(74);
        let url = socket.role_url("chopmark_writer", "pw");
        assert_eq!(url, "mysql://chopmark_writer:pw@localhost/app?socket=%2Ftmp%2Fmysql.sock&socket-peer-uid=74");
        assert_eq!(MySqlUrl::parse(&url).unwrap().place, socket.place);

        let v6 = MySqlUrl::parse("mysql://o:s@[::1]:3307?ssl-mode=VERIFY_IDENTITY").unwrap();
        let url = v6.role_url("r", "p");
        assert_eq!(url, "mysql://r:p@[::1]:3307/?ssl-mode=VERIFY_IDENTITY");
        assert_eq!(MySqlUrl::parse(&url).unwrap().place, v6.place);
    }

    #[test]
    fn secrets_are_wiped_and_hidden() {
        let mut v = b"hunter2".to_vec();
        wipe(&mut v);
        assert_eq!(v, vec![0u8; 7]);
        let s = Secret::new(b"hunter2".to_vec());
        assert_eq!(format!("{s:?}"), "Secret(<hidden>)");
        assert!(!s.is_empty());
    }
}
