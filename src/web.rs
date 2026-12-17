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
// other origin (a referrer holds at most the origin), every link on the pages is relative, and
// no response to a request without the path names it. The address the agent
// is given, /changes/<id>, asks for the passphrase.
//
// The page's POST routes need an Origin from the allow-list, the session
// cookie, the private path, the per-session anti-forgery token and the
// passphrase, which is rate-limited. The agent token is refused on them.

use crate::mcp;
use crate::page::{Place, Shell, css_hash, history_page, inbox_page, message_page, not_found_page, unlock_page};
use crate::sheet::{Asked, Context, ErrorAt, Mode, change_page};
use crate::passphrase::{AttemptLimiter, verify_passphrase};
use crate::service::{ChangeService, Decision, MESSAGE_MAX_CHARS, one_line_message};
use crate::model::Status;
use crate::store::Listing;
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

const MAX_MCP_BODY: usize = 4 * 1024 * 1024;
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
}

pub struct Web {
    service: Arc<ChangeService>,
    allowed_hosts: [String; 3],
    allowed_origins: [String; 3],
    cookie_name: String,
    sessions: Mutex<HashMap<String, Session>>,
    limiter: Mutex<AttemptLimiter>,
    /// At most two passphrase checks at once: each takes about 128 MiB for a fraction of a second.
    hashing: tokio::sync::Semaphore,
}

type Body = Full<Bytes>;

fn security_headers(response: &mut Response<Body>) {
    let h = response.headers_mut();
    h.insert("X-Content-Type-Options", HeaderValue::from_static("nosniff"));
    // strict-origin: a form post from the page carries its real Origin (with no-referrer a
    // browser sends `Origin: null`, which the Origin rule refuses), and a referrer holds at
    // most the origin, never the private path (design sections 23.18 and 24.12).
    h.insert("Referrer-Policy", HeaderValue::from_static("strict-origin"));
    h.insert("X-Frame-Options", HeaderValue::from_static("DENY"));
    h.insert("Cache-Control", HeaderValue::from_static("no-store"));
    let csp = format!("default-src 'none'; style-src 'sha256-{}'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'", css_hash());
    h.insert("Content-Security-Policy", HeaderValue::from_str(&csp).expect("ASCII header"));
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
    pub fn new(service: Arc<ChangeService>, port: u16) -> Web {
        let limits = &service.limits;
        let limiter = AttemptLimiter::new(limits.passphrase_max_failures, limits.passphrase_window_seconds);
        Web {
            allowed_hosts: [format!("localhost:{port}"), format!("127.0.0.1:{port}"), format!("[::1]:{port}")],
            allowed_origins: [format!("http://localhost:{port}"), format!("http://127.0.0.1:{port}"), format!("http://[::1]:{port}")],
            cookie_name: format!("chopmark_session_{port}"),
            sessions: Mutex::new(HashMap::new()),
            limiter: Mutex::new(limiter),
            hashing: tokio::sync::Semaphore::new(2),
            service,
        }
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
        sessions.insert(id.clone(), Session { csrf: csrf.clone(), created_at: now_ms(), unlocked, segment: segment.clone() });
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

    /// The passphrase page, which shows nothing about any change, for a page asked for without its private path.
    fn locked_page(&self, req: &Request<Incoming>, next: &str) -> Response<Body> {
        let (csrf, set) = self.session_for(req);
        let page = html(200, unlock_page(&csrf, &safe_next(Some(&next.to_string())), None));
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

    async fn handle(self: Arc<Self>, req: Request<Incoming>) -> Response<Body> {
        let mut response = self.route(req).await;
        security_headers(&mut response);
        // A typeface never changes under its name (its content hash is in it): it may be
        // kept for a year. Everything else is no-store.
        if response.extensions().get::<Immutable>().is_some() {
            response.headers_mut().insert("Cache-Control", HeaderValue::from_static("public, max-age=31536000, immutable"));
        }
        response
    }

    async fn route(&self, req: Request<Incoming>) -> Response<Body> {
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
            return self.locked_page(&req, "/");
        }
        not_found(&method)
    }

    /// Everything under /s/<segment>/: for the session whose private path it is, and nobody else.
    async fn private(&self, req: Request<Incoming>, segment: &str, inner: Option<&str>) -> Response<Body> {
        let method = req.method().clone();
        let csrf = self.unlocked(&req, segment);
        let Some(inner) = inner else {
            // "/s/<segment>" without the slash: relative links need it.
            return match csrf {
                Some(_) if method == Method::GET => with_header(text(303, "See the index."), "Location", &format!("/s/{segment}/")),
                _ => self.locked_page(&req, "/"),
            };
        };
        if inner == "/" && method == Method::GET {
            return match csrf {
                Some(csrf) => self.inbox(&csrf),
                None => self.locked_page(&req, "/"),
            };
        }
        if inner == "/history" {
            if method != Method::GET {
                return text(404, "Not found.");
            }
            return match csrf {
                Some(csrf) => self.history(&csrf, &query(&req)),
                None => self.locked_page(&req, "/"),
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
            if action == "approve" || action == "reject" {
                if method != Method::POST {
                    return with_header(text(405, "Use POST."), "Allow", "POST");
                }
                if !is_change_id(id) {
                    return text(404, "No such change.");
                }
                return self.decide(req, segment, id.to_string(), action == "approve").await;
            }
            return not_found(&method);
        }
        if method != Method::GET {
            return text(404, "Not found.");
        }
        if let Some(id) = rest.strip_suffix(".json") {
            return match csrf {
                Some(_) => self.change_json(id),
                None => text(403, UNLOCK_FIRST),
            };
        }
        match csrf {
            Some(csrf) => self.change_html(rest, &csrf, Asked::from_query(&query(&req))),
            None => self.locked_page(&req, &format!("/changes/{rest}")),
        }
    }

    /// The shell of a page of an unlocked session: `root` leads from the page's address
    /// back to the session's root.
    fn shell<'a>(&'a self, root: &'a str, csrf: &'a str, place: Place) -> Shell<'a> {
        Shell { root, csrf, database: &self.service.config.database, waiting: self.service.store.pending().0, place }
    }

    fn inbox(&self, csrf: &str) -> Response<Body> {
        let now = now_ms();
        match self.service.store.inbox(now) {
            Ok((waiting, attention, needing)) => html(200, inbox_page(&self.shell("./", csrf, Place::Inbox), &waiting, &attention, needing, now)),
            Err(e) => {
                crate::term::Printer::err().error(&format!("{e}"));
                text(500, "Chopmark could not read its records.")
            }
        }
    }

    fn history(&self, csrf: &str, query: &HashMap<String, String>) -> Response<Body> {
        let listing = match query.get("status").map(String::as_str) {
            Some("attention") => Listing::Attention,
            Some(s) => crate::page::HISTORY_FILTERS
                .iter()
                .chain([Status::Approved].iter())
                .find(|f| crate::page::status_class(**f) == s)
                .map_or(Listing::All, |f| Listing::Status(*f)),
            None => Listing::All,
        };
        let page = query.get("page").and_then(|p| p.parse::<usize>().ok()).filter(|p| *p >= 1 && *p <= 100_000).unwrap_or(1);
        let now = now_ms();
        match self.service.store.history(listing, page, crate::page::HISTORY_PAGE, now) {
            Ok((total, items)) => html(200, history_page(&self.shell("./", csrf, Place::History), listing, page, total, &items, self.service.config.retention_days, now)),
            Err(e) => {
                crate::term::Printer::err().error(&format!("{e}"));
                text(500, "Chopmark could not read its records.")
            }
        }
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
        let r = with_header(text(303, "Locked."), "Location", "/");
        with_header(r, "Set-Cookie", &format!("{}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0", self.cookie_name))
    }

    /// The context of a change's page: `root` leads back to the session's root.
    fn sheet_context<'a>(&'a self, shell: &'a Shell<'a>, asked: Asked) -> Context<'a> {
        Context {
            shell,
            asked,
            error: None,
            message: String::new(),
            now_ms: now_ms(),
            recovery_interval_ms: self.service.limits.recovery_interval_ms,
            retention_days: self.service.config.retention_days,
            waiting: self.service.store.waiting_ids(),
        }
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

    /// A change's page, at /s/<segment>/changes/<id>: links go up one level to the root.
    fn change_html(&self, id: &str, csrf: &str, asked: Asked) -> Response<Body> {
        match if is_change_id(id) { self.service.store.get(id) } else { Ok(None) } {
            Ok(Some(change)) => {
                let shell = self.shell("../", csrf, Place::None);
                html(200, change_page(&self.service.view(&change), &self.sheet_context(&shell, asked)))
            }
            Ok(None) => html(404, message_page(&self.shell("../", csrf, Place::None), "Not found", "There is no change with this id.")),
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
        let (old_id, csrf, _, form) = match self.form_post(req, "The agent token cannot unlock the review page.").await {
            Ok(x) => x,
            Err(r) => return r,
        };
        let next = safe_next(form.get("next"));
        match self.try_passphrase(form.get("passphrase").cloned().unwrap_or_default()).await {
            Err(wait) => {
                let page =
                    html(429, unlock_page(&csrf, &next, Some(&format!("Too many wrong passphrases. Try again in {wait} seconds."))));
                return with_header(page, "Retry-After", &wait.to_string());
            }
            Ok(false) => return html(401, unlock_page(&csrf, &next, Some("That passphrase is not right."))),
            Ok(true) => {}
        }
        // A fresh session for the unlocked browser, with its private path; the old one ends.
        self.sessions.lock().expect("sessions").remove(&old_id);
        let (id, _, segment) = self.new_session(true);
        let segment = segment.unwrap_or_default();
        let mut r = text(303, "Unlocked.");
        r = with_header(r, "Location", &format!("/s/{segment}{next}"));
        self.set_cookie(r, &id)
    }

    /// The change's page in answer to a decision that did not go through: in the same mode
    /// of the Decide block, with the message to the agent kept. It is shown at
    /// /s/<segment>/changes/<id>/approve (or /reject), so its links go up two levels.
    fn decide_page(&self, change: &crate::model::Change, csrf: &str, mode: Mode, error: Option<(String, ErrorAt)>, message: String) -> String {
        let shell = self.shell("../../", csrf, Place::None);
        let mut cx = self.sheet_context(&shell, Asked { mode: Some(mode), ..Asked::default() });
        cx.asked.page = 1;
        cx.error = error;
        cx.message = message;
        change_page(&self.service.view(change), &cx)
    }

    /// Approve or reject, posted to /s/<segment>/changes/<id>/approve (design section 24.5).
    async fn decide(&self, req: Request<Incoming>, segment: &str, id: String, approve: bool) -> Response<Body> {
        let (_, csrf, own_segment, form) = match self.form_post(req, "The agent token cannot approve or reject changes.").await {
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
        if message.as_ref().is_some_and(|m| m.chars().count() > MESSAGE_MAX_CHARS) {
            let said = format!("The message is longer than {MESSAGE_MAX_CHARS} characters. Shorten it. Nothing was rejected.");
            return html(400, self.decide_page(&change, &csrf, mode, Some((said, ErrorAt::Form)), typed));
        }
        match self.try_passphrase(form.get("passphrase").cloned().unwrap_or_default()).await {
            Err(wait) => {
                let said = format!("Too many wrong passphrases. Try again in {wait} seconds.");
                let page = html(429, self.decide_page(&change, &csrf, mode, Some((said, ErrorAt::Form)), typed));
                return with_header(page, "Retry-After", &wait.to_string());
            }
            Ok(false) => {
                let said = if approve { "That passphrase is not right. Nothing was approved." } else { "That passphrase is not right. The change was not rejected." };
                return html(401, self.decide_page(&change, &csrf, mode, Some((said.into(), ErrorAt::Form)), typed));
            }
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
                // Relative, so the private path is not repeated: from .../changes/<id>/approve to .../changes/<id>.
                let mut r = text(303, "Decided.");
                r.headers_mut().insert(LOCATION, HeaderValue::from_str(&format!("../{id}")).expect("ASCII path"));
                r
            }
            Err(Decision::Conflict(message)) => {
                let current = self.service.store.get(&id).ok().flatten().unwrap_or(change);
                // A change already decided, in the page's own words (design section 24.13, M6).
                let said = if current.status != Status::Pending {
                    format!("This change is {}. Only a pending change can be {}.", current.status.as_str(), if approve { "approved" } else { "rejected" })
                } else {
                    message
                };
                html(409, self.decide_page(&current, &csrf, mode, Some((said, ErrorAt::Top)), typed))
            }
            Err(Decision::NotFound) => text(404, "No such change."),
            Err(Decision::Unrecorded { status, error }) => html(
                500,
                message_page(
                    &self.shell("../../", &csrf, Place::None),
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
                let mut r = with_header(text(503, "Chopmark is serving as many connections as it allows. Try again in a few seconds."), "Retry-After", "5");
                security_headers(&mut r);
                r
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
        security_headers(&mut response);
        assert_eq!(response.headers()["Referrer-Policy"], "strict-origin");
        let html = unlock_page("token", "/", None);
        assert_eq!(html.matches("<meta name=\"referrer\"").count(), 1);
        assert!(html.contains("<meta name=\"referrer\" content=\"strict-origin\">"));
    }

    #[test]
    fn unlock_returns_only_to_this_servers_pages() {
        assert_eq!(safe_next(Some(&"/".to_string())), "/");
        assert_eq!(safe_next(Some(&"/changes/0f8fad5b-d9cb-469f-a165-70867728950e".to_string())), "/changes/0f8fad5b-d9cb-469f-a165-70867728950e");
        assert_eq!(safe_next(Some(&"https://evil.example/".to_string())), "/");
        assert_eq!(safe_next(Some(&"//evil.example".to_string())), "/");
        assert_eq!(safe_next(None), "/");
    }
}
