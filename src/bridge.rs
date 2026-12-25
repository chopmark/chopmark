// The stdio bridge, `chopmark mcp` (rulings S1-1 to S1-11; the exact shapes are those of the test
// author's RULINGS-T13.md). It reads MCP messages from standard input, one per line, sends each to
// the chopmark serve that already runs on this machine, and writes serve's answers to standard
// output, one per line, as serve wrote them. It has no tools of its own and decides nothing: serve
// checks the token, applies the limits and runs the tools.
//
// It holds three things: serve's MCP address, the agent token, and the session id of serve's answer
// to `initialize`, which it sends back so that serve knows this client's name. It never opens
// Chopmark's data directory or config.json, never connects to a database, never starts or stops
// serve, and talks only to a loopback address, over plain http, with the small client below,
// written for this one job: one request per message, with Content-Length, no redirects, no proxies,
// no second lookup of the name between its check and the connection.

use base64::Engine;
use serde::Deserializer;
use serde::de::{DeserializeSeed, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde_json::{Value, json};
use std::fmt;
use std::io::Read;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt as _};
use tokio::net::TcpStream;
use tokio::time::{Instant, timeout_at};

/// Serve's default address. config.json is never read for another one.
pub const DEFAULT_URL: &str = "http://localhost:7420/mcp";

/// The largest line sent: serve's own limit on one MCP request.
pub const MAX_REQUEST: usize = crate::web::MAX_MCP_BODY;

/// Serve's default port, left out of the command that starts it.
const DEFAULT_PORT: u16 = 7420;

/// At most this many requests wait for serve at once; the next line waits to be read.
const IN_FLIGHT: usize = 8;

/// A token file is read up to this many bytes; a longer one does not hold a token.
const TOKEN_FILE_BYTES: usize = 4096;

/// A token is at most this many characters.
const TOKEN_CHARS: usize = 512;

/// The bridge's own answers are JSON-RPC errors with this one code.
const CODE: i64 = -32000;

/// How long the bridge waits, and how much it takes, for one answer of serve's.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Bounds {
    /// To make the connection.
    pub connect: Duration,
    /// For the answer's head (status line and headers), from when the request starts to go out.
    pub answer_head: Duration,
    /// For the answer's body, from when its head is whole.
    pub answer_body: Duration,
    /// The longest head.
    pub head_bytes: usize,
    /// The longest body passed on.
    pub answer_bytes: usize,
}

impl Default for Bounds {
    /// Serve waits 10 s for a request's headers and 10 s for its body; 120 s for an answer to start
    /// covers the longest call serve makes for an agent (MySQL's write timeout of 60 s), with room.
    fn default() -> Bounds {
        Bounds {
            connect: Duration::from_secs(5),
            answer_head: Duration::from_secs(120),
            answer_body: Duration::from_secs(10),
            head_bytes: 64 * 1024,
            answer_bytes: 64 * 1024 * 1024,
        }
    }
}

/// A checked address of serve's MCP endpoint.
pub struct Endpoint {
    /// The address as the bridge's sentences give it: `http://<host>:<port>/mcp`.
    pub url: String,
    /// The Host header: `<host>:<port>`.
    pub host: String,
    /// Where it connects, in order: loopback addresses only.
    pub addresses: Vec<SocketAddr>,
}

// ---- the address (ruling S1-3) ------------------------------------------------------------------

const NOT_HTTP: &str = "it is not an http:// address";
const USER: &str = "it names a user or a password";
const NOT_LOOPBACK: &str = "its host is not localhost, 127.0.0.1 or [::1]";
const BAD_PORT: &str = "its port is not a number from 1 to 65535";
const BAD_PATH: &str = "its path is not /mcp, with nothing after it";
const UNRESOLVED: &str = "localhost does not resolve to 127.0.0.1 or ::1 on this machine";

#[derive(Clone, Copy, PartialEq)]
enum Host {
    Localhost,
    V4,
    V6,
}

/// The host and port of an address the bridge accepts, or the first reason it does not, in the
/// ruled order. The host is compared as written: no parser rewrites it first, and no other name is
/// looked up.
fn parse(url: &str) -> Result<(Host, u16), &'static str> {
    let rest = match url.get(..7) {
        Some(scheme) if scheme.eq_ignore_ascii_case("http://") => &url[7..],
        _ => return Err(NOT_HTTP),
    };
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (authority, path) = rest.split_at(end);
    if authority.contains('@') {
        return Err(USER);
    }
    let (host, port) = if authority.starts_with('[') {
        match authority.find(']') {
            Some(close) => authority.split_at(close + 1),
            None => return Err(NOT_LOOPBACK),
        }
    } else {
        authority.split_at(authority.find(':').unwrap_or(authority.len()))
    };
    let host = if host.eq_ignore_ascii_case("localhost") {
        Host::Localhost
    } else if host == "127.0.0.1" {
        Host::V4
    } else if host == "[::1]" {
        Host::V6
    } else {
        return Err(NOT_LOOPBACK);
    };
    let port = if port.is_empty() {
        80
    } else {
        match port.strip_prefix(':') {
            Some(d) if !d.is_empty() && d.len() <= 5 && d.bytes().all(|b| b.is_ascii_digit()) => match d.parse::<u32>() {
                Ok(n) if (1..=65535).contains(&n) => n as u16,
                _ => return Err(BAD_PORT),
            },
            _ => return Err(BAD_PORT),
        }
    };
    if path != "/mcp" {
        return Err(BAD_PATH);
    }
    Ok((host, port))
}

/// Whether the address names `localhost`, so that the caller resolves it (once) before `endpoint`.
pub fn names_localhost(url: &str) -> bool {
    matches!(parse(url), Ok((Host::Localhost, _)))
}

/// What `localhost` resolves to on this machine, asked once; nothing when the lookup fails.
pub fn resolve_localhost() -> Vec<IpAddr> {
    use std::net::ToSocketAddrs;
    ("localhost", 0u16).to_socket_addrs().map(|found| found.map(|a| a.ip()).collect()).unwrap_or_default()
}

/// Ruling S1-3. `which` is "--url", "CHOPMARK_MCP_URL" or "default"; `localhost` is what the name
/// resolves to here (the caller resolves it once). Err: the sentence after "chopmark: ". The refused
/// address is never repeated: it may hold a user, a password or a token.
pub fn endpoint(url: &str, which: &str, localhost: &[IpAddr]) -> Result<Endpoint, String> {
    let refuse = |reason: &str| {
        let said = match which {
            "--url" => "the address given with --url",
            "CHOPMARK_MCP_URL" => "the address in CHOPMARK_MCP_URL",
            _ => "its default address, http://localhost:7420/mcp",
        };
        format!(
            "chopmark mcp will not use {said}: {reason}. It talks only to chopmark serve on this machine, over http, at localhost, 127.0.0.1 or [::1], as in http://localhost:7420/mcp."
        )
    };
    let (host, port) = parse(url).map_err(refuse)?;
    let v4 = IpAddr::V4(Ipv4Addr::LOCALHOST);
    let v6 = IpAddr::V6(Ipv6Addr::LOCALHOST);
    let (name, ips) = match host {
        Host::Localhost => {
            let mut ips: Vec<IpAddr> = Vec::new();
            for ip in localhost.iter().copied().filter(|ip| *ip == v4 || *ip == v6) {
                if !ips.contains(&ip) {
                    ips.push(ip);
                }
            }
            ("localhost", ips)
        }
        Host::V4 => ("127.0.0.1", vec![v4]),
        Host::V6 => ("[::1]", vec![v6]),
    };
    if ips.is_empty() {
        return Err(refuse(UNRESOLVED));
    }
    let host = format!("{name}:{port}");
    Ok(Endpoint { url: format!("http://{host}/mcp"), host, addresses: ips.into_iter().map(|ip| SocketAddr::new(ip, port)).collect() })
}

// ---- the token (ruling S1-2) --------------------------------------------------------------------

const NO_TOKEN: &str = "chopmark mcp has no agent token, so it sent nothing to chopmark serve. Set CHOPMARK_AGENT_TOKEN to the agent token from chopmark init, or CHOPMARK_AGENT_TOKEN_FILE to the path of a file that holds it, in this MCP server's settings, then start the MCP client again.";
const BOTH: &str = "chopmark mcp was given both CHOPMARK_AGENT_TOKEN and CHOPMARK_AGENT_TOKEN_FILE, so it sent nothing to chopmark serve. Set only one of them, then start the MCP client again.";
const BAD_VARIABLE: &str = "CHOPMARK_AGENT_TOKEN does not hold an agent token (one line of letters, digits and - _ . ~ + / =), so chopmark mcp sent nothing to chopmark serve. Set it to the agent token from chopmark init, then start the MCP client again.";

fn unreadable_file(path: &str) -> String {
    format!(
        "chopmark mcp could not read the file that CHOPMARK_AGENT_TOKEN_FILE names ({path}), so it sent nothing to chopmark serve. Check the path, and that this user may read the file, then start the MCP client again."
    )
}

fn bad_file(path: &str) -> String {
    format!(
        "The file that CHOPMARK_AGENT_TOKEN_FILE names ({path}) does not hold an agent token (one line of letters, digits and - _ . ~ + / =), so chopmark mcp sent nothing to chopmark serve. Put the agent token from chopmark init in it, then start the MCP client again."
    )
}

/// A token: the text with ASCII white space removed at both ends, then 1 to 512 characters of the
/// set serve takes in its header. Anything else could add to the request's headers.
fn token(bytes: &[u8]) -> Option<String> {
    let space = |b: &u8| matches!(b, b' ' | b'\t' | b'\r' | b'\n');
    let start = bytes.iter().position(|b| !space(b))?;
    let end = bytes.iter().rposition(|b| !space(b))? + 1;
    let text = &bytes[start..end];
    let fits = text.len() <= TOKEN_CHARS && text.iter().all(|b| b.is_ascii_alphanumeric() || b"-_.~+/=".contains(b));
    if fits { String::from_utf8(text.to_vec()).ok() } else { None }
}

/// The token file's first bytes, at most one more than a token file may hold. It is opened without
/// waiting, so a named pipe with no writer is read as empty rather than holding the start.
fn read_token_file(path: &std::path::Path) -> std::io::Result<Vec<u8>> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let mut bytes = Vec::new();
    options.open(path)?.take(TOKEN_FILE_BYTES as u64 + 1).read_to_end(&mut bytes)?;
    Ok(bytes)
}

/// The agent token from the environment, read once at start, or the sentence each request gets.
/// It is never taken from an argument, and never written anywhere but the request's header.
pub fn token_from_environment() -> Result<String, String> {
    let set = |name: &str| std::env::var_os(name).filter(|v| !v.is_empty());
    match (set("CHOPMARK_AGENT_TOKEN"), set("CHOPMARK_AGENT_TOKEN_FILE")) {
        (Some(_), Some(_)) => Err(BOTH.into()),
        (None, None) => Err(NO_TOKEN.into()),
        (Some(value), None) => value.to_str().and_then(|v| token(v.as_bytes())).ok_or_else(|| BAD_VARIABLE.into()),
        (None, Some(path)) => {
            let shown = crate::term::visible(&path.to_string_lossy());
            let bytes = read_token_file(std::path::Path::new(&path)).map_err(|_| unreadable_file(&shown))?;
            if bytes.len() > TOKEN_FILE_BYTES {
                return Err(bad_file(&shown));
            }
            token(&bytes).ok_or_else(|| bad_file(&shown))
        }
    }
}

// ---- what the bridge reads in a line (RULINGS-T13.md, section 4) --------------------------------

/// What the bridge reads in a line, and nothing more: whether it is an object, its id, whether it is
/// a notification, and the three values a request of the 2026-07-28 revision mirrors into headers.
/// A key given twice counts as serve counts it: the last one.
#[derive(Default)]
struct Peek {
    object: bool,
    has_id: bool,
    /// The top-level id when it is a string or an integer, else null.
    id: Value,
    method: Option<String>,
    /// params._meta["io.modelcontextprotocol/protocolVersion"], when a string.
    version: Option<String>,
    /// params.name, when a string.
    name: Option<String>,
}

impl Peek {
    /// A whole line. A line that is not valid JSON has no id and is no notification.
    fn of(line: &[u8]) -> Peek {
        let mut peek = Peek::default();
        let mut de = serde_json::Deserializer::from_slice(line);
        let read = Top(&mut peek).deserialize(&mut de).is_ok() && de.end().is_ok();
        if read { peek } else { Peek::default() }
    }

    /// The id of a line cut at MAX_REQUEST bytes: the value of a top-level `id` member that ends
    /// before the cut, else null. ".e" after the cut ends any number, string or word there with an
    /// error, so an id the cut went through is never taken for a shorter one.
    fn id_before_cut(line: &[u8]) -> Value {
        let mut prefix = Vec::with_capacity(MAX_REQUEST + 2);
        prefix.extend_from_slice(&line[..MAX_REQUEST.min(line.len())]);
        prefix.extend_from_slice(b".e");
        let mut peek = Peek::default();
        let _ = Top(&mut peek).deserialize(&mut serde_json::Deserializer::from_slice(&prefix));
        peek.id
    }

    /// An object with a string `method` and no `id` member.
    fn notification(&self) -> bool {
        self.object && !self.has_id && self.method.is_some()
    }
}

/// A value read only when it is a string or an integer; anything else is read past, not kept.
enum Scalar {
    Text(String),
    Integer(Value),
    Other,
}

impl Scalar {
    fn text(self) -> Option<String> {
        match self {
            Scalar::Text(t) => Some(t),
            _ => None,
        }
    }
}

struct ScalarVisitor;

impl<'de> Visitor<'de> for ScalarVisitor {
    type Value = Scalar;
    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a JSON value")
    }
    fn visit_str<E>(self, v: &str) -> Result<Scalar, E> {
        Ok(Scalar::Text(v.to_string()))
    }
    fn visit_string<E>(self, v: String) -> Result<Scalar, E> {
        Ok(Scalar::Text(v))
    }
    fn visit_i64<E>(self, v: i64) -> Result<Scalar, E> {
        Ok(Scalar::Integer(Value::from(v)))
    }
    fn visit_u64<E>(self, v: u64) -> Result<Scalar, E> {
        Ok(Scalar::Integer(Value::from(v)))
    }
    fn visit_f64<E>(self, _: f64) -> Result<Scalar, E> {
        Ok(Scalar::Other)
    }
    fn visit_bool<E>(self, _: bool) -> Result<Scalar, E> {
        Ok(Scalar::Other)
    }
    fn visit_unit<E>(self) -> Result<Scalar, E> {
        Ok(Scalar::Other)
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Scalar, A::Error> {
        while seq.next_element::<IgnoredAny>()?.is_some() {}
        Ok(Scalar::Other)
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Scalar, A::Error> {
        while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
        Ok(Scalar::Other)
    }
}

impl<'de> serde::Deserialize<'de> for Scalar {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Scalar, D::Error> {
        d.deserialize_any(ScalarVisitor)
    }
}

/// The methods of a visitor that reads past any value but an object.
macro_rules! past_anything_but_an_object {
    () => {
        fn visit_str<E>(self, _: &str) -> Result<(), E> {
            Ok(())
        }
        fn visit_i64<E>(self, _: i64) -> Result<(), E> {
            Ok(())
        }
        fn visit_u64<E>(self, _: u64) -> Result<(), E> {
            Ok(())
        }
        fn visit_f64<E>(self, _: f64) -> Result<(), E> {
            Ok(())
        }
        fn visit_bool<E>(self, _: bool) -> Result<(), E> {
            Ok(())
        }
        fn visit_unit<E>(self) -> Result<(), E> {
            Ok(())
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
            while seq.next_element::<IgnoredAny>()?.is_some() {}
            Ok(())
        }
    };
}

/// The line itself. Fields are set as they are read, so a line cut short keeps what came before.
struct Top<'a>(&'a mut Peek);

impl<'de> DeserializeSeed<'de> for Top<'_> {
    type Value = ();
    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<(), D::Error> {
        d.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for Top<'_> {
    type Value = ();
    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a JSON value")
    }
    past_anything_but_an_object!();
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
        self.0.object = true;
        while let Some(key) = map.next_key::<String>()? {
            match key.as_str() {
                "id" => {
                    let id = match map.next_value::<Scalar>()? {
                        Scalar::Text(t) => Value::String(t),
                        Scalar::Integer(n) => n,
                        Scalar::Other => Value::Null,
                    };
                    self.0.has_id = true;
                    self.0.id = id;
                }
                "method" => self.0.method = map.next_value::<Scalar>()?.text(),
                "params" => {
                    self.0.version = None;
                    self.0.name = None;
                    map.next_value_seed(Params(&mut *self.0))?;
                }
                _ => {
                    map.next_value::<IgnoredAny>()?;
                }
            }
        }
        Ok(())
    }
}

/// `params`: its `name` and its `_meta`.
struct Params<'a>(&'a mut Peek);

impl<'de> DeserializeSeed<'de> for Params<'_> {
    type Value = ();
    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<(), D::Error> {
        d.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for Params<'_> {
    type Value = ();
    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a JSON value")
    }
    past_anything_but_an_object!();
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
        while let Some(key) = map.next_key::<String>()? {
            match key.as_str() {
                "name" => self.0.name = map.next_value::<Scalar>()?.text(),
                "_meta" => {
                    self.0.version = None;
                    map.next_value_seed(Meta(&mut *self.0))?;
                }
                _ => {
                    map.next_value::<IgnoredAny>()?;
                }
            }
        }
        Ok(())
    }
}

/// `params._meta`: its protocol version.
struct Meta<'a>(&'a mut Peek);

impl<'de> DeserializeSeed<'de> for Meta<'_> {
    type Value = ();
    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<(), D::Error> {
        d.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for Meta<'_> {
    type Value = ();
    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a JSON value")
    }
    past_anything_but_an_object!();
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
        while let Some(key) = map.next_key::<String>()? {
            if key == "io.modelcontextprotocol/protocolVersion" {
                self.0.version = map.next_value::<Scalar>()?.text();
            } else {
                map.next_value::<IgnoredAny>()?;
            }
        }
        Ok(())
    }
}

// ---- the bridge ---------------------------------------------------------------------------------

/// What came of one request, apart from serve's own JSON answers.
#[derive(Clone, Debug, PartialEq)]
enum Said {
    Down,
    /// No connection could be opened, for a reason of this machine's: the system's words for it.
    NoConnect(String),
    Token,
    Busy,
    /// Serve's HTTP layer refused the request before its MCP endpoint saw it: the status and why.
    Refused(u16, &'static str),
    NotServe,
    Cut,
    Slow,
    BigAnswer,
    /// A mirrored header value too long to send: which part.
    Long(&'static str),
}

enum Outcome {
    /// Serve's answer, to be passed on as it is, with its status and the session id in its head.
    Pass { status: u16, body: Vec<u8>, session: Option<String> },
    /// 202 with no body: a notification serve accepted.
    Accepted,
    Said(Said),
}

const TAIL: &str = "if the request proposed a change, the person's review page shows whether it was recorded.";
const BIG_REQUEST: &str = "This request is larger than 4 MiB, the most chopmark serve takes in one request, so chopmark mcp did not send it. Send a smaller request.";
const SERVE_401: &[u8] = b"A valid bearer token is required.\n";
const SERVE_503: &[u8] = b"Chopmark is serving as many connections as it allows. Try again in a few seconds.\n";

/// Serve's HTTP layer's own refusals of a request, before its MCP endpoint sees it: the status, the
/// body exactly, and what it means. hyper answers a head over its limit with 431 and no body.
const SERVE_REFUSALS: [(u16, &[u8], &str); 4] = [
    (400, b"The request body could not be read.\n", "it could not read the request's body"),
    (408, b"The request body took too long to arrive.\n", "the request's body took too long to arrive"),
    (413, b"The request body is too large.\n", "the request's body is larger than it takes"),
    (431, b"", "the request's headers are larger than it takes"),
];

/// The longest mirrored header value sent, as sent (after its base64 form when that applies).
const HEADER_VALUE: usize = 16 * 1024;

/// The Mcp-Session-Id of an answer: exactly one, of visible ASCII, as the protocol asks, and no
/// longer than a header value the bridge sends. Anything else is no session id, so no answer can
/// add to a later request's headers.
fn session_id(values: &[&[u8]]) -> Option<String> {
    let [id] = values else { return None };
    let fits = !id.is_empty() && id.len() <= HEADER_VALUE && id.iter().all(|b| (0x21..=0x7e).contains(b));
    if fits { String::from_utf8(id.to_vec()).ok() } else { None }
}

/// The longest reason of a connection that could not be opened, in characters.
const REASON_CHARS: usize = 200;

pub struct Bridge {
    endpoint: Endpoint,
    token: Result<String, String>,
    program: String,
    bounds: Bounds,
    /// The session id of serve's last answer to `initialize`, when it gave one. It holds the
    /// client's name and gives no access (mcp.rs).
    session: Mutex<Option<String>>,
}

impl Bridge {
    /// `token`: the token, or the sentence of its problem. `program`: the words that run Chopmark,
    /// for the command that starts serve.
    pub fn new(endpoint: Endpoint, token: Result<String, String>, program: &str, bounds: Bounds) -> Bridge {
        Bridge { endpoint, token, program: program.to_string(), bounds, session: Mutex::new(None) }
    }

    /// One line read from standard input, without its line end: the line to write (without "\n"),
    /// or None. A line over MAX_REQUEST bytes is one the reader cut there.
    pub async fn answer(&self, line: &[u8]) -> Option<Vec<u8>> {
        if line.len() > MAX_REQUEST {
            let sentence = match &self.token {
                Err(problem) => problem.as_str(),
                Ok(_) => BIG_REQUEST,
            };
            return Some(own_error(Peek::id_before_cut(line), sentence));
        }
        if line.iter().all(|b| matches!(b, b' ' | b'\t' | b'\r' | b'\n')) {
            return None;
        }
        let peek = Peek::of(line);
        let token = match &self.token {
            Ok(token) => token,
            Err(problem) => return (!peek.notification()).then(|| own_error(peek.id, problem)),
        };
        let mirrored = mirrored(&peek);
        if let Some((_, part, _)) = mirrored.iter().find(|(_, _, value)| value.len() > HEADER_VALUE) {
            return (!peek.notification()).then(|| own_error(peek.id.clone(), &self.sentence(Said::Long(*part))));
        }
        // `initialize` begins a session, so it carries none.
        let begins = peek.method.as_deref() == Some("initialize");
        let session = if begins { None } else { self.session.lock().expect("session").clone() };
        let said = match self.exchange(token, line, &mirrored, session.as_deref()).await {
            Outcome::Pass { status, body, session } => {
                // Kept before the answer is written, so the client's next request carries it.
                if begins && status == 200 {
                    *self.session.lock().expect("session") = session;
                }
                return Some(body);
            }
            Outcome::Accepted if peek.notification() => return None,
            Outcome::Accepted => Said::NotServe,
            Outcome::Said(said) => said,
        };
        (!peek.notification()).then(|| own_error(peek.id.clone(), &self.sentence(said)))
    }

    fn sentence(&self, said: Said) -> String {
        let url = &self.endpoint.url;
        match said {
            Said::Down => {
                let port = self.endpoint.addresses.first().map_or(DEFAULT_PORT, SocketAddr::port);
                let port = if port == DEFAULT_PORT { String::new() } else { format!(" --port {port}") };
                format!(
                    "Nothing answers at {url}, so chopmark serve is not running at that address, and this request was not sent. To start serve, run {} serve{port} in a terminal, with the --dir you gave chopmark init if you gave one. If serve is running at another address, set CHOPMARK_MCP_URL to the address it prints under Agent. chopmark mcp tries again with the next request.",
                    self.program
                )
            }
            Said::NoConnect(reason) => format!("chopmark mcp could not open a connection to {url} ({reason}), so this request was not sent. Send it again in a moment."),
            Said::Refused(code, reason) => format!(
                "chopmark serve at {url} refused this request with HTTP status {code} before its MCP endpoint saw it: {reason}. Nothing was carried out. Send it again; if it is refused again, send a smaller request."
            ),
            Said::Long(part) => format!("This request's {part} is longer than chopmark mcp can send in a header (16 KiB), so it was not sent. Send it with a shorter {part}."),
            Said::Token => format!(
                "chopmark serve at {url} refused the agent token, so it did not carry out this request. The token chopmark mcp was given is not this installation's: it may be from an earlier chopmark init, since init --replace makes a new one. Give chopmark mcp the agent token from the latest chopmark init, then start the MCP client again."
            ),
            Said::Busy => format!("chopmark serve at {url} is serving as many connections as it allows, so it did not take this request. Send it again in a few seconds."),
            Said::NotServe => format!(
                "The answer from {url} to this request is not one that chopmark serve's MCP endpoint gives, so chopmark mcp did not pass it on. If chopmark serve is not at that address, set CHOPMARK_MCP_URL to the address it prints under Agent. If it is, it may have carried the request out: {TAIL}"
            ),
            Said::Cut => format!(
                "The connection to {url} ended before a whole answer to this request arrived, so chopmark mcp has no answer to pass on. If chopmark serve is at that address, it may have carried the request out: {TAIL}"
            ),
            Said::Slow => format!(
                "{url} did not finish its answer to this request in time (chopmark mcp waits {} seconds for an answer to start, then {} seconds for the rest), so chopmark mcp stopped waiting. If chopmark serve is at that address, it may still carry the request out: {TAIL}",
                self.bounds.answer_head.as_secs(),
                self.bounds.answer_body.as_secs()
            ),
            Said::BigAnswer => format!(
                "The answer from {url} to this request is larger than {} MiB, the most chopmark mcp passes on, so it was not passed on. If chopmark serve is at that address, it may have carried the request out: {TAIL}",
                self.bounds.answer_bytes / (1024 * 1024)
            ),
        }
    }

    /// The request's head: the ruled headers, and for a request of the 2026-07-28 revision the
    /// three it mirrors from its body. `session`: the session id serve gave, sent as it came.
    fn head(&self, token: &str, length: usize, mirrored: &[(&str, &str, String)], session: Option<&str>) -> String {
        let mut head = format!(
            "POST /mcp HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: {length}\r\n",
            self.endpoint.host
        );
        for (name, _, value) in mirrored {
            head.push_str(&format!("{name}: {value}\r\n"));
        }
        if let Some(id) = session {
            head.push_str(&format!("Mcp-Session-Id: {id}\r\n"));
        }
        head.push_str("Connection: close\r\n\r\n");
        head
    }

    /// One request on a connection of its own, and what came of it.
    async fn exchange(&self, token: &str, line: &[u8], mirrored: &[(&str, &str, String)], session: Option<&str>) -> Outcome {
        let connect_by = Instant::now() + self.bounds.connect;
        let mut connected = None;
        // Each address tried ends as nothing there (refused, or no answer in time), unreachable
        // from here, or failed on this machine. Serve is said not to run there only when something
        // was nothing there and nothing failed.
        let mut nothing_there = false;
        let mut failed = false;
        let mut reason: Option<String> = None;
        for address in &self.endpoint.addresses {
            match timeout_at(connect_by, TcpStream::connect(address)).await {
                Ok(Ok(stream)) => {
                    connected = Some(stream);
                    break;
                }
                Ok(Err(e)) => match Reach::of(&e) {
                    Reach::NothingThere => nothing_there = true,
                    other => {
                        failed |= other == Reach::Failed;
                        reason = Some(crate::term::visible(&e.to_string()).chars().take(REASON_CHARS).collect());
                    }
                },
                Err(_) => nothing_there = true,
            }
        }
        let Some(mut stream) = connected else {
            return Outcome::Said(match reason {
                Some(reason) if failed || !nothing_there => Said::NoConnect(reason),
                _ => Said::Down,
            });
        };
        // The head and the body go out at once, without waiting for the head to be acknowledged.
        let _ = stream.set_nodelay(true);
        let head = self.head(token, line.len(), mirrored, session);
        let sent_at = Instant::now();
        let (mut from, mut to) = stream.split();
        let reading = read_answer(&mut from, sent_at, &self.bounds);
        let writing = async {
            to.write_all(head.as_bytes()).await?;
            to.write_all(line).await?;
            to.flush().await
        };
        tokio::pin!(reading);
        tokio::pin!(writing);
        // The answer is read while the request goes out: an answer that comes before the whole
        // request was taken (serve refusing it early) is still read, and a write that fails ends
        // the exchange only when no whole answer follows.
        let mut written = false;
        loop {
            tokio::select! {
                outcome = &mut reading => return outcome,
                _ = &mut writing, if !written => written = true,
            }
        }
    }
}

/// How a connection to one address failed.
#[derive(Clone, Copy, PartialEq)]
enum Reach {
    /// Nothing listens there, or nothing answered in time.
    NothingThere,
    /// The address cannot be reached from here.
    Unreachable,
    /// Anything else, on this machine: no free file descriptor, no buffer space, permission, ...
    Failed,
}

impl Reach {
    fn of(e: &std::io::Error) -> Reach {
        use std::io::ErrorKind::*;
        match e.kind() {
            ConnectionRefused | TimedOut => Reach::NothingThere,
            AddrNotAvailable | NetworkUnreachable | HostUnreachable => Reach::Unreachable,
            _ => Reach::Failed,
        }
    }
}

/// The headers a request of the 2026-07-28 revision mirrors from its body, in the order they are
/// sent: (header, the part's name in a sentence, the value as sent). None for the 2025 revisions.
fn mirrored(peek: &Peek) -> Vec<(&'static str, &'static str, String)> {
    let mut out = Vec::new();
    if let Some(version) = &peek.version {
        out.push(("MCP-Protocol-Version", "protocol version", header_value(version)));
        if let Some(method) = &peek.method {
            out.push(("Mcp-Method", "method", header_value(method)));
            if let (Some(name), "tools/call") = (&peek.name, method.as_str()) {
                out.push(("Mcp-Name", "tool name", header_value(name)));
            }
        }
    }
    out
}

/// A header value as the 2026-07-28 revision mirrors it: as it is when every byte is printable
/// ASCII, else `=?base64?<base64 of its UTF-8>?=`. So no value can end the header or add one.
fn header_value(value: &str) -> String {
    if value.bytes().all(|b| (0x20..=0x7e).contains(&b)) {
        value.to_string()
    } else {
        format!("=?base64?{}?=", base64::engine::general_purpose::STANDARD.encode(value.as_bytes()))
    }
}

/// One of the bridge's own answers, built as serve builds its own (compact, keys in order).
fn own_error(id: Value, sentence: &str) -> Vec<u8> {
    serde_json::to_vec(&json!({ "jsonrpc": "2.0", "id": id, "error": { "code": CODE, "message": sentence } })).unwrap_or_default()
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

/// Reads one answer of serve's within the bounds, and says what it is. Only an answer as serve's
/// MCP endpoint gives one is passed on: HTTP/1.x, one Content-Length and no Transfer-Encoding, and
/// a JSON body that is one object on one line, or serve's own 401, 503 and 202.
async fn read_answer<R: AsyncRead + Unpin>(from: &mut R, sent_at: Instant, bounds: &Bounds) -> Outcome {
    let head_by = sent_at + bounds.answer_head;
    let most = bounds.head_bytes + 4;
    let mut buf: Vec<u8> = Vec::with_capacity(16 * 1024);
    let mut chunk = vec![0u8; 64 * 1024];
    let mut searched = 0;
    let end = loop {
        if let Some(at) = find(&buf[searched..], b"\r\n\r\n") {
            break searched + at;
        }
        searched = buf.len().saturating_sub(3);
        if !b"HTTP/1.".starts_with(&buf[..buf.len().min(7)]) || buf.len() >= most {
            return Outcome::Said(Said::NotServe);
        }
        let room = (most - buf.len()).min(chunk.len());
        match timeout_at(head_by, from.read(&mut chunk[..room])).await {
            Err(_) => return Outcome::Said(Said::Slow),
            Ok(Ok(0)) | Ok(Err(_)) => return Outcome::Said(Said::Cut),
            Ok(Ok(n)) => buf.extend_from_slice(&chunk[..n]),
        }
    };
    let Some(head) = Head::parse(&buf[..end]) else { return Outcome::Said(Said::NotServe) };
    if head.transfer_encoding {
        return Outcome::Said(Said::NotServe);
    }
    let [length] = head.content_length[..] else { return Outcome::Said(Said::NotServe) };
    if length.is_empty() || !length.iter().all(u8::is_ascii_digit) {
        return Outcome::Said(Said::NotServe);
    }
    let length: u64 = if length.len() > 19 { u64::MAX } else { std::str::from_utf8(length).ok().and_then(|l| l.parse().ok()).unwrap_or(u64::MAX) };
    if length > bounds.answer_bytes as u64 {
        return Outcome::Said(Said::BigAnswer);
    }
    let length = length as usize;
    let (status, json, session) = (head.status, head.json(), session_id(&head.session));
    let www_bearer = matches!(&head.www_authenticate[..], [v] if v.eq_ignore_ascii_case(b"Bearer"));
    let mut body = buf.split_off(end + 4);
    drop(buf);
    if body.len() > length {
        return Outcome::Said(Said::NotServe);
    }
    let body_by = Instant::now() + bounds.answer_body;
    while body.len() < length {
        let want = (length - body.len()).min(chunk.len());
        match timeout_at(body_by, from.read(&mut chunk[..want])).await {
            Err(_) => return Outcome::Said(Said::Slow),
            Ok(Ok(0)) | Ok(Err(_)) => return Outcome::Said(Said::Cut),
            Ok(Ok(n)) => {
                // Room grows with what arrives, never past the length: a length alone takes no memory.
                if body.capacity() - body.len() < n {
                    body.reserve_exact((length - body.len()).min(body.capacity().max(64 * 1024)));
                }
                body.extend_from_slice(&chunk[..n]);
            }
        }
    }
    match status {
        401 if www_bearer && body == SERVE_401 => Outcome::Said(Said::Token),
        503 if body == SERVE_503 => Outcome::Said(Said::Busy),
        202 if body.is_empty() => Outcome::Accepted,
        code if SERVE_REFUSALS.iter().any(|(c, b, _)| *c == code && body == *b) => {
            let reason = SERVE_REFUSALS.iter().find(|(c, _, _)| *c == code).map_or("", |(_, _, r)| r);
            Outcome::Said(Said::Refused(code, reason))
        }
        _ if json && one_object(&body) => Outcome::Pass { status, body, session },
        _ => Outcome::Said(Said::NotServe),
    }
}

/// One JSON object, UTF-8, with no CR or LF byte: one line of the protocol as it is.
fn one_object(body: &[u8]) -> bool {
    if body.contains(&b'\n') || body.contains(&b'\r') {
        return false;
    }
    let Ok(text) = std::str::from_utf8(body) else { return false };
    text.trim_start_matches([' ', '\t']).starts_with('{') && serde_json::from_str::<IgnoredAny>(text).is_ok()
}

/// The parts of an answer's head the bridge reads.
struct Head<'a> {
    status: u16,
    content_length: Vec<&'a [u8]>,
    content_type: Vec<&'a [u8]>,
    www_authenticate: Vec<&'a [u8]>,
    session: Vec<&'a [u8]>,
    transfer_encoding: bool,
}

impl<'a> Head<'a> {
    /// The status line and headers (without the blank line that ends them), or None when they are
    /// not HTTP/1.x as a server writes it.
    fn parse(bytes: &'a [u8]) -> Option<Head<'a>> {
        let mut lines = Vec::new();
        let mut rest = bytes;
        while let Some(at) = find(rest, b"\r\n") {
            lines.push(&rest[..at]);
            rest = &rest[at + 2..];
        }
        lines.push(rest);
        let status_line = lines.first()?;
        let after = status_line.strip_prefix(b"HTTP/1.1 ").or_else(|| status_line.strip_prefix(b"HTTP/1.0 "))?;
        let (code, reason) = (after.get(..3)?, &after[3..]);
        if !code.iter().all(u8::is_ascii_digit) || !(reason.is_empty() || reason[0] == b' ') {
            return None;
        }
        let mut head = Head {
            status: std::str::from_utf8(code).ok()?.parse().ok()?,
            content_length: Vec::new(),
            content_type: Vec::new(),
            www_authenticate: Vec::new(),
            session: Vec::new(),
            transfer_encoding: false,
        };
        for line in &lines[1..] {
            if line.iter().any(|b| matches!(b, b'\r' | b'\n' | 0)) {
                return None;
            }
            let colon = line.iter().position(|b| *b == b':')?;
            let name = &line[..colon];
            if name.is_empty() || !name.iter().all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(b)) {
                return None;
            }
            let value = line[colon + 1..].trim_ascii();
            if name.eq_ignore_ascii_case(b"content-length") {
                head.content_length.push(value);
            } else if name.eq_ignore_ascii_case(b"content-type") {
                head.content_type.push(value);
            } else if name.eq_ignore_ascii_case(b"www-authenticate") {
                head.www_authenticate.push(value);
            } else if name.eq_ignore_ascii_case(b"mcp-session-id") {
                head.session.push(value);
            } else if name.eq_ignore_ascii_case(b"transfer-encoding") {
                head.transfer_encoding = true;
            }
        }
        Some(head)
    }

    /// `Content-Type: application/json`, with or without parameters.
    fn json(&self) -> bool {
        matches!(&self.content_type[..], [v] if v.split(|b| *b == b';').next().unwrap_or_default().trim_ascii().eq_ignore_ascii_case(b"application/json"))
    }
}

// ---- the command (RULINGS-T13.md, sections 1 and 6) ---------------------------------------------

/// Why the command stops before it reads a line.
pub enum Stop {
    /// A usage error (exit 2): the message after "chopmark: ".
    Usage(String),
    /// A refusal (exit 1): the sentence after "chopmark: ".
    Refused(String),
}

pub const USAGE_TOKEN: &str = "chopmark mcp does not take the agent token as an argument: other programs on this machine can read a program's arguments. Set CHOPMARK_AGENT_TOKEN, or CHOPMARK_AGENT_TOKEN_FILE to the path of a file that holds it.";
const USAGE_OTHER: &str = "chopmark mcp takes only --url <address>. What it was given is not repeated here, in case it is the agent token.";
const STDOUT_GONE: &str = "chopmark mcp stopped because it could not write an answer to its standard output, which the MCP client reads.";
const STDIN_GONE: &str = "chopmark mcp stopped because it could not read its standard input, where the MCP client writes its messages.";

/// An argument that gives the agent token: `--token` or `--agent-token`, with or without a value.
/// Refused for every command, since a token typed before `mcp` reaches the general parser.
pub fn names_token(arg: &str) -> bool {
    ["--token", "--agent-token"].iter().any(|t| arg == *t || arg.strip_prefix(t).is_some_and(|r| r.starts_with('=')))
}

/// `--url <address>` or `--url=<address>`, at most once, and nothing else. No argument is ever
/// repeated in a message: it could be the agent token. An argument that is not text is refused
/// before anything else is looked at.
fn arguments(args: &[std::ffi::OsString]) -> Result<Option<String>, Stop> {
    let Some(args) = args.iter().map(|a| a.to_str().map(str::to_string)).collect::<Option<Vec<String>>>() else {
        return Err(Stop::Usage(USAGE_OTHER.into()));
    };
    if args.iter().any(|a| names_token(a)) {
        return Err(Stop::Usage(USAGE_TOKEN.into()));
    }
    match &args[..] {
        [] => Ok(None),
        [one] => match one.strip_prefix("--url=") {
            Some(url) if !url.is_empty() => Ok(Some(url.to_string())),
            _ => Err(Stop::Usage(USAGE_OTHER.into())),
        },
        [flag, url] if flag == "--url" && !url.is_empty() => Ok(Some(url.clone())),
        _ => Err(Stop::Usage(USAGE_OTHER.into())),
    }
}

/// `chopmark mcp [--url <address>]`: the address is checked (and refused) before anything is read
/// or connected to; the token is read once; then every line of standard input is answered, at most
/// IN_FLIGHT at once, until standard input ends and every request in flight is answered (0).
pub async fn command(args: &[std::ffi::OsString], program: &str) -> Result<i32, Stop> {
    let given = arguments(args)?;
    let (url, which) = match given {
        Some(url) => (url, "--url"),
        None => match std::env::var_os("CHOPMARK_MCP_URL").filter(|v| !v.is_empty()) {
            Some(url) => (url.to_string_lossy().into_owned(), "CHOPMARK_MCP_URL"),
            None => (DEFAULT_URL.to_string(), "default"),
        },
    };
    let localhost = if names_localhost(&url) { resolve_localhost() } else { Vec::new() };
    let endpoint = endpoint(&url, which, &localhost).map_err(Stop::Refused)?;
    let bridge = Arc::new(Bridge::new(endpoint, token_from_environment(), program, Bounds::default()));
    relay(bridge).await
}

/// The most of one line that is kept: one byte past serve's limit, so a longer line is known to be
/// too long. The rest of it is dropped as it is read.
const KEEP: usize = MAX_REQUEST + 1;

/// Reads standard input on a thread of its own and hands each line (without its line end) on; a
/// line is cut at KEEP bytes. Ends when input ends, fails, or nothing takes the lines any more;
/// true when reading failed.
fn read_lines(mut input: impl Read, lines: &tokio::sync::mpsc::Sender<Vec<u8>>) -> bool {
    let mut chunk = vec![0u8; 256 * 1024];
    let mut line: Vec<u8> = Vec::new();
    // The whole line's length so far, kept or not.
    let mut length: usize = 0;
    let finish = |line: &mut Vec<u8>, length: usize| {
        let mut done = std::mem::take(line);
        // A CR before the LF ends the line too, when the line was not cut.
        if length == done.len() && done.last() == Some(&b'\r') {
            done.pop();
        }
        done
    };
    loop {
        let n = match input.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return true,
        };
        let mut rest = &chunk[..n];
        while !rest.is_empty() {
            let ends = rest.iter().position(|b| *b == b'\n');
            let part = &rest[..ends.unwrap_or(rest.len())];
            let take = part.len().min(KEEP - line.len());
            if line.len() + take > line.capacity() {
                let target = (line.capacity() * 2).max(line.len() + take).min(KEEP);
                line.reserve_exact(target - line.len());
            }
            line.extend_from_slice(&part[..take]);
            length = length.saturating_add(part.len());
            match ends {
                Some(at) => {
                    if lines.blocking_send(finish(&mut line, length)).is_err() {
                        return false;
                    }
                    length = 0;
                    rest = &rest[at + 1..];
                }
                None => rest = &[],
            }
        }
    }
    // A last line without a line end is a line.
    if length > 0 {
        let _ = lines.blocking_send(finish(&mut line, length));
    }
    false
}

/// Answers every line: each on a task of its own, at most IN_FLIGHT at once, each answer written
/// whole, as one line, in the order the answers complete.
async fn relay(bridge: Arc<Bridge>) -> Result<i32, Stop> {
    let (sender, mut lines) = tokio::sync::mpsc::channel::<Vec<u8>>(1);
    let unread = Arc::new(AtomicBool::new(false));
    let failed = unread.clone();
    std::thread::Builder::new()
        .name("chopmark-mcp-input".into())
        .spawn(move || {
            // Set before the sender is dropped, so the loop sees it once the lines end.
            if read_lines(std::io::stdin().lock(), &sender) {
                failed.store(true, Ordering::Relaxed);
            }
        })
        .map_err(|_| Stop::Refused(STDIN_GONE.into()))?;
    let slots = Arc::new(tokio::sync::Semaphore::new(IN_FLIGHT));
    let gone = Arc::new(AtomicBool::new(false));
    let mut running = tokio::task::JoinSet::new();
    loop {
        let Ok(slot) = slots.clone().acquire_owned().await else { break };
        if gone.load(Ordering::Relaxed) {
            break;
        }
        let Some(line) = lines.recv().await else { break };
        let (bridge, gone) = (bridge.clone(), gone.clone());
        running.spawn(async move {
            if let Some(mut answer) = bridge.answer(&line).await {
                drop(line);
                answer.push(b'\n');
                // One answer at a time holds standard output, so answers never interleave.
                let written = tokio::task::spawn_blocking(move || {
                    use std::io::Write;
                    let mut out = std::io::stdout().lock();
                    out.write_all(&answer).and_then(|()| out.flush())
                })
                .await;
                if !matches!(written, Ok(Ok(()))) {
                    gone.store(true, Ordering::Relaxed);
                }
            }
            drop(slot);
        });
        while running.try_join_next().is_some() {}
    }
    while running.join_next().await.is_some() {}
    if gone.load(Ordering::Relaxed) {
        return Err(Stop::Refused(STDOUT_GONE.into()));
    }
    if unread.load(Ordering::Relaxed) {
        return Err(Stop::Refused(STDIN_GONE.into()));
    }
    Ok(0)
}
