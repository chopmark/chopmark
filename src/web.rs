// The HTTP server on the loopback address: the MCP endpoint for the agent and
// the review page for the person (design sections 3 and 6, interface section 2).
//
// Every request: Host must be on an exact allow-list (this blocks DNS
// rebinding), and Origin, when present, must be too. The MCP endpoint needs
// the bearer token. The review page shows nothing about any change until the
// passphrase is given (POST /unlock), which makes the browser a new session,
// unlocked for 12 hours, with its own private path /s/<segment>/.
//
// Reading anything needs both the session cookie and that private path
// (design section 15.1, finding 6). Cookies are not kept apart by port, so a
// program serving pages on another port of this machine can receive the
// cookie; it never sees the path: the browser sends a page's address to no
// other origin (a referrer holds at most the origin), the links that name the path are only in
// the pages served under it (root-relative, /s/<segment>/..., design section 26.14), and no
// response to a request without the path names it. The address the agent
// is given, /changes/<id>, asks for the passphrase.
//
// The page's POST routes need an Origin from the allow-list, the session
// cookie, the private path, the per-session anti-forgery token and the
// passphrase, which is rate-limited. The agent token is refused on them.

use crate::app::{Beside, HISTORY_PAGE, HistoryList, InboxList, Place, Shell, TryError, app_page, empty_detail, history_listing, history_pane, inbox_pane, message_page, not_found_page, split_view, unlock_page};
use crate::detail::{Asked, BarError, DetailContext, Mode, decided_words, title_text};
use crate::mcp;
use crate::page::esc;
use crate::style::css_hash;
use crate::passphrase::{AttemptLimiter, verify_passphrase};
use crate::service::{ChangeService, Decision, MESSAGE_MAX_CHARS, one_line_message};
use crate::model::Status;
use crate::util::{is_change_id, now_ms, random_token, same_secret, sha256_hex};
use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Incoming;
use hyper::header::{AUTHORIZATION, CONTENT_TYPE, COOKIE, HOST, HeaderValue, LOCATION, ORIGIN};
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};
use std::collections::HashMap;
use std::convert::Infallible;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;

pub(crate) const MAX_MCP_BODY: usize = 4 * 1024 * 1024;
const MAX_FORM_BODY: usize = 16 * 1024;
const SESSION_TTL_MS: i64 = 12 * 60 * 60 * 1000;
/// Sessions that have not given the passphrase; past this many the oldest of them goes.
const MAX_LOCKED_SESSIONS: usize = 1000;
/// Sessions unlocked with the passphrase, kept apart, so that requests without a
/// session can never push one out (design section 16.1, "Limits").
const MAX_UNLOCKED_SESSIONS: usize = 100;
/// The longest a request body may take to arrive.
const BODY_TIMEOUT: Duration = Duration::from_secs(10);
/// The longest a connection may wait for a request's headers: from when it opens, and
/// between the requests of a kept-alive connection. An idle connection is closed after
/// this long (design section 17).
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(10);
/// Of maxHttpConnections, this many (at most half) are kept for the person: requests that
/// carry the cookie of a session unlocked with the passphrase, and the ones a person needs
/// before unlocking, so that idle connections cannot keep the person out of the review page
/// (design sections 17 and 19).
const KEPT_FOR_THE_PERSON: usize = 4;
/// A connection on a kept slot must send its request, headers and body, within this time.
const KEPT_FIRST_REQUEST: Duration = Duration::from_secs(2);
/// How long the body of POST /unlock on a kept slot may take to arrive (design
/// section 20, item 3). A browser sends it with the headers.
const KEPT_UNLOCK_BODY: Duration = Duration::from_millis(500);
const UNLOCK_FIRST: &str = "Unlock the review page with the passphrase first.";

struct Session {
    csrf: String,
    created_at: i64,
    unlocked: bool,
    /// The private path segment of an unlocked session.
    segment: Option<String>,
    /// The change this session decided last, until its page has been shown once: that page
    /// may move on to the next change by itself (design section 26.7).
    decided: Option<String>,
    /// What the next page says once in the live region ("Unlocked. Inbox, 9 waiting.").
    say: Option<String>,
    /// A change this session dismissed, for the next page's toast (design section 26.12).
    dismissed: Option<String>,
}

/// The last health check of the database (design section 26.12): when it began and ended, and
/// what it found.
struct HealthCheck {
    at: tokio::time::Instant,
    started: tokio::time::Instant,
    health: crate::app::Health,
}

/// Whether a new health check may run: none ran yet, or the last is HEALTH_EVERY old.
fn health_due(last: Option<&HealthCheck>) -> bool {
    last.is_none_or(|h| h.at.elapsed() >= HEALTH_EVERY)
}

/// Why deciding is off after a health check, or None (ruling U2 of the page states). Only the
/// writer's half counts (rulings X1 and Y1): a reader that cannot log in leaves deciding on.
pub(crate) fn deciding_off(health: &crate::app::Health) -> Option<crate::service::DecidingOff> {
    match (health.reachable, &health.refused) {
        (true, _) => None,
        (false, Some(_)) => Some(crate::service::DecidingOff::Refused),
        (false, None) => Some(crate::service::DecidingOff::NotReachable),
    }
}

/// At most one check of the database this often, however many pages and polls ask.
pub const HEALTH_EVERY: Duration = Duration::from_secs(5);
/// What describe found, for the Database page, is kept this long (design section 26.13), so
/// that page loads do not read the catalogs each time.
pub const TABLES_KEPT: Duration = Duration::from_secs(30);
/// A failed read of the tables is kept this long before the page tries again.
pub const TABLES_RETRY: Duration = Duration::from_secs(5);
/// The Database page waits at most this long for the tables.
pub const TABLES_TIMEOUT: Duration = Duration::from_secs(5);

/// The last read of the tables for the Database page: when, and what it found or why not.
struct TablesRead {
    at: tokio::time::Instant,
    result: Result<Arc<crate::engine::Described>, String>,
}

/// Whether the last read of the tables may still be shown.
fn tables_fresh(last: Option<&TablesRead>) -> bool {
    last.is_some_and(|t| t.at.elapsed() < if t.result.is_ok() { TABLES_KEPT } else { TABLES_RETRY })
}
/// A check gives up after this long.
pub const HEALTH_TIMEOUT: Duration = Duration::from_secs(2);

/// Why the Database page has no tables while the server refuses the reader's login (ruling X2 of
/// the page states), after "Chopmark could not read the tables just now:".
pub const READER_TABLES: &str = "Chopmark's reading role cannot log in.";

pub struct Web {
    service: Arc<ChangeService>,
    allowed_hosts: [String; 3],
    allowed_origins: [String; 3],
    cookie_name: String,
    sessions: Mutex<HashMap<String, Session>>,
    limiter: Mutex<AttemptLimiter>,
    /// At most two passphrase checks at once: each takes about 128 MiB for a fraction of a second.
    hashing: tokio::sync::Semaphore,
    /// The last health check; held while one runs, so checks never overlap.
    health: tokio::sync::Mutex<Option<HealthCheck>>,
    /// What the last health check found, for pages that must not wait: also while the next
    /// check runs (ruling U3 of the page states: a page drawn then tells the truth).
    last_health: Mutex<Option<crate::app::Health>>,
    /// The last check that found deciding off: a decision the service held back draws its whole
    /// page from it when a later check has already cleared the state, so that the banner and the
    /// bars say one state (ruling X4 of the page states).
    last_off: Mutex<Option<crate::app::Health>>,
    /// The last read of the tables for the Database page; held while one runs (design section 26.13).
    tables: tokio::sync::Mutex<Option<TablesRead>>,
    /// The init commands the Setup pages give.
    commands: crate::setup::Commands,
}

type Body = Full<Bytes>;

/// The Content-Security-Policy of every response (design section 26.9). The one script may
/// load only from its own path on the address the browser used; a bracketed IPv6 address
/// cannot be written as a source, so there it is 'self'. `connect-src 'self'` lets the script
/// fetch this origin's pages. Everything else is as before: no inline script, no eval, the
/// one style element by its hash, the typefaces from this origin.
fn policy(host: Option<&str>) -> String {
    let script = match host {
        Some(h) if !h.starts_with('[') => format!("http://{h}{}", crate::style::script_path()),
        _ => "'self'".to_string(),
    };
    format!(
        "default-src 'none'; style-src 'sha256-{}'; script-src {script}; connect-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
        css_hash()
    )
}

fn security_headers(response: &mut Response<Body>, host: Option<&str>) {
    let h = response.headers_mut();
    h.insert("X-Content-Type-Options", HeaderValue::from_static("nosniff"));
    // strict-origin: a form post from the page carries its real Origin (with no-referrer a
    // browser sends `Origin: null`, which the Origin rule refuses), and a referrer holds at
    // most the origin, never the private path (design sections 23.18 and 24.12).
    h.insert("Referrer-Policy", HeaderValue::from_static("strict-origin"));
    h.insert("X-Frame-Options", HeaderValue::from_static("DENY"));
    h.insert("Cache-Control", HeaderValue::from_static("no-store"));
    h.insert("Content-Security-Policy", HeaderValue::from_str(&policy(host)).expect("ASCII header"));
    // No other origin may load anything of this one, the script and the typefaces included
    // (design section 26.14, A5).
    h.insert("Cross-Origin-Resource-Policy", HeaderValue::from_static("same-origin"));
}

/// An answer that also asks the browser to drop what it keeps of this origin's answers
/// (design section 26.14, A3): the real Unlock page and the answers to a passphrase given on
/// it. A browser that kept a page or a script another program served on this port while
/// Chopmark was stopped drops it once the person reaches a real Unlock page. Cookies and
/// storage are left alone.
fn clearing_cache(mut r: Response<Body>) -> Response<Body> {
    r.headers_mut().insert("Clear-Site-Data", HeaderValue::from_static("\"cache\""));
    r
}

/// Whether a request names more than one Host: refused, as RFC 9112 asks (design section
/// 26.14, A7). Only the first would be checked otherwise.
fn hosts(req: &Request<Incoming>) -> usize {
    req.headers().get_all(HOST).iter().count()
}

fn respond(status: u16, content_type: &str, body: String) -> Response<Body> {
    let mut r = Response::new(Full::new(Bytes::from(body)));
    *r.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    r.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_str(content_type).expect("ASCII header"));
    r
}

fn text(status: u16, message: &str) -> Response<Body> {
    respond(status, "text/plain; charset=utf-8", format!("{message}\n"))
}

fn html(status: u16, body: String) -> Response<Body> {
    respond(status, "text/html; charset=utf-8", body)
}

/// An address that is not there: a page for a browser's GET, in the Unlock page's shell,
/// which names no database and no private path (design section 24.13, S10); plain text
/// for any other method.
fn not_found(method: &Method) -> Response<Body> {
    if method == Method::GET { html(404, not_found_page()) } else { text(404, "Not found.") }
}

fn with_header(mut r: Response<Body>, name: &'static str, value: &str) -> Response<Body> {
    if let Ok(v) = HeaderValue::from_str(value) {
        r.headers_mut().insert(name, v);
    }
    r
}

fn header(req: &Request<Incoming>, name: impl hyper::header::AsHeaderName) -> Option<&str> {
    req.headers().get(name).and_then(|v| v.to_str().ok())
}

/// application/x-www-form-urlencoded, as browsers send it. The first value of a name wins.
pub fn parse_form(body: &[u8]) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for pair in body.split(|b| *b == b'&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = match pair.iter().position(|b| *b == b'=') {
            Some(i) => (&pair[..i], &pair[i + 1..]),
            None => (pair, &b""[..]),
        };
        let decode = |raw: &[u8]| -> String {
            let mut bytes = Vec::with_capacity(raw.len());
            let mut i = 0;
            while i < raw.len() {
                match raw[i] {
                    b'+' => bytes.push(b' '),
                    b'%' if i + 2 < raw.len() => match std::str::from_utf8(&raw[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()) {
                        Some(b) => {
                            bytes.push(b);
                            i += 2;
                        }
                        None => bytes.push(b'%'),
                    },
                    b => bytes.push(b),
                }
                i += 1;
            }
            String::from_utf8_lossy(&bytes).into_owned()
        };
        out.entry(decode(k)).or_insert_with(|| decode(v));
    }
    out
}

fn cookie(req: &Request<Incoming>, name: &str) -> Option<String> {
    for value in req.headers().get_all(COOKIE) {
        let Ok(value) = value.to_str() else { continue };
        for part in value.split(';') {
            if let Some((k, v)) = part.split_once('=')
                && k.trim() == name
            {
                return Some(v.trim().to_string());
            }
        }
    }
    None
}

/// Where to go after unlocking: only this server's own pages.
fn safe_next(next: Option<&String>) -> String {
    match next {
        Some(n) if n == "/" => n.clone(),
        Some(n) if n.strip_prefix("/changes/").is_some_and(is_change_id) => n.clone(),
        _ => "/".into(),
    }
}

impl Web {
    pub fn new(service: Arc<ChangeService>, port: u16, commands: crate::setup::Commands) -> Web {
        let limits = &service.limits;
        let limiter = AttemptLimiter::new(limits.passphrase_max_failures, limits.passphrase_window_seconds);
        Web {
            allowed_hosts: [format!("localhost:{port}"), format!("127.0.0.1:{port}"), format!("[::1]:{port}")],
            allowed_origins: [format!("http://localhost:{port}"), format!("http://127.0.0.1:{port}"), format!("http://[::1]:{port}")],
            cookie_name: format!("chopmark_session_{port}"),
            sessions: Mutex::new(HashMap::new()),
            limiter: Mutex::new(limiter),
            hashing: tokio::sync::Semaphore::new(2),
            health: tokio::sync::Mutex::new(None),
            last_health: Mutex::new(None),
            last_off: Mutex::new(None),
            tables: tokio::sync::Mutex::new(None),
            commands,
            service,
        }
    }

    /// The agent's MCP address, as the Setup pages give it.
    fn mcp_url(&self) -> String {
        format!("{}/mcp", self.service.base_url)
    }

    /// The agent as the sidebar shows it (design section 26.13).
    fn agent_side(&self) -> crate::app::AgentSide {
        let snapshot = self.service.agent.snapshot();
        let never = snapshot.presence == crate::agent::Presence::Never;
        crate::app::AgentSide {
            name: snapshot.name,
            connected: matches!(snapshot.presence, crate::agent::Presence::Connected { .. }),
            // Idle: heard since serve started, but not within the last two minutes (26.14).
            last_call_ms: match snapshot.presence {
                crate::agent::Presence::Quiet { last_ms } => Some(last_ms),
                _ => None,
            },
            first_run: never && self.service.store.total() == 0,
        }
    }

    /// What describe finds, for the Database page: read again at most once in TABLES_KEPT
    /// (TABLES_RETRY after a failure), never by two requests at once, and not at all while
    /// the last health check found the database unreachable. Only an unlocked session's page
    /// asks (design section 26.13).
    async fn tables(&self) -> Result<Arc<crate::engine::Described>, String> {
        let mut last = self.tables.lock().await;
        // Ruling X2 of the page states: the tables are read as the reader, whose login the server
        // refused at the last check; the page says that, once, without another refused login. Said
        // before a list kept from an earlier read (ruling R5 of the owner's decisions): the agent
        // cannot read them now.
        if self.health_now().is_some_and(|h| h.reader_locked_out()) {
            return Err(READER_TABLES.into());
        }
        if tables_fresh(last.as_ref())
            && let Some(t) = last.as_ref()
        {
            return t.result.clone();
        }
        if let Some(h) = self.health_now().filter(|h| !h.reachable) {
            // Ruling F1 of round P3: refused sessions are not "not reachable". Ruling U1 of the page
            // states: the page's banner says the whole of it once; here, the cause alone.
            if h.refused.is_some() {
                return Err("the server's version changed.".into());
            }
            let db = &self.service.config.database;
            return Err(format!("{} is not reachable at {}.", db.database, crate::app::address(db)));
        }
        let result = match tokio::time::timeout(TABLES_TIMEOUT, self.service.describe_for_page()).await {
            Ok(Ok(d)) => Ok(Arc::new(d)),
            Ok(Err(refusal)) => Err(refusal.0),
            Err(_) => Err(format!("the catalogs did not answer within {} seconds.", TABLES_TIMEOUT.as_secs())),
        };
        *last = Some(TablesRead { at: tokio::time::Instant::now(), result: result.clone() });
        result
    }

    fn session_id(&self, req: &Request<Incoming>) -> Option<String> {
        let id = cookie(req, &self.cookie_name)?;
        let mut sessions = self.sessions.lock().expect("sessions");
        let expired = sessions.get(&id).is_some_and(|s| now_ms() - s.created_at > SESSION_TTL_MS);
        if expired {
            sessions.remove(&id);
        }
        sessions.contains_key(&id).then_some(id)
    }

    /// The csrf token of the request's session, if it has one.
    fn session(&self, req: &Request<Incoming>) -> Option<String> {
        let id = self.session_id(req)?;
        let sessions = self.sessions.lock().expect("sessions");
        sessions.get(&id).map(|s| s.csrf.clone())
    }

    /// Whether the request carries the cookie of a session unlocked with the passphrase.
    fn has_unlocked_session(&self, req: &Request<Incoming>) -> bool {
        let Some(id) = self.session_id(req) else { return false };
        self.sessions.lock().expect("sessions").get(&id).is_some_and(|s| s.unlocked)
    }

    /// The csrf token of the request's session when it is unlocked and the private path is its own.
    fn unlocked(&self, req: &Request<Incoming>, segment: &str) -> Option<String> {
        let id = self.session_id(req)?;
        let sessions = self.sessions.lock().expect("sessions");
        let s = sessions.get(&id)?;
        let own = s.segment.as_deref().is_some_and(|mine| same_secret(mine.as_bytes(), segment.as_bytes()));
        (s.unlocked && own).then(|| s.csrf.clone())
    }

    /// A new session: (id, csrf token, private path segment when unlocked). A
    /// locked one can push out only the oldest locked session; an unlocked one,
    /// only the oldest unlocked session.
    fn new_session(&self, unlocked: bool) -> (String, String, Option<String>) {
        let mut sessions = self.sessions.lock().expect("sessions");
        let limit = if unlocked { MAX_UNLOCKED_SESSIONS } else { MAX_LOCKED_SESSIONS };
        let same_kind = sessions.values().filter(|s| s.unlocked == unlocked).count();
        if same_kind >= limit
            && let Some(oldest) = sessions.iter().filter(|(_, s)| s.unlocked == unlocked).min_by_key(|(_, s)| s.created_at).map(|(k, _)| k.clone())
        {
            sessions.remove(&oldest);
        }
        let (id, csrf) = (random_token(), random_token());
        let segment = unlocked.then(random_token);
        sessions.insert(id.clone(), Session { csrf: csrf.clone(), created_at: now_ms(), unlocked, segment: segment.clone(), decided: None, say: None, dismissed: None });
        (id, csrf, segment)
    }

    fn set_cookie(&self, r: Response<Body>, id: &str) -> Response<Body> {
        with_header(r, "Set-Cookie", &format!("{}={id}; HttpOnly; SameSite=Strict; Path=/", self.cookie_name))
    }

    /// The session for a page view, made when absent: (csrf, cookie to set).
    fn session_for(&self, req: &Request<Incoming>) -> (String, Option<String>) {
        match self.session(req) {
            Some(csrf) => (csrf, None),
            None => {
                let (id, csrf, _) = self.new_session(false);
                (csrf, Some(id))
            }
        }
    }

    /// The address the browser used, as Unlock shows it: one of the three allowed Host values.
    fn host<'a>(&'a self, req: &Request<Incoming>) -> &'a str {
        let host = header(req, HOST).unwrap_or("");
        self.allowed_hosts.iter().find(|h| *h == host).map_or(self.allowed_hosts[1].as_str(), String::as_str)
    }

    /// The passphrase page, which shows nothing about any change, for a page asked for without its private path.
    fn locked_page(&self, req: &Request<Incoming>, next: &str) -> Response<Body> {
        let (csrf, set) = self.session_for(req);
        let page = clearing_cache(html(200, unlock_page(&csrf, &safe_next(Some(&next.to_string())), self.host(req), None)));
        match set {
            Some(id) => self.set_cookie(page, &id),
            None => page,
        }
    }

    async fn passphrase_ok(&self, passphrase: String) -> bool {
        let _permit = self.hashing.acquire().await;
        let stored = self.service.config.passphrase.clone();
        tokio::task::spawn_blocking(move || verify_passphrase(&passphrase, &stored)).await.unwrap_or(false)
    }

    /// Checks a passphrase under the attempt limit: Ok(right or wrong), or Err(seconds to wait).
    /// The attempt is counted before the slow check and taken back only if it was right.
    async fn try_passphrase(&self, passphrase: String) -> Result<bool, u64> {
        let ticket = self.limiter.lock().expect("limiter").begin(now_ms())?;
        let right = self.passphrase_ok(passphrase).await;
        if right {
            self.limiter.lock().expect("limiter").succeeded(ticket);
        }
        Ok(right)
    }

    /// What a wrong passphrase says: the tries left, or, when none is, the wait.
    fn wrong(&self) -> TryError {
        let mut limiter = self.limiter.lock().expect("limiter");
        let now = now_ms();
        match limiter.left(now) {
            0 => TryError::Wait { seconds: limiter.retry_after_seconds(now).max(1) },
            left => TryError::Wrong { left },
        }
    }

    async fn handle(self: Arc<Self>, req: Request<Incoming>) -> Response<Body> {
        let host = header(&req, HOST).filter(|h| hosts(&req) == 1 && self.allowed_hosts.iter().any(|a| a == h)).map(str::to_string);
        let mut response = self.route(req).await;
        security_headers(&mut response, host.as_deref());
        // A typeface never changes under its name (its content hash is in it): it may be
        // kept for a year. Everything else is no-store.
        if response.extensions().get::<Immutable>().is_some() {
            response.headers_mut().insert("Cache-Control", HeaderValue::from_static("public, max-age=31536000, immutable"));
        }
        response
    }

    async fn route(&self, req: Request<Incoming>) -> Response<Body> {
        if hosts(&req) > 1 {
            return with_header(text(400, "Send one Host header."), "Connection", "close");
        }
        let host = header(&req, HOST).unwrap_or("");
        if !self.allowed_hosts.iter().any(|h| h == host) {
            return text(403, "Host not allowed.");
        }
        if let Some(origin) = req.headers().get(ORIGIN)
            && !self.allowed_origins.iter().any(|o| origin.to_str().is_ok_and(|v| v == o))
        {
            return text(403, "Origin not allowed.");
        }
        let path = req.uri().path().to_string();
        let method = req.method().clone();
        if path == "/mcp" {
            return self.mcp(req).await;
        }
        // The one script: not secret and holding no data, so no session is needed (design
        // section 26.9). Its path holds a hash of its content.
        if path == crate::style::script_path() {
            if method != Method::GET {
                return with_header(text(405, "Use GET."), "Allow", "GET");
            }
            let mut r = respond(200, "text/javascript; charset=utf-8", String::new());
            *r.body_mut() = Full::new(Bytes::from_static(crate::style::SCRIPT.as_bytes()));
            r.extensions_mut().insert(Immutable);
            return r;
        }
        // The typefaces: not secret, so no session is needed (design section 24.2).
        if let Some(font) = crate::style::font(&path) {
            if method != Method::GET {
                return with_header(text(405, "Use GET."), "Allow", "GET");
            }
            let mut r = respond(200, "font/woff2", String::new());
            *r.body_mut() = Full::new(Bytes::from_static(font.bytes));
            r.extensions_mut().insert(Immutable);
            return r;
        }
        if path == "/unlock" {
            return if method == Method::POST { self.unlock(req).await } else { with_header(text(405, "Use POST."), "Allow", "POST") };
        }
        if let Some(rest) = path.strip_prefix("/s/") {
            let (segment, inner) = match rest.split_once('/') {
                Some((segment, inner)) => (segment.to_string(), Some(format!("/{inner}"))),
                None => (rest.to_string(), None),
            };
            return self.private(req, &segment, inner.as_deref()).await;
        }
        // Outside the private path nothing about any change is shown.
        if let Some(rest) = path.strip_prefix("/changes/") {
            if let Some((id, action)) = rest.split_once('/') {
                if action == "approve" || action == "reject" {
                    if method != Method::POST {
                        return with_header(text(405, "Use POST."), "Allow", "POST");
                    }
                    if !is_change_id(id) {
                        return text(404, "No such change.");
                    }
                    // Without the private path no session is unlocked for it: the form checks, then "unlock first".
                    return self.decide(req, "", id.to_string(), action == "approve").await;
                }
                return not_found(&method);
            }
            if method == Method::GET {
                if rest.ends_with(".json") {
                    return text(403, UNLOCK_FIRST);
                }
                return self.locked_page(&req, &path);
            }
            return text(404, "Not found.");
        }
        if path == "/" && method == Method::GET {
            if query(&req).get("locked").is_some_and(|v| v == "1") {
                let (csrf, set) = self.session_for(&req);
                let page = clearing_cache(html(200, crate::app::unlock_page_locked(&csrf, "/", self.host(&req))));
                return match set {
                    Some(id) => self.set_cookie(page, &id),
                    None => page,
                };
            }
            return self.locked_page(&req, "/");
        }
        not_found(&method)
    }

    /// Everything under /s/<segment>/: for the session whose private path it is, and nobody else.
    async fn private(&self, req: Request<Incoming>, segment: &str, inner: Option<&str>) -> Response<Body> {
        let method = req.method().clone();
        let csrf = self.unlocked(&req, segment);
        // Every link and form inside the app's pages is root-relative, from the session's own
        // root (design section 26.14): the same markup is right at every depth it is shown
        // at, the script's live list included, and the script never rewrites an address.
        let root = format!("/s/{segment}/");
        let Some(inner) = inner else {
            // "/s/<segment>" without the slash: relative links need it.
            return match csrf {
                Some(_) if method == Method::GET => with_header(text(303, "See the index."), "Location", &format!("/s/{segment}/")),
                _ => self.locked_page(&req, "/"),
            };
        };
        if inner == "/" && method == Method::GET {
            if csrf.is_some() {
                self.health().await;
            }
            // Drawing a page can take a while for a large change: off the runtime's threads (G2).
            // The Inbox draws its first change's page: when that one is heavy, it waits its turn
            // as the change's own page does (rulings A4 and E5).
            return match csrf {
                Some(csrf) => {
                    let asked = Asked::from_query(&query(&req));
                    let heavy = !asked.list_only && self.heavy(self.inbox_first().as_deref());
                    let draw = || self.inbox(&req, &csrf, &root, None, asked, None, String::new());
                    if heavy { crate::util::page_heavy(draw).await } else { crate::util::off_runtime(draw) }
                }
                None => self.locked_page(&req, "/"),
            };
        }
        if inner == "/history" {
            if method != Method::GET {
                return text(404, "Not found.");
            }
            if csrf.is_some() {
                self.health().await;
            }
            // History draws its first change's page too (ruling E5).
            return match csrf {
                Some(csrf) => {
                    let q = query(&req);
                    let heavy = self.heavy(self.history_first(&q).as_deref());
                    let draw = || self.history(&req, &csrf, &root, &q, None);
                    if heavy { crate::util::page_heavy(draw).await } else { crate::util::off_runtime(draw) }
                }
                None => self.locked_page(&req, "/"),
            };
        }
        // The Setup pages (design section 26.13): GET pages of an unlocked session, as History.
        if inner == "/database" || inner == "/agent" {
            if method != Method::GET {
                return text(404, "Not found.");
            }
            let Some(csrf) = csrf else { return self.locked_page(&req, "/") };
            self.health().await;
            return if inner == "/database" { self.database_page(&req, &csrf, &root).await } else { self.agent_page(&req, &csrf, &root) };
        }
        if inner == "/health" {
            if method != Method::GET {
                return with_header(text(405, "Use GET."), "Allow", "GET");
            }
            return match csrf {
                Some(_) => {
                    let h = self.health().await;
                    // Ruling Y1 of the page states: "reachable" is the writer's; the reader's state
                    // is a field of its own, which never turns deciding off.
                    let mut said = serde_json::json!({"reachable": h.reachable, "roundTripMs": h.round_trip_ms, "since": h.since, "readerCanLogIn": h.reader_can_log_in});
                    // Ruling F1 of round P3: only when serve refuses the database's sessions.
                    if let Some(refused) = h.refused {
                        said["refused"] = serde_json::Value::String(refused.note);
                    }
                    respond(200, "application/json; charset=utf-8", format!("{said}\n"))
                }
                None => text(403, UNLOCK_FIRST),
            };
        }
        if inner == "/lock" {
            if method != Method::POST {
                return with_header(text(405, "Use POST."), "Allow", "POST");
            }
            return self.lock(req, segment).await;
        }
        let Some(rest) = inner.strip_prefix("/changes/") else { return not_found(&method) };
        if let Some((id, action)) = rest.split_once('/') {
            if action == "approve" || action == "reject" || action == "dismiss" || action == "close" {
                if method != Method::POST {
                    return with_header(text(405, "Use POST."), "Allow", "POST");
                }
                if !is_change_id(id) {
                    return text(404, "No such change.");
                }
                if action == "dismiss" {
                    return self.dismiss(req, segment, id.to_string()).await;
                }
                if action == "close" {
                    return self.close(req, segment, id.to_string()).await;
                }
                return self.decide(req, segment, id.to_string(), action == "approve").await;
            }
            return not_found(&method);
        }
        if method != Method::GET {
            return text(404, "Not found.");
        }
        // Pages of an unlocked session ask for the database's health, at most once in
        // HEALTH_EVERY however many ask (design section 26.12).
        if csrf.is_some() {
            self.health().await;
        }
        if let Some(id) = rest.strip_suffix(".json") {
            return match csrf {
                Some(_) if self.heavy(Some(id)) => crate::util::page_heavy(|| self.change_json(id)).await,
                Some(_) => crate::util::off_runtime(|| self.change_json(id)),
                None => text(403, UNLOCK_FIRST),
            };
        }
        match csrf {
            Some(csrf) => {
                let q = query(&req);
                // Ruling R40 of the owner's decisions: a change a person closed is not shown in the
                // Inbox; its Inbox address shows it in History, with History's list.
                let closed = is_change_id(rest) && self.service.store.summary(rest).is_some_and(|c| c.closed.is_some());
                let draw = || {
                    if closed || q.get("in").is_some_and(|v| v == "history") {
                        self.history(&req, &csrf, &root, &q, Some(rest))
                    } else {
                        self.inbox(&req, &csrf, &root, Some(rest), Asked::from_query(&q), None, String::new())
                    }
                };
                // A heavy page (its record HEAVY_PAGE_RECORD bytes or more) waits its turn: at most
                // HEAVY_PAGE_RENDERS are drawn at once, and the others wait, with no error (ruling A4).
                if self.heavy(Some(rest)) { crate::util::page_heavy(draw).await } else { crate::util::off_runtime(draw) }
            }
            None => self.locked_page(&req, &format!("/changes/{rest}")),
        }
    }


    /// Whether this session decided `id` a moment ago, and its page is now shown for the first
    /// time; the mark is taken, so a reload shows the page as any other.
    fn take_decided(&self, sid: Option<&str>, id: &str) -> bool {
        let Some(sid) = sid else { return false };
        let mut sessions = self.sessions.lock().expect("sessions");
        match sessions.get_mut(sid) {
            Some(s) if s.decided.as_deref() == Some(id) => {
                s.decided = None;
                true
            }
            _ => false,
        }
    }

    /// When the session ends, in milliseconds since the epoch: 12 hours after it was unlocked.
    /// Reading a page or the health never moves it (design section 26.12).
    fn session_ends(&self, sid: Option<&str>) -> Option<i64> {
        self.sessions.lock().expect("sessions").get(sid?).map(|s| s.created_at + SESSION_TTL_MS)
    }

    /// The change this session dismissed a moment ago, taken.
    fn take_dismissed(&self, sid: Option<&str>) -> Option<String> {
        self.sessions.lock().expect("sessions").get_mut(sid?).and_then(|s| s.dismissed.take())
    }

    /// The database's health, checked at most once every HEALTH_EVERY and never by two
    /// requests at once; a check gives up after HEALTH_TIMEOUT. Only an unlocked session's
    /// pages and its health poll ask (design section 26.12).
    async fn health(&self) -> crate::app::Health {
        self.check_health(None).await
    }

    /// A health check made after the decision now arriving (rulings X1 and U2 of the page
    /// states): serve asks the writer itself, rather than take what an open page last saw. Checks
    /// still never overlap; a check that another decision began after this one arrived is used.
    async fn health_for_decision(&self) -> crate::app::Health {
        self.check_health(Some(tokio::time::Instant::now())).await
    }

    /// One check: the writer's half (`ping`, which alone turns deciding off) and the reader's half
    /// (for the page; ruling X2), at once, each within HEALTH_TIMEOUT. With `fresh_after`, only a
    /// check begun after it is used; without, one younger than HEALTH_EVERY is.
    async fn check_health(&self, fresh_after: Option<tokio::time::Instant>) -> crate::app::Health {
        let mut last = self.health.lock().await;
        let usable = match fresh_after {
            Some(arrived) => last.as_ref().is_some_and(|h| h.started > arrived),
            None => !health_due(last.as_ref()),
        };
        if usable && let Some(h) = last.as_ref() {
            return h.health.clone();
        }
        let started = tokio::time::Instant::now();
        let (checked, reader) = tokio::join!(self.service.ping(HEALTH_TIMEOUT), self.service.reader_can_log_in(HEALTH_TIMEOUT));
        let previous = last.as_ref().map(|h| h.health.clone());
        let health = crate::app::Health::after(previous.as_ref(), checked.map(|d| d.as_millis() as u64), reader, now_ms());
        *last = Some(HealthCheck { at: tokio::time::Instant::now(), started, health: health.clone() });
        // Ruling U2 of the page states: what the check found is what serve knows when a decision
        // comes in, on every engine; the pages draw the same state. The page's copy is written
        // first, so that whoever finds deciding off finds the check that turned it off (X4).
        let off = deciding_off(&health);
        *self.last_health.lock().expect("last health") = Some(health.clone());
        if off.is_some() {
            *self.last_off.lock().expect("last off") = Some(health.clone());
        }
        self.service.set_deciding_off(off);
        health
    }

    /// The check a decision the service held back was held back by (ruling X4 of the page
    /// states): the last one, when it still says deciding is off, else the last that said so.
    fn health_when_held(&self) -> Option<crate::app::Health> {
        self.health_now().filter(|h| deciding_off(h).is_some()).or_else(|| self.last_off.lock().expect("last off").clone())
    }

    /// The health as last checked, without checking: for pages that must not wait.
    fn health_now(&self) -> Option<crate::app::Health> {
        self.last_health.lock().expect("last health").clone()
    }

    /// What the session's next page says once in the live region, taken.
    fn take_say(&self, sid: Option<&str>) -> Option<String> {
        self.sessions.lock().expect("sessions").get_mut(sid?).and_then(|s| s.say.take())
    }

    fn read_failed(e: String) -> Response<Body> {
        crate::term::Printer::err().error(&e);
        text(500, "Chopmark could not read its records.")
    }

    /// The Inbox, with one change beside its list: `selected`, or the first in the list.
    /// `root` leads from the page's address back to the session's root. An error and a kept
    /// message come from a decision that did not go through.
    #[allow(clippy::too_many_arguments)]
    /// Whether the change a page draws is heavy (rulings A4 and E5): its record on disk is
    /// HEAVY_PAGE_RECORD bytes or more.
    fn heavy(&self, id: Option<&str>) -> bool {
        id.filter(|id| is_change_id(id)).and_then(|id| self.service.store.summary(id)).is_some_and(|s| s.bytes >= crate::util::HEAVY_PAGE_RECORD)
    }

    /// The change the Inbox draws when none is chosen: the first of its list (needs a look,
    /// then waiting).
    fn inbox_first(&self) -> Option<String> {
        let (waiting, attention, needing) = self.service.store.inbox(now_ms()).ok()?;
        InboxList { attention: &attention, needing, waiting: &waiting, extra: None, last_applied: None }.ids().into_iter().next()
    }

    /// The change History draws when none is chosen: the first of the page asked for.
    fn history_first(&self, query: &HashMap<String, String>) -> Option<String> {
        let listing = history_listing(query.get("status").map(String::as_str));
        let page = query.get("page").and_then(|p| p.parse::<usize>().ok()).filter(|p| *p >= 1 && *p <= 100_000).unwrap_or(1);
        let (_, items) = self.service.store.history(listing, page, HISTORY_PAGE, now_ms()).ok()?;
        items.first().map(|c| c.id.clone())
    }

    fn inbox(&self, req: &Request<Incoming>, csrf: &str, root: &str, selected: Option<&str>, asked: Asked, error: Option<BarError>, message: String) -> Response<Body> {
        let sid = self.session_id(req);
        match self.inbox_html(sid.as_deref(), csrf, root, selected, asked, error, message, None) {
            Ok((status, page)) => html(status, page),
            Err(r) => r,
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn inbox_html(&self, sid: Option<&str>, csrf: &str, root: &str, selected: Option<&str>, asked: Asked, error: Option<BarError>, message: String, form: Option<FormAnswer>) -> Result<(u16, String), Response<Body>> {
        let now = now_ms();
        let (mut waiting, mut attention, needing) = self.service.store.inbox(now).map_err(Self::read_failed)?;
        self.service.store.look_again(waiting.iter_mut().chain(&mut attention));
        // One health for the whole page: the bar across the app, the sidebar and the decision bar
        // (ruling X4 of the page states; audit U2A-6).
        let (health, try_href) = match form {
            Some(f) => (f.health.or_else(|| self.health_now()), Some(f.try_href)),
            None => (self.health_now(), None),
        };
        let shell = Shell { product: self.service.words().product, root, csrf, database: &self.service.config.database, waiting: waiting.len(), place: Place::Inbox, health: health.clone(), ends: self.session_ends(sid), agent: self.agent_side(), try_href };
        let chosen = selected.map(str::to_string);
        let extra = chosen.as_deref().filter(|id| is_change_id(id)).and_then(|id| self.service.store.summary(id));
        // The change applied last, for the stamp of an empty Inbox (craft S10): read only when
        // nothing waits and nothing needs a look.
        let last_applied = if waiting.is_empty() && attention.is_empty() && extra.is_none() {
            self.service.store.history(crate::store::Listing::Status(crate::model::Status::Applied), 1, 1, now).ok().and_then(|(_, items)| items.into_iter().next())
        } else {
            None
        };
        let list = InboxList { attention: &attention, needing, waiting: &waiting, extra: extra.as_ref(), last_applied: last_applied.as_ref() };
        let ids = list.ids();
        // The first run: no change at all and no agent heard from since serve started. The
        // Inbox says how to connect one (design section 26.13); the live Inbox's list alone
        // says it too, so that the script can tell when it ends.
        if chosen.is_none() && shell.agent.first_run {
            let view = crate::setup::first_run_split(&shell, &self.mcp_url(), &self.commands);
            let say = if asked.list_only { String::new() } else { self.take_say(sid).unwrap_or_default() };
            return Ok((200, app_page("Inbox, getting started", &shell, "", &view, &say)));
        }
        // The live Inbox asks for the list alone: no change is read, and nothing the session
        // keeps for its next page is taken (design section 26.12).
        if asked.list_only {
            let view = format!("<div class=\"split\" id=\"split\">{}{}</div>", inbox_pane(&shell, &list, chosen.as_deref(), now), empty_detail(root, ids.is_empty(), list.last_applied));
            return Ok((200, app_page("Inbox", &shell, "", &view, "")));
        }
        let id = chosen.clone().or_else(|| ids.first().cloned());
        let say = self.take_say(sid);
        // A change this session dismissed a moment ago: a toast that says where it went.
        let dismissed = self.take_dismissed(sid);
        let mut toasts = dismissed
            .as_ref()
            .map(|d| crate::app::toast("info", "Dismissed from the Inbox.", "It stays in History.", Some(&format!("{}changes/{}?in=history", esc(root), esc(d))), false))
            .unwrap_or_default();
        let Some(id) = id else {
            let view = format!("<div class=\"split\" id=\"split\">{}{}</div>", inbox_pane(&shell, &list, None, now), empty_detail(root, true, list.last_applied));
            let said = match (&say, &dismissed) {
                (Some(s), _) => s.clone(),
                (None, Some(_)) => "Dismissed from the Inbox. Inbox empty. Nothing waiting.".to_string(),
                _ => String::new(),
            };
            return Ok((200, crate::app::app_page_with("Inbox, nothing waiting", &shell, "", &view, &said, &toasts)));
        };
        let change = match if is_change_id(&id) { self.service.store.get(&id) } else { Ok(None) } {
            Ok(c) => c,
            // The list comes from the index; one record that cannot be read leaves the list
            // usable when nobody asked for that change by name (design section 26.4).
            Err(e) if chosen.is_none() => {
                crate::term::Printer::err().error(&e);
                let view = format!("<div class=\"split\" id=\"split\">{}{}</div>", inbox_pane(&shell, &list, Some(&id), now), unreadable_detail());
                return Ok((200, app_page("Inbox", &shell, "", &view, say.as_deref().unwrap_or(""))));
            }
            Err(e) => return Err(Self::read_failed(e)),
        };
        let Some(change) = change else {
            return Ok((404, message_page(&shell, "Not found", "There is no change with this id.")));
        };
        let view = self.service.view(&change);
        let at = ids.iter().position(|x| *x == id);
        let pending = |x: &String| list.summary(x).is_some_and(|c| c.status == crate::model::Status::Pending);
        let next_waiting = if view.status == crate::model::Status::Pending {
            None
        } else {
            let from = at.map_or(0, |i| i + 1);
            ids[from.min(ids.len())..].iter().chain(ids.iter()).find(|x| **x != id && pending(x)).cloned()
        };
        let fresh = self.take_decided(sid, &id);
        let cx = DetailContext {
            root,
            csrf,
            now_ms: now,
            retention_days: self.service.config.retention_days,
            recovery_interval_ms: self.service.limits.recovery_interval_ms,
            asked,
            error,
            message,
            in_history: false,
            list_query: String::new(),
            position: at.map(|i| (i + 1, ids.len())),
            prev: at.and_then(|i| i.checked_sub(1)).map(|i| ids[i].clone()),
            next: at.and_then(|i| ids.get(i + 1).cloned()),
            fresh,
            next_waiting,
            reachable: health.as_ref().is_none_or(|h| h.reachable),
            refused: health.and_then(|h| h.refused).map(|r| r.note),
            lock_timeout_ms: self.service.limits.lock_timeout_ms,
            dismissed: change.dismissed_at.clone(),
            rows_estimate: change.table_rows_estimate,
            agent_name: change.agent_name.clone(),
        };
        let (page, said) = split_view(&shell, Beside::Inbox(&list), &view, &cx, now, chosen.is_some());
        // A rejection moves on at once with its toast when the script is on: the toast waits,
        // hidden, for the script to show it on the next change (design section 26.12).
        if fresh && view.status == crate::model::Status::Rejected && cx.next_waiting.is_some() {
            let who = crate::detail::agent_words(change.agent_name.as_deref(), true);
            let sub = if change.reject_message.is_some() { format!("{who} sees your message the next time it checks the change.") } else { format!("{who} sees this the next time it checks the change.") };
            toasts.push_str(&crate::app::toast_markup("bad", "Rejected. Nothing was written.", &sub, Some(&format!("{}changes/{}?in=history", esc(root), esc(&id))), true));
        }
        let say = match (say, fresh, &dismissed) {
            (Some(s), _, _) => s,
            (None, true, _) => decided_words(&view),
            (None, false, Some(_)) => format!("Dismissed from the Inbox. Moved to the next change: {said}"),
            (None, false, None) if chosen.is_some() => said,
            _ => String::new(),
        };
        let title = format!("{}, {} · Inbox", title_text(&view), crate::detail::state_words(&view));
        Ok((200, crate::app::app_page_with(&title, &shell, if chosen.is_some() { "detail-open" } else { "" }, &page, &say, &toasts)))
    }

    /// History, with one decided change beside its list: `selected`, or the first. On a
    /// change's page the list's own page is `hpage`, since `page` is the page of rows there.
    fn history(&self, req: &Request<Incoming>, csrf: &str, root: &str, query: &HashMap<String, String>, selected: Option<&str>) -> Response<Body> {
        let listing = history_listing(query.get("status").map(String::as_str));
        let page_key = if selected.is_some() { "hpage" } else { "page" };
        let page = query.get(page_key).and_then(|p| p.parse::<usize>().ok()).filter(|p| *p >= 1 && *p <= 100_000).unwrap_or(1);
        let now = now_ms();
        let store = &self.service.store;
        let (total, mut items) = match store.history(listing, page, HISTORY_PAGE, now) {
            Ok(x) => x,
            Err(e) => return Self::read_failed(e),
        };
        store.look_again(items.iter_mut());
        let count = |l| store.history(l, 1, 0, now).map(|(n, _)| n).unwrap_or(0);
        let counts = [
            count(crate::store::Listing::Any(crate::store::DECIDED)),
            count(crate::store::Listing::Status(crate::model::Status::Applied)),
            count(crate::store::Listing::Status(crate::model::Status::Rejected)),
            count(crate::store::Listing::Any(crate::store::UNWRITTEN)),
        ];
        let sid = self.session_id(req);
        let shell = Shell { product: self.service.words().product, root, csrf, database: &self.service.config.database, waiting: store.pending().0, place: Place::History, health: self.health_now(), ends: self.session_ends(sid.as_deref()), agent: self.agent_side(), try_href: None };
        let list = HistoryList { listing, page, total, items: &items, counts, retention_days: self.service.config.retention_days };
        let ids = list.ids();
        let id = selected.map(str::to_string).or_else(|| ids.first().cloned());
        let say = self.take_say(sid.as_deref()).unwrap_or_default();
        let mut title = String::from("History");
        if let crate::store::Listing::Status(s) = listing {
            title.push_str(&format!(", {}", crate::page::status_word(s)));
        } else if crate::app::filter_name(listing) == "not-applied" {
            title.push_str(", Not applied");
        } else if listing == crate::store::Listing::Attention {
            title.push_str(", needs a look");
        }
        if page > 1 {
            title.push_str(&format!(", page {page}"));
        }
        let Some(id) = id else {
            let view = format!("<div class=\"split\" id=\"split\">{}{}</div>", history_pane(&shell, &list, None, now), empty_detail(root, false, None));
            return html(200, app_page(&title, &shell, "", &view, &say));
        };
        let change = if is_change_id(&id) { store.get(&id) } else { Ok(None) };
        let change = match change {
            Ok(Some(c)) => c,
            Ok(None) => return html(404, message_page(&shell, "Not found", "There is no change with this id.")),
            Err(e) if selected.is_none() => {
                crate::term::Printer::err().error(&e);
                let view = format!("<div class=\"split\" id=\"split\">{}{}</div>", history_pane(&shell, &list, Some(&id), now), unreadable_detail());
                return html(200, app_page(&title, &shell, "", &view, &say));
            }
            Err(e) => return Self::read_failed(e),
        };
        let view = self.service.view(&change);
        let at = ids.iter().position(|x| *x == id);
        let list_query = list.query();
        let cx = DetailContext {
            root,
            csrf,
            now_ms: now,
            retention_days: self.service.config.retention_days,
            recovery_interval_ms: self.service.limits.recovery_interval_ms,
            asked: Asked::from_query(query),
            error: None,
            message: String::new(),
            in_history: true,
            list_query,
            position: at.map(|i| (i + 1, ids.len())),
            prev: at.and_then(|i| i.checked_sub(1)).map(|i| ids[i].clone()),
            next: at.and_then(|i| ids.get(i + 1).cloned()),
            fresh: false,
            next_waiting: None,
            reachable: shell.health.as_ref().is_none_or(|h| h.reachable),
            refused: shell.health.as_ref().and_then(|h| h.refused.as_ref()).map(|r| r.note.clone()),
            lock_timeout_ms: self.service.limits.lock_timeout_ms,
            dismissed: change.dismissed_at.clone(),
            rows_estimate: change.table_rows_estimate,
            agent_name: change.agent_name.clone(),
        };
        let (page_html, said) = split_view(&shell, Beside::History(&list), &view, &cx, now, selected.is_some());
        if selected.is_some() {
            title = format!("{}, {} · History", title_text(&view), crate::detail::state_words(&view));
        }
        let say = if say.is_empty() && selected.is_some() { said } else { say };
        html(200, app_page(&title, &shell, if selected.is_some() { "detail-open" } else { "" }, &page_html, &say))
    }

    /// The Database page (design section 26.13).
    async fn database_page(&self, req: &Request<Incoming>, csrf: &str, root: &str) -> Response<Body> {
        let sid = self.session_id(req);
        let tables = self.tables().await;
        let service = &self.service;
        let health = self.health_now();
        let shell = Shell { product: service.words().product, root, csrf, database: &service.config.database, waiting: service.store.pending().0, place: Place::Database, health: health.clone(), ends: self.session_ends(sid.as_deref()), agent: self.agent_side(), try_href: None };
        let view = crate::setup::database_page(&crate::setup::DatabaseView {
            database: &service.config.database,
            words: service.words(),
            health: health.as_ref(),
            tables: match &tables {
                Ok(d) => Ok(d.as_ref()),
                Err(e) => Err(e.as_str()),
            },
            writer_role: &service.config.roles.writer,
            reader_role: &service.config.roles.reader,
            marker_note: service.marker_note(),
            max_rows: service.limits.max_rows,
            max_pending: service.limits.max_pending_changes,
            commands: &self.commands,
            now_ms: now_ms(),
            lock: &crate::app::phone_lock(&shell),
        });
        let say = self.take_say(sid.as_deref()).unwrap_or_default();
        html(200, app_page("Database", &shell, "", &view, &say))
    }

    /// The Agent page (design section 26.13).
    fn agent_page(&self, req: &Request<Incoming>, csrf: &str, root: &str) -> Response<Body> {
        let sid = self.session_id(req);
        let service = &self.service;
        let now = now_ms();
        let snapshot = service.agent.snapshot();
        let side = self.agent_side();
        let today = {
            let t = crate::util::local_time(now);
            now - ((t.hour * 3600 + t.minute * 60 + t.second) * 1000) - now.rem_euclid(1000)
        };
        let waiting = service.store.pending().0;
        let shell = Shell { product: service.words().product, root, csrf, database: &service.config.database, waiting, place: Place::Agent, health: self.health_now(), ends: self.session_ends(sid.as_deref()), agent: side.clone(), try_href: None };
        let mcp_url = self.mcp_url();
        let view = crate::setup::agent_page(&crate::setup::AgentView {
            root,
            snapshot: &snapshot,
            side: &side,
            now_ms: now,
            mcp_url: &mcp_url,
            commands: &self.commands,
            reader_role: &service.config.roles.reader,
            read_max_rows: service.limits.read_max_rows,
            proposed_today: service.store.proposed_since(today),
            waiting,
            lock: &crate::app::phone_lock(&shell),
        });
        let say = self.take_say(sid.as_deref()).unwrap_or_default();
        html(200, app_page("Agent", &shell, "", &view, &say))
    }

    /// Lock: ends the session on the server (design section 24.3). The same checks as any
    /// form: no agent token, an allowed Origin, the session's anti-forgery token, its own
    /// private path.
    async fn lock(&self, req: Request<Incoming>, segment: &str) -> Response<Body> {
        let (id, _, own_segment, _) = match self.form_post(req, "The agent token cannot lock the review page.").await {
            Ok(x) => x,
            Err(r) => return r,
        };
        if !own_segment.is_some_and(|mine| same_secret(mine.as_bytes(), segment.as_bytes())) {
            return text(403, UNLOCK_FIRST);
        }
        self.sessions.lock().expect("sessions").remove(&id);
        // Unlock then says "Locked." (walk-through F17): the address only asks for those words,
        // so anyone can ask for it, and it shows nothing else.
        let r = with_header(text(303, "Locked."), "Location", "/?locked=1");
        with_header(r, "Set-Cookie", &format!("{}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0", self.cookie_name))
    }

    fn change_json(&self, id: &str) -> Response<Body> {
        match if is_change_id(id) { self.service.store.get(id) } else { Ok(None) } {
            Ok(Some(change)) => {
                let mut body = serde_json::to_string_pretty(&self.service.view(&change)).unwrap_or_default();
                body.push('\n');
                respond(200, "application/json; charset=utf-8", body)
            }
            Ok(None) => text(404, "No such change."),
            Err(e) => {
                crate::term::Printer::err().error(&format!("{e}"));
                text(500, "Chopmark could not read this change's record.")
            }
        }
    }

    async fn mcp(&self, req: Request<Incoming>) -> Response<Body> {
        let token_ok = header(&req, AUTHORIZATION)
            .and_then(|a| a.strip_prefix("Bearer "))
            .filter(|t| !t.is_empty() && t.bytes().all(|c| c.is_ascii_alphanumeric() || b"-._~+/=".contains(&c)))
            .is_some_and(|t| same_secret(sha256_hex(t).as_bytes(), self.service.config.token_sha256.as_bytes()));
        if !token_ok {
            return with_header(text(401, "A valid bearer token is required."), "WWW-Authenticate", "Bearer");
        }
        let reply = if req.method() == Method::POST {
            let headers = mcp::Headers {
                accept: header(&req, "accept").map(str::to_string),
                content_type: header(&req, CONTENT_TYPE).map(str::to_string),
                protocol_version: header(&req, "mcp-protocol-version").map(str::to_string),
                method: header(&req, "mcp-method").map(str::to_string),
                name: header(&req, "mcp-name").map(str::to_string),
                session: header(&req, "mcp-session-id").map(str::to_string),
            };
            let body = match read_body(req, MAX_MCP_BODY).await {
                Ok(b) => b,
                Err(r) => return r,
            };
            mcp::handle_post(&self.service, &headers, &body).await
        } else {
            mcp::method_not_allowed()
        };
        let mut r = match reply.body {
            Some(body) => respond(reply.status, "application/json", serde_json::to_string(&body).unwrap_or_default()),
            None => {
                let mut r = Response::new(Full::new(Bytes::new()));
                *r.status_mut() = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::ACCEPTED);
                r
            }
        };
        if let Some(id) = &reply.session {
            r = with_header(r, "Mcp-Session-Id", id);
        }
        if reply.allow_post {
            r = with_header(r, "Allow", "POST");
        }
        r
    }

    /// The checks every form POST shares, in the interface's order. Returns the
    /// session's (id, csrf, unlocked) and the form.
    async fn form_post(
        &self,
        req: Request<Incoming>,
        agent_message: &str,
    ) -> Result<(String, String, Option<String>, HashMap<String, String>), Response<Body>> {
        if req.headers().contains_key(AUTHORIZATION) {
            return Err(text(403, agent_message));
        }
        let origin_ok = header(&req, ORIGIN).is_some_and(|o| self.allowed_origins.iter().any(|a| a == o));
        if !origin_ok {
            return Err(text(403, "This form must be sent from the review page (Origin missing or not allowed)."));
        }
        let session_id = self.session_id(&req);
        let commit = req.extensions().get::<CommitSlot>().cloned();
        let content_type = header(&req, CONTENT_TYPE).unwrap_or("").split(';').next().unwrap_or("").trim().to_ascii_lowercase();
        let body = read_body(req, MAX_FORM_BODY).await?;
        if content_type != "application/x-www-form-urlencoded" {
            return Err(text(415, "Send the form as application/x-www-form-urlencoded."));
        }
        let form = parse_form(&body);
        let csrf = form.get("csrf").cloned().unwrap_or_default();
        let session = session_id.and_then(|id| {
            let sessions = self.sessions.lock().expect("sessions");
            sessions.get(&id).map(|s| (id.clone(), s.csrf.clone(), if s.unlocked { s.segment.clone() } else { None }))
        });
        match session {
            Some((id, token, segment)) if !csrf.is_empty() && same_secret(csrf.as_bytes(), token.as_bytes()) => {
                if let Some(slot) = commit {
                    slot.0.store(ANSWERING, Ordering::SeqCst);
                }
                Ok((id, token, segment, form))
            }
            _ => Err(text(403, "The anti-forgery token is missing or wrong. Reload the review page and try again.")),
        }
    }

    async fn unlock(&self, req: Request<Incoming>) -> Response<Body> {
        let host = self.host(&req).to_string();
        let (old_id, csrf, _, form) = match self.form_post(req, "The agent token cannot unlock the review page.").await {
            Ok(x) => x,
            Err(r) => return r,
        };
        let next = safe_next(form.get("next"));
        match self.try_passphrase(form.get("passphrase").cloned().unwrap_or_default()).await {
            Err(wait) => {
                let page = clearing_cache(html(429, unlock_page(&csrf, &next, &host, Some(&TryError::Wait { seconds: wait }))));
                return with_header(page, "Retry-After", &wait.to_string());
            }
            Ok(false) => return clearing_cache(html(401, unlock_page(&csrf, &next, &host, Some(&self.wrong())))),
            Ok(true) => {}
        }
        // A fresh session for the unlocked browser, with its private path; the old one ends.
        self.sessions.lock().expect("sessions").remove(&old_id);
        let (id, _, segment) = self.new_session(true);
        let waiting = self.service.store.pending().0;
        if let Some(s) = self.sessions.lock().expect("sessions").get_mut(&id) {
            s.say = Some(format!("Unlocked. Inbox, {waiting} waiting."));
        }
        let segment = segment.unwrap_or_default();
        let mut r = clearing_cache(text(303, "Unlocked."));
        r = with_header(r, "Location", &format!("/s/{segment}{next}"));
        self.set_cookie(r, &id)
    }

    /// Dismiss, posted to /s/<segment>/changes/<id>/dismiss (design section 26.12): the same
    /// checks as every form (no agent token, an allowed Origin, the session's anti-forgery
    /// token, its own private path), and no passphrase, since it writes nothing to the
    /// database. Only a change that was not applied can be dismissed.
    async fn dismiss(&self, req: Request<Incoming>, segment: &str, id: String) -> Response<Body> {
        let (sid, csrf, own_segment, _) = match self.form_post(req, "The agent token cannot dismiss changes.").await {
            Ok(x) => x,
            Err(r) => return r,
        };
        if segment.is_empty() || !own_segment.is_some_and(|mine| same_secret(mine.as_bytes(), segment.as_bytes())) {
            return text(403, UNLOCK_FIRST);
        }
        match self.service.dismiss(&id).await {
            Ok(_) => {
                if let Some(s) = self.sessions.lock().expect("sessions").get_mut(&sid) {
                    s.dismissed = Some(id.clone());
                }
                // To the Inbox, which opens its first change: from .../changes/<id>/dismiss.
                with_header(text(303, "Dismissed."), "Location", "../../")
            }
            Err(Decision::NotFound) => text(404, "No such change."),
            Err(Decision::Conflict(message)) => match self.inbox_html(Some(&sid), &csrf, &format!("/s/{segment}/"), Some(&id), Asked::default(), Some(BarError::Top(message)), String::new(), Some(FormAnswer::at(segment, &id, None, None))) {
                Ok((_, body)) => html(409, body),
                Err(r) => r,
            },
            Err(Decision::Failed(e)) => {
                crate::term::Printer::err().error(&e);
                text(500, "Chopmark could not record that in its data directory.")
            }
            Err(_) => text(500, "Chopmark failed while handling this request."),
        }
    }

    /// The change's page in answer to a decision that did not go through: the Inbox with the
    /// bar in the same mode and the message kept. It is shown at
    /// /s/<segment>/changes/<id>/approve (or /reject), so its links go up two levels; "Try now"
    /// leads to the change's own page in the same mode (ruling X4 of the page states). `health`:
    /// the check the whole page is drawn from, when it answers "nothing was decided".
    #[allow(clippy::too_many_arguments)]
    fn decide_page(&self, sid: &str, segment: &str, id: &str, csrf: &str, mode: Mode, error: BarError, message: String, health: Option<crate::app::Health>) -> Result<(u16, String), Response<Body>> {
        let asked = Asked { mode: Some(mode), page: 1, ..Asked::default() };
        self.inbox_html(Some(sid), csrf, &format!("/s/{segment}/"), Some(id), asked, Some(error), message, Some(FormAnswer::at(segment, id, Some(mode), health)))
    }

    /// "Nothing was decided" (rulings U2, X1 and X4 of the page states): the page, all of it drawn
    /// from `health`, the check that found deciding off.
    #[allow(clippy::too_many_arguments)]
    fn nothing_decided(&self, sid: &str, segment: &str, id: &str, csrf: &str, mode: Mode, health: crate::app::Health, typed: String) -> Response<Body> {
        let refused = health.refused.is_some();
        match self.decide_page(sid, segment, id, csrf, mode, BarError::Off(refused), typed, Some(health)) {
            Ok((_, body)) => html(503, body),
            Err(r) => r,
        }
    }

    /// Approve or reject, posted to /s/<segment>/changes/<id>/approve (design section 26.7).
    async fn decide(&self, req: Request<Incoming>, segment: &str, id: String, approve: bool) -> Response<Body> {
        let (sid, csrf, own_segment, form) = match self.form_post(req, "The agent token cannot approve or reject changes.").await {
            Ok(x) => x,
            Err(r) => return r,
        };
        if segment.is_empty() || !own_segment.is_some_and(|mine| same_secret(mine.as_bytes(), segment.as_bytes())) {
            return text(403, UNLOCK_FIRST);
        }
        // Only a rejection carries a message to the agent; an approval that holds one, even
        // an empty one, is not a form this page sends.
        if approve && form.contains_key("message") {
            return text(400, "An approval carries no message to the agent. Only a rejection does. Nothing was approved.");
        }
        let change = match self.service.store.get(&id) {
            Ok(Some(c)) => c,
            Ok(None) => return text(404, "No such change."),
            Err(e) => return text(500, &e),
        };
        let mode = if approve { Mode::Approve } else { Mode::Reject };
        let typed = form.get("message").cloned().unwrap_or_default();
        let message = if approve { None } else { one_line_message(&typed) };
        let page = |status: u16, error: BarError, typed: String| match self.decide_page(&sid, segment, &id, &csrf, mode, error, typed, None) {
            Ok((_, body)) => html(status, body),
            Err(r) => r,
        };
        // Ruling U2 of the page states: while deciding is off, an approval posted anyway is
        // answered "nothing was decided" and why, before the passphrase is asked for (no try is
        // used up) and before anything of the change is touched. Ruling X1: serve asks the writer
        // itself now, rather than take what an open page last saw. Ruling X3: only of a change
        // that still waits; any other gets the answer that says what happened to it, as before.
        // The service takes the same rule where the approval is taken in (`ChangeService::approve`).
        // Ruling R2 of the owner's decisions: a rejection needs no database, and is taken in as at
        // any other time; no health check is made for it, so nothing is sent to the database.
        if approve && change.status == Status::Pending {
            let health = self.health_for_decision().await;
            if deciding_off(&health).is_some() {
                return self.nothing_decided(&sid, segment, &id, &csrf, mode, health, typed);
            }
        }
        if message.as_ref().is_some_and(|m| m.chars().count() > MESSAGE_MAX_CHARS) {
            let said = format!("The message is longer than {MESSAGE_MAX_CHARS} characters. Shorten it. Nothing was rejected.");
            return page(400, BarError::Message(said), typed);
        }
        match self.try_passphrase(form.get("passphrase").cloned().unwrap_or_default()).await {
            Err(wait) => return with_header(page(429, BarError::Try(TryError::Wait { seconds: wait }), typed), "Retry-After", &wait.to_string()),
            Ok(false) => return page(401, BarError::Try(self.wrong()), typed),
            Ok(true) => {}
        }
        let digest = form.get("digest").cloned().unwrap_or_default();
        // The decision runs in its own task: if the browser goes away, hyper drops this
        // request, but an apply that has started still runs to its end and records it.
        let service = self.service.clone();
        let task_id = id.clone();
        let decided = tokio::spawn(async move {
            if approve { service.approve(&task_id, &digest).await } else { service.reject(&task_id, &digest, message).await }
        })
        .await;
        let outcome = decided.unwrap_or_else(|e| Err(Decision::Failed(format!("the decision task failed: {e}"))));
        match outcome {
            Ok(_) => {
                // The change's page, shown next, may move on to the next change by itself.
                if let Some(s) = self.sessions.lock().expect("sessions").get_mut(&sid) {
                    s.decided = Some(id.clone());
                }
                // Relative, so the private path is not repeated: from .../changes/<id>/approve to .../changes/<id>.
                let mut r = text(303, "Decided.");
                r.headers_mut().insert(LOCATION, HeaderValue::from_str(&format!("../{id}")).expect("ASCII path"));
                r
            }
            Err(Decision::Conflict(message)) => {
                let current = self.service.store.get(&id).ok().flatten().unwrap_or(change);
                // A change decided before this decision arrived: the page says it was decided
                // elsewhere, with its outcome (design section 26.12).
                if current.status != Status::Pending {
                    let asked = Asked { elsewhere: true, ..Asked::default() };
                    return match self.inbox_html(Some(&sid), &csrf, &format!("/s/{segment}/"), Some(&id), asked, None, String::new(), Some(FormAnswer::at(segment, &id, None, None))) {
                        Ok((_, body)) => html(409, body),
                        Err(r) => r,
                    };
                }
                page(409, BarError::Top(message), typed)
            }
            Err(Decision::NotFound) => text(404, "No such change."),
            // Deciding went off between the check above and the decision: nothing was decided. The
            // page is drawn from the check that turned it off (ruling X4).
            Err(Decision::Off(off)) => match self.health_when_held() {
                Some(health) => self.nothing_decided(&sid, segment, &id, &csrf, mode, health, typed),
                None => page(503, BarError::Off(off == crate::service::DecidingOff::Refused), typed),
            },
            Err(Decision::Unrecorded { status, error }) => html(
                500,
                message_page(
                    &Shell { product: self.service.words().product, root: &format!("/s/{segment}/"), csrf: &csrf, database: &self.service.config.database, waiting: self.service.store.pending().0, place: Place::None, health: None, ends: None, agent: self.agent_side(), try_href: None },
                    "Not recorded yet",
                    &format!(
                        "The change is {}, but Chopmark could not record that in its data directory ({error}). It keeps the outcome and records it as soon as it can. This change's page will then show it.",
                        status.as_str()
                    ),
                ),
            ),
            Err(Decision::Failed(e)) => {
                crate::term::Printer::err().error(&format!("{e}"));
                text(500, "Chopmark failed while handling this request.")
            }
        }
    }
}

impl Web {
    /// A person closes a change Chopmark cannot decide (ruling R1 of the owner's decisions),
    /// posted to /s/<segment>/changes/<id>/close with `recorded` (written, not-written, dismiss):
    /// taken like a decision, with the same checks in the same order (no agent token, an allowed
    /// Origin, the session's anti-forgery token, its own private path) and the passphrase, with
    /// the decisions' limit on wrong tries. It sends nothing to the database, so it is taken in
    /// while deciding is off, as a rejection is (ruling R2).
    async fn close(&self, req: Request<Incoming>, segment: &str, id: String) -> Response<Body> {
        let (sid, csrf, own_segment, form) = match self.form_post(req, "The agent token cannot close changes.").await {
            Ok(x) => x,
            Err(r) => return r,
        };
        if segment.is_empty() || !own_segment.is_some_and(|mine| same_secret(mine.as_bytes(), segment.as_bytes())) {
            return text(403, UNLOCK_FIRST);
        }
        let Some(recorded) = form.get("recorded").and_then(|w| crate::model::Recorded::from_form_word(w)) else {
            return text(400, "Say what you found: written, not-written or dismiss. Nothing was recorded.");
        };
        match self.service.store.get(&id) {
            Ok(Some(_)) => {}
            Ok(None) => return text(404, "No such change."),
            Err(e) => return text(500, &e),
        }
        let mode = Mode::Close(recorded);
        let page = |status: u16, error: BarError| match self.decide_page(&sid, segment, &id, &csrf, mode, error, String::new(), None) {
            Ok((_, body)) => html(status, body),
            Err(r) => r,
        };
        match self.try_passphrase(form.get("passphrase").cloned().unwrap_or_default()).await {
            Err(wait) => return with_header(page(429, BarError::Try(TryError::Wait { seconds: wait })), "Retry-After", &wait.to_string()),
            Ok(false) => return page(401, BarError::Try(self.wrong())),
            Ok(true) => {}
        }
        let digest = form.get("digest").cloned().unwrap_or_default();
        match self.service.close(&id, &digest, recorded).await {
            Ok(_) => {
                if let Some(s) = self.sessions.lock().expect("sessions").get_mut(&sid) {
                    s.say = Some(crate::detail::closed_say(recorded).to_string());
                }
                // To the change's own page in History, from .../changes/<id>/close (ruling R40 of the
                // owner's decisions: a closed change is not shown in the Inbox).
                let mut r = text(303, "Recorded.");
                r.headers_mut().insert(LOCATION, HeaderValue::from_str(&format!("../{id}?in=history")).expect("ASCII path"));
                r
            }
            Err(Decision::NotFound) => text(404, "No such change."),
            // Closed already (another tab), settled by recovery meanwhile, or not a change
            // Chopmark cannot decide: the page as it is now, with why at the top.
            Err(Decision::Conflict(message)) => match self.inbox_html(Some(&sid), &csrf, &format!("/s/{segment}/"), Some(&id), Asked::default(), Some(BarError::Top(message)), String::new(), Some(FormAnswer::at(segment, &id, None, None))) {
                Ok((_, body)) => html(409, body),
                Err(r) => r,
            },
            Err(Decision::Failed(e)) => {
                crate::term::Printer::err().error(&e);
                text(500, "Chopmark could not record that in its data directory.")
            }
            Err(_) => text(500, "Chopmark failed while handling this request."),
        }
    }
}

/// The answer on a connection slot kept for the person, to a request that is not theirs. It
/// carries the headers every answer does, with the policy for no particular host.
fn kept_slot_busy() -> Response<Body> {
    let mut r = with_header(text(503, "Chopmark is serving as many connections as it allows. Try again in a few seconds."), "Retry-After", "5");
    security_headers(&mut r, None);
    r
}

/// A change's page answered at a form's address (.../approve, .../reject, .../dismiss): where the
/// bar's "Try now" leads, the change's own page, which a GET opens (ruling X4 of the page states;
/// audit U2A-5), and the health check the whole page is drawn from, when one is given (U2A-6).
struct FormAnswer {
    try_href: String,
    health: Option<crate::app::Health>,
}

impl FormAnswer {
    fn at(segment: &str, id: &str, mode: Option<Mode>, health: Option<crate::app::Health>) -> FormAnswer {
        let mode = mode.map(|m| format!("?decide={}", m.as_str())).unwrap_or_default();
        FormAnswer { try_href: format!("/s/{segment}/changes/{id}{mode}"), health }
    }
}

/// The detail pane for a change whose record cannot be read.
fn unreadable_detail() -> String {
    "<section class=\"detail-pane\" id=\"detail\" aria-label=\"Change\"><div class=\"dscroll\"><div class=\"empty\"><div class=\"empty-in\"><p>Chopmark could not read this change's record. The other changes in the list can be opened.</p></div></div></div></section>".to_string()
}

/// A response whose body never changes under its address (a typeface).
#[derive(Clone, Copy)]
struct Immutable;

/// The query of a request's address, read as a form is.
fn query(req: &Request<Incoming>) -> HashMap<String, String> {
    parse_form(req.uri().query().unwrap_or("").as_bytes())
}

/// The longest a response may go without any of it being written: a client that stops
/// reading cannot hold a connection slot, a kept one included (design section 24.12).
pub const WRITE_STALL: Duration = Duration::from_secs(10);

/// A connection whose writes must make progress: when a write or a flush has waited
/// WRITE_STALL without moving a byte, it fails, and hyper closes the connection. A decision
/// being applied is not affected: it runs in a task of its own (`decide`).
struct WriteDeadline<S> {
    inner: S,
    stalled: Option<std::pin::Pin<Box<tokio::time::Sleep>>>,
}

impl<S> WriteDeadline<S> {
    fn new(inner: S) -> WriteDeadline<S> {
        WriteDeadline { inner, stalled: None }
    }

    /// After the inner write was not ready: Pending while the deadline has not passed, an
    /// error once it has.
    fn waiting<T>(&mut self, cx: &mut std::task::Context<'_>) -> std::task::Poll<std::io::Result<T>> {
        let sleep = self.stalled.get_or_insert_with(|| Box::pin(tokio::time::sleep(WRITE_STALL)));
        match sleep.as_mut().poll(cx) {
            std::task::Poll::Ready(()) => std::task::Poll::Ready(Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "the response made no progress"))),
            std::task::Poll::Pending => std::task::Poll::Pending,
        }
    }
}

impl<S: tokio::io::AsyncRead + Unpin> tokio::io::AsyncRead for WriteDeadline<S> {
    fn poll_read(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>, buf: &mut tokio::io::ReadBuf<'_>) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl<S: tokio::io::AsyncWrite + Unpin> tokio::io::AsyncWrite for WriteDeadline<S> {
    fn poll_write(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>, buf: &[u8]) -> std::task::Poll<std::io::Result<usize>> {
        let this = &mut *self;
        match std::pin::Pin::new(&mut this.inner).poll_write(cx, buf) {
            std::task::Poll::Ready(r) => {
                this.stalled = None;
                std::task::Poll::Ready(r)
            }
            std::task::Poll::Pending => this.waiting(cx),
        }
    }

    fn poll_write_vectored(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        bufs: &[std::io::IoSlice<'_>],
    ) -> std::task::Poll<std::io::Result<usize>> {
        let this = &mut *self;
        match std::pin::Pin::new(&mut this.inner).poll_write_vectored(cx, bufs) {
            std::task::Poll::Ready(r) => {
                this.stalled = None;
                std::task::Poll::Ready(r)
            }
            std::task::Poll::Pending => this.waiting(cx),
        }
    }

    fn is_write_vectored(&self) -> bool {
        self.inner.is_write_vectored()
    }

    fn poll_flush(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<std::io::Result<()>> {
        let this = &mut *self;
        match std::pin::Pin::new(&mut this.inner).poll_flush(cx) {
            std::task::Poll::Ready(r) => {
                this.stalled = None;
                std::task::Poll::Ready(r)
            }
            std::task::Poll::Pending => this.waiting(cx),
        }
    }

    fn poll_shutdown(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

/// When the body of a request on a kept slot must have arrived (design section 19, item 1).
#[derive(Clone, Copy)]
struct BodyDeadline(tokio::time::Instant);

/// The state of the kept slot a POST /unlock arrived on: set to ANSWERING once its
/// whole body has arrived with a valid session cookie and form token, and not
/// before, so that until then a newer connection can take the slot (design
/// section 20, item 3).
#[derive(Clone)]
struct CommitSlot(Arc<AtomicU8>);

/// Reads a request body of at most `limit` bytes within BODY_TIMEOUT, or by the
/// request's BodyDeadline when it has one. A body that arrives too slowly is
/// answered 408 and the connection is closed (design section 16.1, "Limits").
async fn read_body(req: Request<Incoming>, limit: usize) -> Result<Bytes, Response<Body>> {
    let wait = match req.extensions().get::<BodyDeadline>() {
        Some(deadline) => deadline.0.saturating_duration_since(tokio::time::Instant::now()).min(BODY_TIMEOUT),
        None => BODY_TIMEOUT,
    };
    match tokio::time::timeout(wait, Limited::new(req.into_body(), limit).collect()).await {
        Err(_) => Err(with_header(text(408, "The request body took too long to arrive."), "Connection", "close")),
        Ok(Ok(collected)) => Ok(collected.to_bytes()),
        Ok(Err(e)) if e.downcast_ref::<http_body_util::LengthLimitError>().is_some() => Err(text(413, "The request body is too large.")),
        Ok(Err(_)) => Err(text(400, "The request body could not be read.")),
    }
}

/// Binds the loopback addresses. A taken port is reported in a plain sentence.
pub async fn bind(port: u16) -> Result<Vec<TcpListener>, String> {
    let in_use = |address: &str| {
        format!("Port {port} on {address} is already in use, perhaps by another Chopmark. Stop the program using it, or choose another port with --port.")
    };
    let primary = match TcpListener::bind(("127.0.0.1", port)).await {
        Ok(l) => l,
        Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => return Err(in_use("127.0.0.1")),
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
            return Err(format!("Chopmark is not allowed to listen on port {port} (ports below 1024 need special rights). Choose another port with --port."));
        }
        Err(e) => return Err(format!("Chopmark could not listen on 127.0.0.1 port {port}: {e}.")),
    };
    let mut listeners = vec![primary];
    // Browsers may try ::1 for "localhost" first; listen there too when the machine has IPv6.
    // If another program holds the port there, "localhost" could reach it instead: refuse.
    match TcpListener::bind(("::1", port)).await {
        Ok(l) => listeners.push(l),
        Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => return Err(in_use("[::1]")),
        Err(_) => {}
    }
    Ok(listeners)
}

/// How many of `max_connections` are kept for the person: at most KEPT_FOR_THE_PERSON, and at most half.
pub fn kept_slots(max_connections: usize) -> usize {
    KEPT_FOR_THE_PERSON.min(max_connections / 2)
}

/// A connection on a kept slot, and whether it has sent its request yet.
struct Kept {
    task: tokio::task::AbortHandle,
    state: Arc<AtomicU8>,
}

const WAITING: u8 = 0;
const ANSWERING: u8 = 1;

fn http1() -> hyper::server::conn::http1::Builder {
    let mut builder = hyper::server::conn::http1::Builder::new();
    builder.timer(TokioTimer::new()).header_read_timeout(IDLE_TIMEOUT);
    builder
}

/// Serves HTTP on the listeners, at most `max_connections` connections at a
/// time across all of them (design sections 16.1, 17 and 19). Every connection is
/// closed when it has waited IDLE_TIMEOUT for a request's headers. Of the
/// connections, kept_slots(max) are kept for the person: a connection that finds
/// every other slot taken gets one of them, must send its request within
/// KEPT_FIRST_REQUEST, and is closed after one answer (serve_kept). When those are
/// taken too, a new connection pushes out the oldest of them that has sent
/// nothing; when none has, it is closed at once.
pub fn serve(web: Arc<Web>, listeners: Vec<TcpListener>, max_connections: usize) {
    let kept_slots = kept_slots(max_connections);
    let general = Arc::new(tokio::sync::Semaphore::new(max_connections - kept_slots));
    let kept: Arc<Mutex<Vec<Kept>>> = Arc::new(Mutex::new(Vec::new()));
    for listener in listeners {
        let web = web.clone();
        let general = general.clone();
        let kept = kept.clone();
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    continue;
                };
                let _ = stream.set_nodelay(true);
                if let Ok(slot) = general.clone().try_acquire_owned() {
                    let web = web.clone();
                    tokio::spawn(async move {
                        let _slot = slot;
                        let service = hyper::service::service_fn(move |req| {
                            let web = web.clone();
                            async move { Ok::<_, Infallible>(web.handle(req).await) }
                        });
                        let _ = http1().serve_connection(TokioIo::new(WriteDeadline::new(stream)), service).await;
                    });
                    continue;
                }
                let mut kept = kept.lock().expect("kept connections");
                kept.retain(|k| !k.task.is_finished());
                if kept.len() >= kept_slots {
                    match kept.iter().position(|k| k.state.load(Ordering::SeqCst) == WAITING) {
                        Some(oldest) => kept.remove(oldest).task.abort(),
                        None => {
                            drop(stream);
                            continue;
                        }
                    }
                }
                let state = Arc::new(AtomicU8::new(WAITING));
                let task = tokio::spawn(serve_kept(web.clone(), stream, state.clone()));
                kept.push(Kept { task: task.abort_handle(), state });
            }
        });
    }
}

/// The requests a person needs before unlocking (design section 19, item 1): the
/// pages that show only the passphrase form, and the unlock post.
fn before_unlocking(req: &Request<Incoming>) -> bool {
    let path = req.uri().path();
    match *req.method() {
        Method::GET => path == "/" || path.strip_prefix("/changes/").is_some_and(is_change_id),
        Method::POST => path == "/unlock",
        _ => false,
    }
}

/// A connection on a kept slot serves one request and is then closed, so that no
/// connection, the person's own included, can sit idle on one (design section 19,
/// item 1). The request, headers and body, must arrive within KEPT_FIRST_REQUEST. It
/// is served when it carries an unlocked session's cookie or is one a person needs
/// before unlocking; anything else is answered 503. A POST /unlock without an
/// unlocked session does not commit the slot until its whole body has arrived, within
/// KEPT_UNLOCK_BODY, with a valid session cookie and form token (design section 20,
/// item 3): until then a newer connection can push it out.
async fn serve_kept(web: Arc<Web>, stream: tokio::net::TcpStream, state: Arc<AtomicU8>) {
    let deadline = tokio::time::Instant::now() + KEPT_FIRST_REQUEST;
    let seen = state.clone();
    let service = hyper::service::service_fn(move |mut req: Request<Incoming>| {
        let web = web.clone();
        let state = state.clone();
        async move {
            let unlocked = web.has_unlocked_session(&req);
            let response = if unlocked || before_unlocking(&req) {
                if unlocked || req.method() != Method::POST {
                    state.store(ANSWERING, Ordering::SeqCst);
                    req.extensions_mut().insert(BodyDeadline(deadline));
                } else {
                    let short = (tokio::time::Instant::now() + KEPT_UNLOCK_BODY).min(deadline);
                    req.extensions_mut().insert(BodyDeadline(short));
                    req.extensions_mut().insert(CommitSlot(state.clone()));
                }
                web.handle(req).await
            } else {
                state.store(ANSWERING, Ordering::SeqCst);
                kept_slot_busy()
            };
            Ok::<_, Infallible>(with_header(response, "Connection", "close"))
        }
    });
    let mut builder = http1();
    builder.keep_alive(false);
    let connection = builder.serve_connection(TokioIo::new(WriteDeadline::new(stream)), service);
    tokio::pin!(connection);
    tokio::select! {
        _ = &mut connection => return,
        _ = tokio::time::sleep_until(deadline) => {}
    }
    if seen.load(Ordering::SeqCst) == WAITING {
        // Nothing sent in time: the slot goes back (dropping the connection closes it).
        return;
    }
    let _ = connection.await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn a_write_that_makes_no_progress_for_ten_seconds_fails() {
        // Design section 24.12: the far end stops reading.
        use tokio::io::AsyncWriteExt;
        let (near, _far) = tokio::io::duplex(1024);
        let mut conn = WriteDeadline::new(near);
        let started = tokio::time::Instant::now();
        let result = conn.write_all(&vec![b'x'; 64 * 1024]).await;
        assert_eq!(result.unwrap_err().kind(), std::io::ErrorKind::TimedOut);
        assert!(started.elapsed() >= WRITE_STALL && started.elapsed() < WRITE_STALL + Duration::from_secs(1));
    }

    #[test]
    fn parses_forms_like_a_browser_sends_them() {
        let f = parse_form(b"csrf=a%2Bb&digest=abc&passphrase=tests+approve+with%20this&passphrase=second&next=%2Fchanges%2Fx&bad=%zz&empty=");
        assert_eq!(f["csrf"], "a+b");
        assert_eq!(f["passphrase"], "tests approve with this");
        assert_eq!(f["next"], "/changes/x");
        assert_eq!(f["bad"], "%zz");
        assert_eq!(f["empty"], "");
        assert_eq!(parse_form(b"x=%E6%9D%B1%E4%BA%AC")["x"], "東京");
        assert_eq!(parse_form(b"x=100%")["x"], "100%");
    }

    #[test]
    fn a_few_connections_are_kept_for_the_person_but_never_more_than_half() {
        assert_eq!(kept_slots(64), 4);
        assert_eq!(kept_slots(8), 4);
        assert_eq!(kept_slots(5), 2);
        assert_eq!(kept_slots(1), 0);
    }

    #[test]
    fn a_referrer_never_holds_more_than_the_origin() {
        // Under no-referrer a browser sends Origin: null on the page's own form posts,
        // which the server refuses; strict-origin keeps the real Origin there and never
        // puts the private path in a referrer.
        let mut response = text(404, "Not found.");
        security_headers(&mut response, Some("localhost:7420"));
        assert_eq!(response.headers()["Referrer-Policy"], "strict-origin");
        let html = unlock_page("token", "/", "localhost:7420", None);
        assert_eq!(html.matches("<meta name=\"referrer\"").count(), 1);
        assert!(html.contains("<meta name=\"referrer\" content=\"strict-origin\">"));
    }

    #[test]
    fn the_policy_allows_the_one_script_by_its_path_and_nothing_inline() {
        // Design section 26.9: the policy widens by the script's own path and by fetches of
        // this origin; everything else is as strict as before.
        let script = crate::style::script_path();
        for (host, src) in [("localhost:7420", format!("http://localhost:7420{script}")), ("127.0.0.1:7420", format!("http://127.0.0.1:7420{script}")), ("[::1]:7420", "'self'".to_string())] {
            let mut response = text(200, "x");
            security_headers(&mut response, Some(host));
            let csp = response.headers()["Content-Security-Policy"].to_str().unwrap().to_string();
            assert_eq!(
                csp,
                format!("default-src 'none'; style-src 'sha256-{}'; script-src {src}; connect-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'", css_hash())
            );
            for loose in ["unsafe-inline", "unsafe-eval", "unsafe-hashes", "data:", "img-src", "*"] {
                assert!(!csp.contains(loose), "{loose} in {csp}");
            }
        }
        // A response whose Host is not one of the allowed ones never reaches a route; its
        // policy still names no other host.
        let mut response = text(403, "Host not allowed.");
        security_headers(&mut response, None);
        assert!(response.headers()["Content-Security-Policy"].to_str().unwrap().contains("script-src 'self';"));
        // The answer on a slot kept for the person, to a request that is not theirs, is built
        // outside the routes; it carries the same headers (audit E, section 5).
        let busy = kept_slot_busy();
        assert_eq!(busy.status(), 503);
        assert_eq!(busy.headers()["Retry-After"], "5");
        let csp = busy.headers()["Content-Security-Policy"].to_str().unwrap();
        assert!(csp.starts_with("default-src 'none'; ") && csp.contains("; script-src 'self'; ") && csp.ends_with("base-uri 'none'"), "{csp}");
        assert_eq!(busy.headers()["Cross-Origin-Resource-Policy"], "same-origin");
        assert_eq!(busy.headers()["X-Frame-Options"], "DENY");
        assert_eq!(busy.headers()["X-Content-Type-Options"], "nosniff");
    }

    #[test]
    fn no_other_origin_may_load_an_answer_and_unlock_answers_clear_the_browsers_cache() {
        // Design section 26.14, A5 and A3: on every answer the app builds, the script and the
        // typefaces included; Clear-Site-Data only where clearing_cache puts it.
        for host in [Some("localhost:7420"), Some("[::1]:7420"), None] {
            let mut r = text(200, "x");
            security_headers(&mut r, host);
            assert_eq!(r.headers()["Cross-Origin-Resource-Policy"], "same-origin");
            assert!(r.headers().get("Clear-Site-Data").is_none());
        }
        let r = clearing_cache(text(200, "x"));
        assert_eq!(r.headers()["Clear-Site-Data"], "\"cache\"");
    }

    #[test]
    fn unlock_returns_only_to_this_servers_pages() {
        assert_eq!(safe_next(Some(&"/".to_string())), "/");
        assert_eq!(safe_next(Some(&"/changes/0f8fad5b-d9cb-469f-a165-70867728950e".to_string())), "/changes/0f8fad5b-d9cb-469f-a165-70867728950e");
        assert_eq!(safe_next(Some(&"https://evil.example/".to_string())), "/");
        assert_eq!(safe_next(Some(&"//evil.example".to_string())), "/");
        assert_eq!(safe_next(None), "/");
    }

    #[tokio::test(start_paused = true)]
    async fn the_tables_for_the_database_page_are_kept_thirty_seconds_and_a_failure_five() {
        // Design section 26.13: page loads do not read the catalogs each time.
        assert!(!tables_fresh(None));
        let read = TablesRead { at: tokio::time::Instant::now(), result: Ok(Arc::new(crate::engine::describe_sample(vec![]))) };
        let failed = TablesRead { at: tokio::time::Instant::now(), result: Err("no answer".into()) };
        tokio::time::advance(Duration::from_millis(4_999)).await;
        assert!(tables_fresh(Some(&read)) && tables_fresh(Some(&failed)));
        tokio::time::advance(Duration::from_millis(1)).await;
        assert!(tables_fresh(Some(&read)) && !tables_fresh(Some(&failed)), "a failure is tried again after 5 seconds");
        tokio::time::advance(Duration::from_millis(24_999)).await;
        assert!(tables_fresh(Some(&read)));
        tokio::time::advance(Duration::from_millis(1)).await;
        assert!(!tables_fresh(Some(&read)), "read again after 30 seconds");
        assert!(TABLES_TIMEOUT <= Duration::from_secs(5));
    }

    #[tokio::test(start_paused = true)]
    async fn the_health_check_runs_at_most_once_every_five_seconds_and_gives_up_after_two() {
        // Design section 26.12: however many pages and polls ask.
        let healthy = crate::app::Health { reachable: true, refused: None, round_trip_ms: Some(3), since: None, checked: 0, answering_since: Some(0), reader_can_log_in: Some(true), reader_since: None };
        assert!(health_due(None));
        let check = HealthCheck { at: tokio::time::Instant::now(), started: tokio::time::Instant::now(), health: healthy };
        for _ in 0..100 {
            assert!(!health_due(Some(&check)));
        }
        tokio::time::advance(Duration::from_millis(4_999)).await;
        assert!(!health_due(Some(&check)));
        tokio::time::advance(Duration::from_millis(1)).await;
        assert!(health_due(Some(&check)));
        assert!(HEALTH_TIMEOUT <= Duration::from_secs(2) && HEALTH_EVERY >= Duration::from_secs(5));
    }

    #[tokio::test(start_paused = true)]
    async fn x1_x4_a_decision_is_gated_by_a_writer_check_made_after_it_arrived_and_its_page_by_that_check() {
        // Rulings X1, X4 and Y1 of the page states. A page's check is used for 5 s; a decision
        // asks the writer again; only the writer's half turns deciding off; and a decision the
        // service held back is drawn from the check that turned deciding off.
        let dir = std::env::temp_dir().join(format!("chopmark-unit-x1-{}", crate::util::hex(&crate::util::random_bytes::<6>())));
        std::fs::create_dir_all(&dir).unwrap();
        let config = crate::engine::tests::sample_config("postgresql://r:p@127.0.0.1:1/app?sslmode=disable");
        let engine = crate::engine::fake::FakeEngine { reader_login: Some(false), ..Default::default() };
        let service = Arc::new(ChangeService::new(config, crate::config::Limits::default(), &dir, "http://localhost:7420".into(), crate::engine::AnyEngine::Test(engine)).unwrap());
        let crate::engine::AnyEngine::Test(fake) = service.engine_for_tests() else { panic!("the test adapter") };
        let web = Web::new(service.clone(), 7420, crate::setup::Commands::default());
        let pings = || fake.pings.load(Ordering::SeqCst);
        // The reader cannot log in, the writer answers: deciding stays on, the page says so.
        let h = web.health().await;
        assert!(h.reachable && h.reader_locked_out() && service.deciding_off().is_none());
        web.health().await;
        assert_eq!(pings(), 1, "a page's check is used for HEALTH_EVERY");
        // The writer stops answering. A page within 5 s still sees the last check; a decision does not.
        *fake.ping_fails.lock().unwrap() = Some(crate::engine::PingFailed::NoAnswer("no answer".into()));
        assert!(web.health().await.reachable && service.deciding_off().is_none());
        let at_decision = web.health_for_decision().await;
        assert_eq!(pings(), 2, "the decision asked the writer itself");
        assert!(!at_decision.reachable && service.deciding_off() == Some(crate::service::DecidingOff::NotReachable));
        assert_eq!(web.health_when_held().map(|h| h.checked), Some(at_decision.checked));
        // A later check clears it: a decision the service held back meanwhile is still drawn from
        // the check that turned deciding off, so its banner and its bars say one state.
        *fake.ping_fails.lock().unwrap() = None;
        tokio::time::advance(HEALTH_EVERY).await;
        let back = web.health().await;
        assert!(back.reachable && service.deciding_off().is_none());
        let held = web.health_when_held().expect("the check that turned deciding off");
        assert!(!held.reachable && deciding_off(&held) == Some(crate::service::DecidingOff::NotReachable));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
