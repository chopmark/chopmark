// The review app's pages (design section 26): the shell every unlocked page shares (the
// sidebar, the list pane, the detail pane with its decision bar), Unlock, the Inbox and
// History lists, and the pages for an address that is not there. The change itself and the
// decision bar are in detail.rs.
//
// Every page is whole without the script: list items are links, the decision is two real
// forms, and every view is a page of its own. The one script (assets/app.js) only adds
// selection without a page load, shortcuts, copy buttons, the countdown, focus and the
// live region. Every value placed in the markup goes through `esc` or `text_markup`.

use crate::model::DatabaseIdentity;
use crate::model::{Action, Status};
use crate::page::{esc, prose_markup, shown_markup, text_markup};
use crate::store::{ATTENTION_SHOWN, ChangeSummary, Listing};
use crate::util::{local_time, ms_from_iso};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

// ---- icons (16 px at 1.75, or 12 px at 2.5 with `sm`) -----------------------------------

#[allow(dead_code)]
pub mod icon {
    macro_rules! svg {
        ($name:ident, $small:ident, $body:expr) => {
            pub const $name: &str = concat!("<svg class=\"i\" viewBox=\"0 0 24 24\" aria-hidden=\"true\" focusable=\"false\">", $body, "</svg>");
            pub const $small: &str = concat!("<svg class=\"i sm\" viewBox=\"0 0 24 24\" aria-hidden=\"true\" focusable=\"false\">", $body, "</svg>");
        };
    }
    svg!(INBOX, INBOX_SM, "<path d=\"M3.5 13h4.5l1.5 2.5h5L16 13h4.5\"/><path d=\"M5.6 5.3 3.5 13v5a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-5l-2.1-7.7A2 2 0 0 0 16.5 4h-9a2 2 0 0 0-1.9 1.3z\"/>");
    svg!(HISTORY, HISTORY_SM, "<path d=\"M3.5 12a8.5 8.5 0 1 0 2.5-6L3.5 8.5\"/><path d=\"M3.5 4v4.5H8\"/><path d=\"M12 7.5V12l3 2\"/>");
    svg!(LOCK, LOCK_SM, "<rect x=\"4.5\" y=\"10.5\" width=\"15\" height=\"10\" rx=\"2\"/><path d=\"M8 10.5v-3a4 4 0 0 1 8 0v3\"/>");
    svg!(DB, DB_SM, "<ellipse cx=\"12\" cy=\"5.5\" rx=\"7.5\" ry=\"2.75\"/><path d=\"M4.5 5.5v13c0 1.5 3.4 2.75 7.5 2.75s7.5-1.25 7.5-2.75v-13\"/><path d=\"M4.5 12c0 1.5 3.4 2.75 7.5 2.75s7.5-1.25 7.5-2.75\"/>");
    svg!(COPY, COPY_SM, "<rect x=\"8.5\" y=\"8.5\" width=\"11\" height=\"11\" rx=\"2\"/><path d=\"M15.5 8.5v-2a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2\"/>");
    svg!(BACK, BACK_SM, "<path d=\"m14.5 6.5-5.5 5.5 5.5 5.5\"/>");
    svg!(UP, UP_SM, "<path d=\"m6.5 14.5 5.5-5.5 5.5 5.5\"/>");
    svg!(DOWN, DOWN_SM, "<path d=\"m6.5 9.5 5.5 5.5 5.5-5.5\"/>");
    svg!(RIGHT, RIGHT_SM, "<path d=\"m9.5 6.5 5.5 5.5-5.5 5.5\"/>");
    svg!(WAVE, WAVE_SM, "<path d=\"M4.5 13.5c1.8-3 4-3.4 6.2-1.4s4.6 1.7 6.3-1.3\"/>");
    svg!(PLUS, PLUS_SM, "<path d=\"M12 5.5v13M5.5 12h13\"/>");
    svg!(MINUS, MINUS_SM, "<path d=\"M5.5 12h13\"/>");
    svg!(WARN, WARN_SM, "<path d=\"M10.3 4.6 2.9 17.5a2 2 0 0 0 1.7 3h14.8a2 2 0 0 0 1.7-3L13.7 4.6a2 2 0 0 0-3.4 0z\"/><path d=\"M12 10v3.5\"/><path d=\"M12 17h.01\"/>");
    svg!(KEY, KEY_SM, "<circle cx=\"8\" cy=\"15\" r=\"4\"/><path d=\"m11 12 8.5-8.5\"/><path d=\"m16.5 6.5 2.5 2.5\"/>");
    svg!(CLOCK, CLOCK_SM, "<circle cx=\"12\" cy=\"12\" r=\"8.5\"/><path d=\"M12 7.5V12l3 2\"/>");
    svg!(WAIT, WAIT_SM, "<circle cx=\"12\" cy=\"12\" r=\"7.5\" stroke-dasharray=\"2.4 2.6\"/>");
    svg!(CHECK, CHECK_SM, "<path d=\"m5 12.5 4.5 4.5L19 7.5\"/>");
    svg!(CROSS, CROSS_SM, "<path d=\"M6.5 6.5l11 11M17.5 6.5l-11 11\"/>");
    svg!(SHIELD, SHIELD_SM, "<path d=\"M12 3.5 5 6v5.5c0 4.2 2.9 7.6 7 9 4.1-1.4 7-4.8 7-9V6z\"/><path d=\"m9 12 2.2 2.2L15.5 10\"/>");
    svg!(SEND, SEND_SM, "<path d=\"M20.5 3.5 10 14\"/><path d=\"m20.5 3.5-6.5 17-4-6.5-6.5-4z\"/>");
    svg!(KEYBOARD, KEYBOARD_SM, "<rect x=\"2.5\" y=\"6\" width=\"19\" height=\"12\" rx=\"2\"/><path d=\"M6.5 10h.01M10 10h.01M13.5 10h.01M17 10h.01M7.5 14h9\"/>");
    svg!(UNDO, UNDO_SM, "<path d=\"M9 14.5 4.5 10 9 5.5\"/><path d=\"M4.5 10h10a5 5 0 0 1 0 10H11\"/>");
    svg!(ARROW, ARROW_SM, "<path d=\"M5 12h14M13 6l6 6-6 6\"/>");
    svg!(OK_CIRCLE, OK_CIRCLE_SM, "<circle cx=\"12\" cy=\"12\" r=\"8.5\"/><path d=\"m8.5 12.2 2.3 2.3 4.7-4.7\"/>");
    svg!(X_CIRCLE, X_CIRCLE_SM, "<circle cx=\"12\" cy=\"12\" r=\"8.5\"/><path d=\"m9.2 9.2 5.6 5.6M14.8 9.2l-5.6 5.6\"/>");
    svg!(PLUG, PLUG_SM, "<path d=\"M9 3.5v4M15 3.5v4\"/><path d=\"M6.5 7.5h11v3a5.5 5.5 0 0 1-11 0z\"/><path d=\"M12 16v4.5\"/>");
    svg!(FILE, FILE_SM, "<path d=\"M14 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-10z\"/><path d=\"M14 3.5v5h5\"/>");
    svg!(TERMINAL, TERMINAL_SM, "<rect x=\"3\" y=\"4.5\" width=\"18\" height=\"15\" rx=\"2.5\"/><path d=\"m7.5 9.5 2.5 2.5-2.5 2.5\"/><path d=\"M12.5 14.5h4\"/>");
    svg!(TRASH, TRASH_SM, "<path d=\"M4.5 7h15\"/><path d=\"M9.5 7V4.5h5V7\"/><path d=\"m6.5 7 1 12.5h9l1-12.5\"/><path d=\"M10.5 11v5M13.5 11v5\"/>");
    svg!(HIDE, HIDE_SM, "<path d=\"M3.5 3.5l17 17\"/><path d=\"M10.6 5.6c.5-.1.9-.1 1.4-.1 6 0 9.5 6.5 9.5 6.5a17 17 0 0 1-2.7 3.5\"/><path d=\"M6.6 6.7C3.9 8.4 2.5 12 2.5 12s3.5 6.5 9.5 6.5c1.6 0 3-.4 4.2-1\"/><path d=\"M9.9 10a2.75 2.75 0 0 0 3.9 3.9\"/>");
}

/// The mark: a rounded square with a bite out of its right side. Its colours come from the
/// stylesheet (no style attribute: the policy allows none).
const MARK: &str = "<svg class=\"mark\" viewBox=\"0 0 20 20\" aria-hidden=\"true\" focusable=\"false\"><rect class=\"m1\" width=\"20\" height=\"20\" rx=\"4.5\"/><rect class=\"m2\" x=\"11\" y=\"7\" width=\"9\" height=\"6\"/></svg>";
const MARK_LG: &str = "<svg class=\"mark-lg\" viewBox=\"0 0 20 20\" aria-hidden=\"true\" focusable=\"false\"><rect class=\"m1\" width=\"20\" height=\"20\" rx=\"4.5\"/><rect class=\"m2\" x=\"11\" y=\"7\" width=\"9\" height=\"6\"/></svg>";

/// The stamp of an applied change, as the receipt and the empty Inbox show it. `id` makes its
/// gradient and filter ids unique on the page. Only the characters an id of Chopmark's own
/// holds are kept (letters, digits, "-" and "_"), so a record's id, whatever its file says,
/// cannot end the attribute or the `url(#...)` it is written into (fix round 1, audit C, N5).
pub fn seal(id: &str) -> String {
    let id: String = id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').collect();
    format!(
        "<svg viewBox=\"-1 -1 22 22\" aria-hidden=\"true\" focusable=\"false\"><defs><linearGradient id=\"{id}\" x1=\"0\" y1=\"0\" x2=\"1\" y2=\"1\"><stop class=\"s1\" offset=\"0\"/><stop class=\"s2\" offset=\".55\"/><stop class=\"s3\" offset=\"1\"/></linearGradient><filter id=\"{id}-ink\" x=\"-10%\" y=\"-10%\" width=\"120%\" height=\"120%\" color-interpolation-filters=\"sRGB\"><feTurbulence type=\"fractalNoise\" baseFrequency=\"1.1\" numOctaves=\"3\" seed=\"4\" result=\"n\"/><feColorMatrix in=\"n\" type=\"matrix\" values=\"0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  12 0 0 0 -2.65\" result=\"k\"/><feComposite in=\"SourceGraphic\" in2=\"k\" operator=\"in\" result=\"inked\"/><feTurbulence type=\"fractalNoise\" baseFrequency=\".5\" numOctaves=\"1\" seed=\"9\" result=\"w\"/><feDisplacementMap in=\"inked\" in2=\"w\" scale=\".45\" xChannelSelector=\"R\" yChannelSelector=\"G\"/></filter></defs><path d=\"M4.5 0H15.5A4.5 4.5 0 0 1 20 4.5V7H11V13H20V15.5A4.5 4.5 0 0 1 15.5 20H4.5A4.5 4.5 0 0 1 0 15.5V4.5A4.5 4.5 0 0 1 4.5 0Z\" fill=\"url(#{id})\" filter=\"url(#{id}-ink)\"/><path class=\"s-edge\" d=\"M4.5 0H15.5A4.5 4.5 0 0 1 20 4.5V7H11V13H20V15.5A4.5 4.5 0 0 1 15.5 20H4.5A4.5 4.5 0 0 1 0 15.5V4.5A4.5 4.5 0 0 1 4.5 0Z\" fill=\"none\" stroke-width=\".25\"/></svg>"
    )
}

// ---- the document -------------------------------------------------------------------

/// A whole page: the one stylesheet (pinned by its hash), the one script (by its path, and
/// pinned to its bytes by the integrity attribute), a
/// skip link, the body, and the one polite live region, empty when the page loads (the
/// script writes into it).
pub fn document(title: &str, body_class: &str, body: &str) -> String {
    format!(
        "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><meta name=\"color-scheme\" content=\"dark\"><meta name=\"referrer\" content=\"strict-origin\"><title>{} · Chopmark</title><style>{}</style><script src=\"{}\" integrity=\"{}\" defer></script></head><body class=\"{}\"><a class=\"skip\" href=\"#main\">Skip to the content</a>{body}<div id=\"sr\" class=\"vh\" aria-live=\"polite\" aria-atomic=\"true\"></div></body></html>",
        esc(title),
        crate::style::CSS,
        crate::style::script_path(),
        crate::style::script_integrity(),
        esc(body_class),
    )
}

// ---- Unlock and the pages outside a session --------------------------------------------

/// What went wrong on the last try, as Unlock and the decision bar say it (design section 26.3).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TryError {
    /// A wrong passphrase, with the tries left before the wait.
    Wrong { left: usize },
    /// Too many wrong passphrases: the seconds to wait.
    Wait { seconds: u64 },
}

/// "4 tries left.", "1 try left."
fn tries_left(left: usize) -> String {
    format!("{left} {} left.", if left == 1 { "try" } else { "tries" })
}

/// "30 s", "9 min 47 s".
pub fn wait_words(seconds: u64) -> String {
    if seconds < 60 {
        format!("{seconds} s")
    } else if seconds % 60 == 0 {
        format!("{} min", seconds / 60)
    } else {
        format!("{} min {} s", seconds / 60, seconds % 60)
    }
}

impl TryError {
    pub fn words(&self) -> String {
        match self {
            TryError::Wrong { left } => format!("Wrong passphrase. {}", tries_left(*left)),
            TryError::Wait { seconds } => format!("Too many tries. Wait {}.", wait_words(*seconds)),
        }
    }
}

/// The page shown before the passphrase is given: no change, no count, no database. `host`
/// is the address the browser used (one of the three the server allows).
pub fn unlock_page(csrf: &str, next: &str, host: &str, error: Option<&TryError>) -> String {
    unlock_page_with(csrf, next, host, error, false)
}

/// Unlock right after Lock: it says "Locked." on the page and in the live region (SPEC-NOTES
/// section 6; walk-through F17).
pub fn unlock_page_locked(csrf: &str, next: &str, host: &str) -> String {
    unlock_page_with(csrf, next, host, None, true)
}

fn unlock_page_with(csrf: &str, next: &str, host: &str, error: Option<&TryError>, locked: bool) -> String {
    let (field_class, field_attrs, err) = match error {
        None => ("u-field", String::new(), String::new()),
        Some(e @ TryError::Wrong { .. }) => (
            "u-field err",
            " aria-invalid=\"true\" aria-describedby=\"unlock-err\"".to_string(),
            // What happens after the last try, and the way out when the passphrase is lost
            // (walk-through F17). The live region says only the error.
            format!(
                "<p class=\"u-err\" id=\"unlock-err\" tabindex=\"-1\" data-say=\"{w}\">{w}</p><p class=\"u-help\">After the last try, Unlock waits up to 10 minutes. Forgot the passphrase? Stop serve and run <span class=\"mono\">chopmark init --replace</span>: it sets a new passphrase and a new agent token.</p>",
                w = esc(&e.words())
            ),
        ),
        Some(e @ TryError::Wait { seconds }) => (
            "u-field err off",
            " aria-invalid=\"true\" aria-describedby=\"unlock-err\" disabled".to_string(),
            format!(
                "<p class=\"u-err\" id=\"unlock-err\" tabindex=\"-1\" data-wait=\"{seconds}\" data-say=\"{w}\">{w}</p>",
                w = esc(&e.words())
            ),
        ),
    };
    let off = if matches!(error, Some(TryError::Wait { .. })) { " disabled" } else { "" };
    let locked = if locked && error.is_none() { "<p class=\"u-locked\" data-say=\"Locked.\">Locked. Nothing waiting is lost.</p>" } else { "" };
    let body = format!(
        "<main id=\"main\" tabindex=\"-1\" class=\"unlock\"><div class=\"unlock-glow\" aria-hidden=\"true\"></div><form class=\"unlock-card\" method=\"post\" action=\"/unlock\"><div class=\"u-top\">{MARK_LG}<span class=\"u-brand\">Chopmark</span></div><h1 id=\"uTitle\">Unlock to review changes</h1>{locked}<p class=\"u-sub\">Enter the passphrase you chose when you ran <span class=\"mono\">chopmark init</span>. Your agent keeps working while this is locked. Nothing is written until you approve it.</p><input type=\"hidden\" name=\"csrf\" value=\"{csrf}\"><input type=\"hidden\" name=\"next\" value=\"{next}\"><label class=\"u-label\" for=\"passphrase\">Passphrase</label><div class=\"{field_class}\">{key}<input id=\"passphrase\" name=\"passphrase\" type=\"password\" autocomplete=\"current-password\" required autofocus{field_attrs}></div>{err}<button class=\"btn primary xl\" type=\"submit\" data-keys=\"Enter\"{off}>Unlock <kbd aria-hidden=\"true\">↵</kbd></button><div class=\"u-foot\"><span><span class=\"slot\"><span class=\"dot sm ok\"></span></span><span>Local app on {host}</span></span><span><span class=\"slot\">{clock}</span><span>Stays unlocked for 12 hours. Approving or rejecting asks for the passphrase again.</span></span></div></form></main>",
        csrf = esc(csrf),
        next = esc(next),
        key = icon::KEY,
        clock = icon::CLOCK_SM,
        host = esc(host),
    );
    let title = match error {
        Some(TryError::Wrong { .. }) => "Wrong passphrase · Unlock",
        Some(TryError::Wait { .. }) => "Too many tries · Unlock",
        None => "Unlock",
    };
    document(title, "locked", &body)
}

/// An address that is not there, outside an unlocked session's private path: Unlock's frame,
/// a heading and one way back. It names no database and no private path.
pub fn not_found_page() -> String {
    document(
        "Not found",
        "locked",
        &format!(
            "<main id=\"main\" tabindex=\"-1\" class=\"unlock\"><div class=\"unlock-glow\" aria-hidden=\"true\"></div><div class=\"unlock-card\"><div class=\"u-top\">{MARK_LG}<span class=\"u-brand\">Chopmark</span></div><h1>Not found</h1><p class=\"u-sub\">There is nothing at this address.</p><p class=\"u-back-link\"><a class=\"btn xl\" href=\"/\">Back to Chopmark</a></p></div></main>"
        ),
    )
}

// ---- the shell of an unlocked page ----------------------------------------------------

/// The place a page belongs to, marked in the sidebar.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Place {
    Inbox,
    History,
    Database,
    Agent,
    None,
}

/// The agent as the sidebar shows it (design sections 26.13 and 26.14): the name its client
/// gave, and whether it is heard from, in three states, since MCP over HTTP has no
/// connection to lose: Connected (heard within the last two minutes), Idle (heard since
/// serve started, but not lately: `last_call_ms`), Not connected (not heard since serve
/// started). `first_run`: nothing has been heard since serve started and there is no change
/// at all, so it says "No agent yet".
#[derive(Clone, Debug, Default, PartialEq)]
pub struct AgentSide {
    pub name: Option<String>,
    pub connected: bool,
    /// When it was last heard, once that is more than two minutes ago. None when it is
    /// connected, or was never heard since serve started.
    pub last_call_ms: Option<i64>,
    pub first_run: bool,
}

impl AgentSide {
    /// The name as the sidebar and the Agent page show it, as markup.
    pub fn label(&self) -> String {
        match &self.name {
            Some(n) => crate::agent::name_markup(n),
            None if self.first_run => "No agent yet".into(),
            None => "The agent".into(),
        }
    }

    /// "Connected", "Idle · last call 21:04" or "Not connected": plain text, Chopmark's own.
    pub fn status(&self) -> String {
        match (self.connected, self.last_call_ms) {
            (true, _) => "Connected".into(),
            (false, Some(ms)) => {
                let t = crate::util::local_time(ms);
                format!("Idle · last call {:02}:{:02}", t.hour, t.minute)
            }
            (false, None) => "Not connected".into(),
        }
    }
}

/// What every page of an unlocked session shares: the way back to the session's root (a
/// relative link, so no page spells out its private path), the anti-forgery token for Lock,
/// the database, the number waiting, and where the page belongs.
pub struct Shell<'a> {
    /// The engine as a sentence names it ("Postgres", "MySQL"), for the sidebar's socket line.
    pub product: &'static str,
    pub root: &'a str,
    pub csrf: &'a str,
    pub database: &'a DatabaseIdentity,
    pub waiting: usize,
    pub place: Place,
    /// The database's health as last checked, when it has been (design section 26.12).
    pub health: Option<Health>,
    /// When the session ends, in milliseconds since the epoch.
    pub ends: Option<i64>,
    /// The agent, for the sidebar's agent block.
    pub agent: AgentSide,
    /// Where the bar's "Try now" leads, when not to the page's own address: a page answered at a
    /// form's address (a decision's) leads to the change's own page, which a GET opens (ruling X4
    /// of the page states). None: the page's own address.
    pub try_href: Option<String>,
}

/// Whether the database answered the last health check (design section 26.12).
#[derive(Clone, Debug, PartialEq)]
pub struct Health {
    /// The writer logged in and `SELECT 1` answered (rulings X1 and Y1 of the page states): false
    /// turns deciding off.
    pub reachable: bool,
    /// The database answered, and serve refuses its sessions until it is started again (ruling
    /// F1 of round P3): what serve's log said, and the Server fact's words. The page says it in
    /// place of "not reachable"; approving and rejecting wait, as when the database does not answer.
    pub refused: Option<crate::engine::SessionsRefused>,
    /// How long the check took, when it answered.
    pub round_trip_ms: Option<u64>,
    /// Since when it has not answered, in milliseconds since the epoch.
    pub since: Option<i64>,
    /// When this check ran (design section 26.13: "checked 09:02").
    pub checked: i64,
    /// Since when every check has answered: the first answered check after a failed one, or
    /// after serve started.
    pub answering_since: Option<i64>,
    /// Whether the reader logged in (rulings X2 and Y1 of the page states): Some(false) when the
    /// server refused its login, None when not known. For the page only; never for deciding.
    pub reader_can_log_in: Option<bool>,
    /// Since when every check has found the reader's login refused (ruling X2), while it is.
    pub reader_since: Option<i64>,
}

impl Health {
    /// The health after a check: `checked` is the writer's round trip, or why it failed; `reader`
    /// what the reader's half found.
    pub fn after(previous: Option<&Health>, checked: Result<u64, crate::engine::PingFailed>, reader: Option<bool>, now_ms: i64) -> Health {
        let reader_since = (reader == Some(false)).then(|| previous.filter(|p| p.reader_can_log_in == Some(false)).and_then(|p| p.reader_since).unwrap_or(now_ms));
        match checked {
            Ok(ms) => Health {
                reachable: true,
                refused: None,
                round_trip_ms: Some(ms),
                since: None,
                checked: now_ms,
                answering_since: previous.filter(|p| p.reachable).and_then(|p| p.answering_since).or(Some(now_ms)),
                reader_can_log_in: reader,
                reader_since,
            },
            Err(failed) => Health {
                reachable: false,
                refused: match failed {
                    crate::engine::PingFailed::Refused(note) => Some(note),
                    crate::engine::PingFailed::NoAnswer(_) => None,
                },
                round_trip_ms: None,
                since: previous.filter(|p| !p.reachable).and_then(|p| p.since).or(Some(now_ms)),
                checked: now_ms,
                answering_since: None,
                reader_can_log_in: reader,
                reader_since,
            },
        }
    }

    /// Ruling X2 of the page states: the writer answers, and the server refused the reader's
    /// login. Deciding stays on; the agent cannot read until the reader can log in.
    pub fn reader_locked_out(&self) -> bool {
        self.reachable && self.reader_can_log_in == Some(false)
    }
}

/// Whether a database is reached through a Unix socket: its host is a path (ruling U4 of the
/// page states).
pub fn is_socket(host: &str) -> bool {
    host.starts_with('/')
}

/// "host:port", or the host alone when there is no port (a MySQL socket).
pub fn address(db: &DatabaseIdentity) -> String {
    if db.port.is_empty() { db.host.clone() } else { format!("{}:{}", db.host, db.port) }
}

fn lock_form(root: &str, csrf: &str, class: &str, button: &str) -> String {
    format!("<form class=\"{class}\" method=\"post\" action=\"{}lock\"><input type=\"hidden\" name=\"csrf\" value=\"{}\">{button}</form>", esc(root), esc(csrf))
}

/// The sidebar: the brand and version, the database (a link to the Database page), Inbox and
/// History, Database and Agent, the agent's block (a link to the Agent page), and Lock. On a
/// phone the stylesheet makes the four places the tab bar.
fn sidebar(shell: &Shell) -> String {
    let current = |p: Place| if shell.place == p { " aria-current=\"page\"" } else { "" };
    let count = if shell.waiting > 0 {
        format!("<span class=\"count\"><span aria-hidden=\"true\">{n}</span><span class=\"vh\">{n} waiting</span></span>", n = shell.waiting)
    } else {
        String::new()
    };
    let db = shell.database;
    format!(
        "<aside class=\"side\" aria-label=\"Sidebar\"><div class=\"side-head\">{MARK}<span class=\"brand\">Chopmark</span><span class=\"ver\">{VERSION}</span></div><a class=\"ws\" href=\"{root}database\" data-name=\"{name_text}\"><span class=\"slot\">{db_icon}</span><span class=\"ws-t\"><span class=\"ws-n\"><span class=\"v\">{name}</span></span>{state}</span>{dot}<span class=\"vh\">. Open Database</span></a><div class=\"nav-l\" id=\"navReview\">Review</div><nav class=\"nav\" aria-labelledby=\"navReview\"><a class=\"nav-item\" href=\"{root}\"{inbox}>{inbox_icon}<span>Inbox</span>{count}</a><a class=\"nav-item\" href=\"{root}history\"{history}>{history_icon}<span>History</span></a></nav><div class=\"nav-l\" id=\"navSetup\">Setup</div><nav class=\"nav\" aria-labelledby=\"navSetup\"><a class=\"nav-item\" href=\"{root}database\"{database}>{db_icon}<span>Database</span></a><a class=\"nav-item\" href=\"{root}agent\"{agent}>{agent_icon}<span>Agent</span></a></nav><div class=\"side-foot\">{side_agent}{lock}</div></aside>",
        db_icon = icon::DB,
        name = text_markup(&db.database),
        // What the live region says of the database, with text tokens (design section 26.14).
        name_text = esc(&crate::page::plain_tokens(&db.database)),
        // Ruling F1 of round P3: sessions refused for the server's version are not "not reachable".
        // Ruling U4 of the page states: a socket is named by its engine and the word "socket"; its
        // path stands on the Database page.
        // Ruling X2 of the page states: the database answers and the reader cannot log in; the
        // amber label says so, as for the two states in which deciding is off.
        state = match &shell.health {
            Some(h) if h.refused.is_some() => "<span class=\"ws-s warn\">Restart serve</span>".to_string(),
            Some(h) if !h.reachable => "<span class=\"ws-s warn\">Not reachable</span>".to_string(),
            Some(h) if h.reader_locked_out() => format!("<span class=\"ws-s warn\">{READER_LABEL}</span>"),
            _ if is_socket(&db.host) => format!("<span class=\"ws-s\">{} socket</span>", esc(shell.product)),
            _ => format!("<span class=\"ws-s\">{}</span>", esc(&address(db))),
        },
        dot = match &shell.health {
            Some(h) if h.reachable && !h.reader_locked_out() => "<span class=\"dot sm ok\" aria-hidden=\"true\"></span><span class=\"vh\">, reachable</span>",
            Some(_) => "<span class=\"dot sm warn\" aria-hidden=\"true\"></span>",
            None => "",
        },
        root = esc(shell.root),
        inbox = current(Place::Inbox),
        history = current(Place::History),
        database = current(Place::Database),
        agent = current(Place::Agent),
        inbox_icon = icon::INBOX,
        history_icon = icon::HISTORY,
        agent_icon = icon::TERMINAL,
        side_agent = side_agent(shell),
        lock = lock_form(shell.root, shell.csrf, "lock lock-side", &format!("<button class=\"nav-item\" type=\"submit\">{}<span>Lock</span></button>", icon::LOCK)),
    )
}

/// The agent's block at the foot of the sidebar: a dot (filled only when connected), its
/// name, and whether it is heard from: Connected, Idle with the time of its last call, or
/// Not connected (design sections 26.13 and 26.14). A link to the Agent page.
fn side_agent(shell: &Shell) -> String {
    let a = &shell.agent;
    format!(
        "<a class=\"side-agent\" href=\"{}agent\"><span class=\"slot\"><span class=\"dot sm {}\" aria-hidden=\"true\"></span></span><span class=\"sa-t\"><span class=\"sa-n\">{}</span><span class=\"sa-s\">{}</span></span><span class=\"vh\">. Open Agent</span></a>",
        esc(shell.root),
        if a.connected { "ok" } else { "off" },
        a.label(),
        esc(&a.status())
    )
}

/// The Lock button a phone shows in the Inbox header (the sidebar is its tab bar there).
pub(crate) fn phone_lock(shell: &Shell) -> String {
    lock_form(shell.root, shell.csrf, "lock ph-lock", &format!("<button class=\"icon-btn\" type=\"submit\" aria-label=\"Lock\">{}</button>", icon::LOCK))
}

/// An unlocked page: the sidebar and one main holding `view`. `body_class` is "detail-open"
/// when a phone shows a change rather than the list.
pub fn app_page(title: &str, shell: &Shell, body_class: &str, view: &str, say: &str) -> String {
    app_page_with(title, shell, body_class, view, say, "")
}

/// The same, with toasts: server-rendered, so they show without the script too.
pub fn app_page_with(title: &str, shell: &Shell, body_class: &str, view: &str, say: &str, toasts: &str) -> String {
    let say = if say.is_empty() { String::new() } else { format!(" data-say=\"{}\"", esc(say)) };
    let ends = shell.ends.map(|ms| format!(" data-ends=\"{ms}\"", )).unwrap_or_default();
    // The notice the script shows two minutes before the session ends: a session is never
    // made longer without the passphrase, so it says when, and what to do (design section 26.12).
    let notice = shell
        .ends
        .map(|ms| toast("warn", &format!("This session locks at {}.", hhmm(ms)), "Unlock again with the passphrase then. Nothing waiting is lost.", None, true).replacen("data-after-move=\"true\"", "data-ends-notice=\"true\"", 1))
        .unwrap_or_default();
    let toasts = format!("{toasts}{notice}");
    // Toasts sit low in the list pane, as the mock has them, and right after the list in the
    // DOM, so a toast's action is one Tab after the selected item (SPEC-NOTES section 5;
    // design section 26.14). A page without a list (Database, Agent) keeps them at the end of
    // its main area, over the content's corner, never over the sidebar.
    let (view, toasts) = if view.contains(TOASTS_SLOT) {
        (view.replacen(TOASTS_SLOT, &format!("<div id=\"toasts\" class=\"toasts\">{toasts}</div>"), 1), String::new())
    } else {
        (view.to_string(), format!("<div id=\"toasts\" class=\"toasts page-toasts\">{toasts}</div>"))
    };
    // What the script shows in place of a change that is slow to load.
    let skeleton = format!(
        "<template id=\"skeleton\"><div class=\"dbody\" aria-busy=\"true\"><span class=\"sk sk-meta\"></span><span class=\"sk sk-title\"></span><span class=\"sk sk-sub\"></span><span class=\"sk sk-card\"></span><span class=\"sk sk-card tall\"></span><p class=\"slow\" hidden>{}Taking longer than usual. Reading the change from <span class=\"mono\"><span class=\"v\">{}</span></span>.</p></div></template>",
        icon::CLOCK,
        text_markup(&shell.database.database)
    );
    document(
        title,
        &format!("app-body {body_class}").trim().to_string(),
        &format!(
            "<div class=\"app\">{}<main class=\"main\" id=\"main\" tabindex=\"-1\"{say}{ends}>{}<div class=\"view\">{view}</div>{toasts}</main></div>{}{skeleton}",
            sidebar(shell),
            sysbar(shell),
            shortcuts_panel()
        ),
    )
}

/// "21:04" in local time.
fn hhmm(ms: i64) -> String {
    let t = local_time(ms);
    format!("{:02}:{:02}", t.hour, t.minute)
}

/// What the bar says after the database's name while serve refuses the database's sessions
/// (ruling U1 of the page states): one short line, as the bar of a database that does not answer.
/// The whole explanation stands once, on the Database page; serve's log keeps the full sentence.
/// Ruling R2 of the owner's decisions: Reject works meanwhile; approving waits.
pub const REFUSED_BAR: &str = "serve must be started again because the server's version changed. You can read and reject; approving waits until then.";

/// What the bar says after where the database is, while it does not answer the writer (ruling R2).
pub const DOWN_BAR: &str = "You can read and reject; approving waits until it is back.";

/// What the bar says after the database's name while the database answers the writer and the
/// server refuses the reader's login (ruling X2 of the page states): one short line, as the other
/// two. Deciding stays on. Only `read` and `describe` use the reader: a proposal's preview runs as
/// the writer, so the bar does not say the agent cannot propose.
pub const READER_BAR: &str = "Chopmark's reading role cannot log in. Until it can, the agent cannot read the tables. You can still decide changes.";

/// The sidebar's amber label in that state (ruling X2 of the page states): it names the reading
/// role, so it cannot be read as being about the person (ruling R5 of the owner's decisions).
pub const READER_LABEL: &str = "Reading role cannot log in";

/// The bar across the app while deciding is off (design section 26.12): the writer gets no
/// answer, or serve refuses its sessions; and, with deciding on, while the reader cannot log in
/// (ruling X2 of the page states). The script's health poll takes it again from the page when the
/// state changes; without the script, "Try now" opens the page again (`Shell::try_href`). It is
/// not a live region of its own: the page's one notice speaks (ruling V1 of the page states).
/// `data-state` says which state it shows, so the script can tell a change between them.
fn sysbar(shell: &Shell) -> String {
    let Some(h) = shell.health.as_ref().filter(|h| !h.reachable || h.reader_locked_out()) else {
        return "<div class=\"sysbar\" id=\"sysbar\" role=\"status\" hidden></div>".into();
    };
    // Ruling F1 of round P3: the database answers, and serve refuses its sessions until it is
    // started again. Ruling U1 of the page states: one short line and a way to the Database
    // page, which says the rest (there the button would lead to the page itself). Ruling X2: the
    // same for a reader that cannot log in.
    let open = if shell.place == Place::Database { String::new() } else { format!("<a class=\"btn sm\" href=\"{}database\">Open Database</a>", esc(shell.root)) };
    if h.refused.is_some() || h.reachable {
        let (state, words) = if h.reachable { ("reader", READER_BAR) } else { ("refused", REFUSED_BAR) };
        return format!(
            "<div class=\"sysbar\" id=\"sysbar\" data-state=\"{state}\">{}<span><b class=\"mono\"><span class=\"v\">{}</span></b>: {words}</span>{open}</div>",
            icon::WARN,
            text_markup(&shell.database.database),
        );
    }
    let since = h.since.map(|ms| format!(" since {}", hhmm(ms))).unwrap_or_default();
    // Ruling R26 of the owner's decisions: a socket is named as the sidebar names it, by its engine
    // and the word "socket" (ruling U4 of the page states); its path stands on the Database page,
    // so the bar keeps the bound of the Postgres bar.
    let at = if is_socket(&shell.database.host) { format!("through its {} socket", esc(shell.product)) } else { format!("at <span class=\"mono\">{}</span>", esc(&address(shell.database))) };
    format!(
        "<div class=\"sysbar\" id=\"sysbar\" data-state=\"down\">{}<span><b class=\"mono\"><span class=\"v\">{}</span></b> is not reachable {at}{since}. {DOWN_BAR}<span class=\"sb-dim js-only\"> Chopmark checks again every 5 s.</span></span><a class=\"btn sm\" href=\"{}\" data-act=\"try-now\">Try now</a></div>",
        icon::WARN,
        text_markup(&shell.database.database),
        esc(shell.try_href.as_deref().unwrap_or(""))
    )
}

/// Where a list pane takes its toasts: right after the list (`app_page_with` fills it). Its
/// text cannot come from a value: every value on a page is escaped.
pub const TOASTS_SLOT: &str = "<div id=\"toasts\" class=\"toasts\"></div>";

/// A toast: what happened and, when there is one, a way to see it. `hidden` keeps it for the
/// script to show after it moves on.
pub fn toast(kind: &str, words: &str, sub: &str, view_href: Option<&str>, hidden: bool) -> String {
    toast_markup(kind, words, &esc(sub), view_href, hidden)
}

/// The same, with its second line given as markup, already escaped (the agent's name with
/// its tokens).
pub fn toast_markup(kind: &str, words: &str, sub: &str, view_href: Option<&str>, hidden: bool) -> String {
    let svg = match kind {
        "ok" => icon::OK_CIRCLE,
        "warn" => icon::WARN,
        "bad" => icon::X_CIRCLE,
        _ => icon::CLOCK,
    };
    let sub = if sub.is_empty() { String::new() } else { format!("<span>{sub}</span>") };
    let view = view_href.map(|h| format!("<a class=\"btn sm\" href=\"{h}\">View</a>")).unwrap_or_default();
    format!(
        "<div class=\"toast {kind}\" role=\"group\" aria-label=\"Notification\"{}>{svg}<div class=\"tx\">{}{sub}</div>{view}<button class=\"icon-btn sm\" type=\"button\" data-act=\"toast-close\" aria-label=\"Dismiss notification\" hidden>{}</button></div>",
        if hidden { " hidden data-after-move=\"true\"" } else { "" },
        esc(words),
        icon::CROSS_SM
    )
}

/// The keyboard shortcuts panel, a modal the script opens with ? or the hints bar's button.
/// Its switches keep their choice in the browser (chopmark.shortcuts, chopmark.autoMove).
fn shortcuts_panel() -> String {
    let row = |keys: &[&str], what: &str| format!("<dt>{}</dt><dd>{what}</dd>", keys.iter().map(|k| format!("<kbd>{k}</kbd>")).collect::<String>());
    format!(
        "<div id=\"kbdPanel\" class=\"kbd-panel\" role=\"dialog\" aria-modal=\"true\" aria-labelledby=\"kbdTitle\" hidden><div class=\"kp-h\"><h2 id=\"kbdTitle\">Keyboard shortcuts</h2><button class=\"icon-btn\" type=\"button\" data-act=\"kbd-close\" aria-label=\"Close\">{close}</button></div><button class=\"kp-sw\" type=\"button\" data-act=\"keys\" aria-pressed=\"true\"><span class=\"sw\"></span><span><b>Single-key shortcuts</b><span>J, K, A, R and ?. They never act while you type in a field. Turn them off if they clash with a screen reader or another tool.</span></span></button><dl class=\"kp-list\" id=\"kpList\">{rows}</dl><button class=\"kp-sw\" type=\"button\" data-act=\"automove\" aria-pressed=\"true\"><span class=\"sw\"></span><span><b>Move on automatically</b><span>After you approve or reject, the next change opens after 5 seconds. It waits while you point at or move into the change, and Esc stays.</span></span></button></div>",
        close = icon::CROSS,
        rows = [
            row(&["J"], "Next change"),
            row(&["K"], "Previous change"),
            row(&["A"], "Approve: opens the passphrase field"),
            row(&["R"], "Reject: opens the message box"),
            row(&["?"], "Show this panel"),
            row(&["↑", "↓"], "Move in the list, when the list has focus"),
            row(&["Home", "End"], "First and last change in the list"),
            row(&["↵"], "Open the change and move to its title"),
            row(&["Esc"], "Cancel, or stay on a receipt"),
            "<dt><kbd class=\"mod\">Ctrl ↵</kbd></dt><dd>Send a rejection</dd>".to_string(),
        ]
        .concat()
    )
}

/// A message in the app's shell: a change that is not there, an outcome not yet recorded.
pub fn message_page(shell: &Shell, title: &str, message: &str) -> String {
    let view = format!(
        "<div class=\"split solo\"><section class=\"detail-pane\" aria-labelledby=\"listH\"><header class=\"pane-head\"><div class=\"ph-t\"><h1 id=\"listH\" tabindex=\"-1\">{t}</h1></div></header><div class=\"dscroll\"><div class=\"empty\"><div class=\"empty-in\"><p>{m}</p><a class=\"btn\" href=\"{root}\">Back to the Inbox</a></div></div></div></section></div>",
        t = esc(title),
        m = esc(message),
        root = esc(shell.root)
    );
    app_page(title, shell, "", &view, "")
}

// ---- the lists ------------------------------------------------------------------------

/// "2 min", "1 h", "3 d": how long ago, short, for a list item.
fn short_ago(iso: &str, now_ms: i64) -> String {
    let Some(then) = ms_from_iso(iso) else { return String::new() };
    let s = (now_ms - then).max(0) / 1000;
    if s < 60 {
        "now".into()
    } else if s < 3600 {
        format!("{} min", s / 60)
    } else if s < 86_400 {
        format!("{} h", s / 3600)
    } else {
        format!("{} d", s / 86_400)
    }
}

/// "17 Dec 2026, 20:53:53" in local time.
pub fn full_time(iso: &str) -> String {
    ms_from_iso(iso).map(full_time_ms).unwrap_or_else(|| iso.to_string())
}

/// The same for a moment in milliseconds.
pub fn full_time_ms(ms: i64) -> String {
    const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let t = local_time(ms);
    format!("{} {} {}, {:02}:{:02}:{:02}", t.day, MONTHS[(t.month as usize).clamp(1, 12) - 1], t.year, t.hour, t.minute, t.second)
}

/// The kind of a change as its small square: update, insert or delete.
pub fn kind_mark(action: Action) -> String {
    let (class, svg) = match action {
        Action::Update => ("update", icon::WAVE_SM),
        Action::Insert => ("insert", icon::PLUS_SM),
        Action::Delete => ("delete", icon::MINUS_SM),
    };
    format!("<span class=\"kind {class}\" aria-hidden=\"true\">{svg}</span>")
}

/// The status chip: its words are the ones the person reads (design section 26.4).
/// `cannot_decide`: see `chip_of`.
pub fn status_chip(status: Status, cannot_decide: bool) -> String {
    let (class, svg, word) = chip_of(status, cannot_decide);
    format!("<span class=\"chip{class}\">{svg}{word}</span>")
}

/// The chip of a change a person closed (ruling R55 of the owner's decisions): the neutral chip,
/// with the words of "Cannot decide" (`chip_of`).
pub fn closed_chip() -> String {
    let (_, svg, word) = chip_of(Status::Unknown, true);
    format!("<span class=\"chip\">{svg}{word}</span>")
}

/// The chip's words for a change Chopmark cannot decide from the database (ruling U5 of the page
/// states): the start of the banner's lead, `engine::words::CANNOT_DECIDE`.
pub const CANNOT_DECIDE_CHIP: &str = "Cannot decide";

/// The status chip's class, icon and words for a change: as `chip_parts`, except an unknown change
/// that Chopmark cannot decide from the database (`cannot_decide`), where it has stopped trying to
/// settle it by itself and a person must look: the warning chip, "Cannot decide" (ruling U5).
pub fn chip_of(status: Status, cannot_decide: bool) -> (&'static str, &'static str, &'static str) {
    if status == Status::Unknown && cannot_decide {
        return (" warn", icon::WARN_SM, CANNOT_DECIDE_CHIP);
    }
    chip_parts(status)
}

pub fn chip_parts(status: Status) -> (&'static str, &'static str, &'static str) {
    match status {
        Status::Pending => ("", icon::WAIT_SM, "Waiting for you"),
        Status::Applied => (" ok", icon::CHECK_SM, "Applied"),
        Status::Rejected => (" bad", icon::CROSS_SM, "Rejected"),
        Status::Stale | Status::NotApplied => (" warn", icon::WARN_SM, "Not applied"),
        // Ruling U5 of the page states: Chopmark is still settling it by itself, so the chip is
        // neutral; "Cannot decide" (`chip_of`) is the state a person must act on.
        Status::Unknown | Status::Approved => ("", icon::CLOCK_SM, "Checking"),
    }
}

/// The short note a list item gives a change that needs a look.
fn look_note(c: &ChangeSummary) -> &'static str {
    // Ruling R1 of the owner's decisions: what the person recorded, beside "Cannot decide". Ruling
    // R42: short enough for its line; the change's own page keeps the full sentences.
    if let Some(closed) = &c.closed {
        return match closed.recorded {
            crate::model::Recorded::Written => "Recorded: written",
            crate::model::Recorded::NotWritten => "Recorded: not written",
            crate::model::Recorded::Dismissed => "Dismissed",
        };
    }
    match c.status {
        Status::Stale if c.other_engine => "made for another kind of database",
        Status::Stale => "rows changed first",
        Status::NotApplied if c.locked => "rows were locked",
        Status::NotApplied if c.read_note.is_some() => c.read_note.unwrap_or_default(),
        Status::NotApplied => "nothing was written",
        Status::Unknown => "whether it was written",
        Status::Approved => "being written now",
        _ => "",
    }
}

/// The chip of a decided change whose record was changed after it was made (ruling R7-LISTS-1), for
/// History and the Inbox's other groups; nothing for any other.
fn edited_chip(c: &ChangeSummary) -> String {
    if c.edited { format!(" <span class=\"chip warn\">{}Record changed</span>", icon::WARN_SM) } else { String::new() }
}

/// One list item: a link to the change, so the list works without the script. `href` is
/// already escaped. The selected item carries aria-current; the script turns the list into a
/// listbox with one tab stop.
fn list_item(c: &ChangeSummary, href: &str, selected: bool, time: &str, time_title: &str, third: &str) -> String {
    let action = c.action.unwrap_or_default();
    let table = (crate::engine::words::words_for(c.engine.as_deref()).shown_object)(&c.table.schema, &c.table.name);
    let third = if third.is_empty() { String::new() } else { format!("<span class=\"i-l3\">{third}</span>") };
    format!(
        "<a class=\"item\" id=\"opt-{id}\" href=\"{href}\" data-id=\"{id}\"{cur}>{kind}<span class=\"i-body\"><span class=\"i-l1\"><span class=\"i-title\">{title}</span><span class=\"i-tbl\" title=\"{table_title}\">{table}</span><span class=\"i-time\" title=\"{tt}\">{time}</span></span><span class=\"i-l2\">{reason}</span>{third}</span></a>",
        id = esc(&c.id),
        cur = if selected { " aria-current=\"true\"" } else { "" },
        kind = kind_mark(action),
        title = esc(&crate::page::action_words(action, &c.kind, c.row_count)),
        table = shown_markup(&table),
        table_title = esc(&crate::page::plain_tokens(&table)),
        tt = esc(time_title),
        time = esc(time),
        reason = prose_markup(&c.reason),
    )
}

/// The Inbox's lists: what needs a look (unknown changes Chopmark cannot decide and no person
/// closed, and stale or not applied in the last 24 hours), and what waits for the person, newest
/// first. `attention` also holds, after those, the changes Chopmark is still settling ("Checking":
/// being applied, or unknown and not given up on), which the Inbox shows with the changes that
/// wait, as the approved mock does (ruling R6 of the owner's decisions). `extra` is a change that
/// was just decided and is still the selected one: it keeps its place among the waiting ones
/// until the person moves on.
pub struct InboxList<'a> {
    pub attention: &'a [ChangeSummary],
    pub needing: usize,
    pub waiting: &'a [ChangeSummary],
    pub extra: Option<&'a ChangeSummary>,
    /// The change applied last, for the stamp of an empty Inbox (craft S10).
    pub last_applied: Option<&'a ChangeSummary>,
}

/// A change Chopmark is still settling by itself, shown "Checking" (ruling R6 of the owner's
/// decisions): being applied, or unknown and not given up on.
pub fn is_checking(c: &ChangeSummary) -> bool {
    c.status == Status::Approved || (c.status == Status::Unknown && !c.cannot_decide && c.closed.is_none())
}

impl InboxList<'_> {
    /// Every item in the order the list shows them: needs a look, being checked, then waiting.
    pub fn ids(&self) -> Vec<String> {
        let mut out: Vec<String> = self.look().iter().map(|c| c.id.clone()).collect();
        out.extend(self.checking().iter().map(|c| c.id.clone()));
        out.extend(self.waiting_group().iter().map(|c| c.id.clone()));
        out
    }

    /// What needs a look, as the list shows it: at most ATTENTION_SHOWN.
    fn look(&self) -> Vec<&ChangeSummary> {
        self.attention.iter().filter(|c| !is_checking(c)).take(ATTENTION_SHOWN).collect()
    }

    /// The changes Chopmark is still settling (ruling R41 of the owner's decisions: a group of
    /// their own, "Being checked"), newest first by when each was proposed, then by id, as
    /// "Needs a look" is (ruling R39).
    fn checking(&self) -> Vec<&ChangeSummary> {
        let mut out: Vec<&ChangeSummary> = self.attention.iter().filter(|c| is_checking(c)).collect();
        out.sort_by(|a, b| (b.created_at.as_str(), b.id.as_str()).cmp(&(a.created_at.as_str(), a.id.as_str())));
        out
    }

    /// The waiting group: the changes a person can decide, newest first, with the just-decided
    /// change in its place by when it was proposed. Never a change a person closed (ruling R40):
    /// History shows it.
    fn waiting_group(&self) -> Vec<&ChangeSummary> {
        let mut out: Vec<&ChangeSummary> = self.waiting.iter().collect();
        if let Some(x) = self.extra
            && x.closed.is_none()
            && !self.look().iter().any(|c| c.id == x.id)
            && !self.checking().iter().any(|c| c.id == x.id)
            && !out.iter().any(|c| c.id == x.id)
        {
            let at = out.iter().position(|c| c.created_at < x.created_at).unwrap_or(out.len());
            out.insert(at, x);
        }
        out
    }

    pub fn summary(&self, id: &str) -> Option<&ChangeSummary> {
        self.attention.iter().chain(self.waiting.iter()).chain(self.extra).find(|c| c.id == id)
    }
}

/// Past this many waiting changes the Inbox groups them by time (design section 26.12).
pub const TIME_GROUPS_OVER: usize = 20;

/// The Inbox pane: its header ("Inbox 9 waiting · 1 needs a look · 1 being checked"), the groups, and the
/// hints bar. `selected` is the change shown beside it.
pub fn inbox_pane(shell: &Shell, list: &InboxList, selected: Option<&str>, now_ms: i64) -> String {
    let root = esc(shell.root);
    let attention = list.look();
    let needing = list.needing.max(attention.len());
    let look = if needing > 0 { format!("<span class=\"sub look\">· {needing} {}</span>", if needing == 1 { "needs a look" } else { "need a look" }) } else { String::new() };
    // Ruling R50 of the owner's decisions: the header counts every group the list shows.
    let checking = list.checking().len();
    let checking = if checking > 0 { format!("<span class=\"sub\">· {checking} being checked</span>") } else { String::new() };
    let head = format!(
        "<header class=\"pane-head\"><div class=\"ph-t\"><h1 id=\"listH\" tabindex=\"-1\">Inbox</h1><span class=\"sub\" id=\"waitSub\">{} waiting</span>{look}{checking}</div>{}</header>",
        list.waiting.len(),
        phone_lock(shell)
    );
    let mut body = String::new();
    if !attention.is_empty() {
        let items: String = attention
            .iter()
            .map(|c| {
                let (class, svg, word) = chip_of(c.status, c.cannot_decide);
                let third = format!("<span class=\"chip{class}\">{svg}{word}</span><span class=\"i-note\">{}</span>{}", look_note(c), edited_chip(c));
                let at = c.decided_at.as_deref().unwrap_or(&c.updated_at);
                list_item(c, &format!("{root}changes/{}", esc(&c.id)), selected == Some(c.id.as_str()), &short_ago(at, now_ms), &format!("Decided {}", full_time(at)), &third)
            })
            .collect();
        let more = needing - attention.len();
        let more = if more > 0 {
            format!("<p class=\"list-more\">{more} more {}. <a class=\"link\" href=\"{root}history?status=attention\">See them in History</a></p>", if more == 1 { "needs a look" } else { "need a look" })
        } else {
            String::new()
        };
        body.push_str(&format!(
            "<div role=\"group\" aria-label=\"Needs a look, {n} {c}\"><div class=\"grp look\" aria-hidden=\"true\"><span>Needs a look</span><span class=\"n\">{n}</span></div>{items}{more}</div>",
            n = needing,
            c = if needing == 1 { "change" } else { "changes" }
        ));
    }
    // Ruling R41 of the owner's decisions: the changes Chopmark is still settling, a group of their
    // own with the existing group heading, between "Needs a look" and "Waiting for you"; each with
    // its neutral chip and its note (ruling R6).
    let checking = list.checking();
    if !checking.is_empty() {
        let items: String = checking
            .iter()
            .map(|c| {
                let third = format!("{}<span class=\"i-note\">{}</span>{}", status_chip(c.status, c.cannot_decide), look_note(c), edited_chip(c));
                list_item(c, &format!("{root}changes/{}", esc(&c.id)), selected == Some(c.id.as_str()), &short_ago(&c.created_at, now_ms), &format!("Proposed {}", full_time(&c.created_at)), &third)
            })
            .collect();
        let n = checking.len();
        body.push_str(&format!(
            "<div role=\"group\" aria-label=\"Being checked, {n} {}\"><div class=\"grp\" aria-hidden=\"true\"><span>Being checked</span><span class=\"n\">{n}</span></div>{items}</div>",
            if n == 1 { "change" } else { "changes" }
        ));
    }
    let waiting = list.waiting_group();
    if !waiting.is_empty() {
        let items_list: Vec<String> = waiting
            .iter()
            .map(|c| {
                let third = if c.status != Status::Pending {
                    // The change just decided keeps its place until the person moves on.
                    status_chip(c.status, c.cannot_decide)
                } else if c.edited {
                    // Ruling R6-DIGEST-1: one sentence, begun by the chip. Beside a change's own page
                    // the chip stands alone, so that the sentence there is only ever that change's.
                    let note = if selected.is_none() { " <span class=\"i-note\">after it was made; nothing was written</span>" } else { "" };
                    format!("<span class=\"chip warn\">{}Record changed</span>{note}", icon::WARN_SM)
                } else if c.earlier {
                    // Ruling R7-EARLIER-1.
                    format!("<span class=\"chip warn\">{}Never applied: earlier rules</span>", icon::WARN_SM)
                } else {
                    let mut parts = Vec::new();
                    if let Some(f) = c.flags {
                        if f.flags > 0 {
                            parts.push(format!("<span class=\"chip warn\">{}{} flagged {}</span>", icon::WARN_SM, f.flags, if f.flags == 1 { "value" } else { "values" }));
                        }
                        if f.cannot_undo {
                            parts.push(format!("<span class=\"chip warn\">{}Cannot be undone</span>", icon::WARN_SM));
                        }
                    }
                    parts.concat()
                };
                list_item(c, &format!("{root}changes/{}", esc(&c.id)), selected == Some(c.id.as_str()), &short_ago(&c.created_at, now_ms), &format!("Proposed {}", full_time(&c.created_at)), &third)
            })
            .collect();
        let items = items_list.concat();
        // Ruling R41: only the changes a person can decide, as the header and the badge count them.
        let n = list.waiting.len();
        if waiting.len() > TIME_GROUPS_OVER {
            // A long list is grouped by when each change was proposed (design section 26.12).
            let today = local_time(now_ms);
            let label = |c: &ChangeSummary| {
                let at = ms_from_iso(&c.created_at).unwrap_or(now_ms);
                let t = local_time(at);
                if now_ms - at <= 3_600_000 {
                    "Last hour"
                } else if t.days == today.days {
                    "Earlier today"
                } else if t.days + 1 == today.days {
                    "Yesterday"
                } else {
                    "Older"
                }
            };
            let mut groups: Vec<(&str, String, usize)> = Vec::new();
            for (c, markup) in waiting.iter().zip(items_list.iter()) {
                let l = label(c);
                match groups.last_mut() {
                    Some(g) if g.0 == l => {
                        g.1.push_str(markup);
                        g.2 += 1;
                    }
                    _ => groups.push((l, markup.clone(), 1)),
                }
            }
            for (l, markup, k) in groups {
                body.push_str(&format!(
                    "<div role=\"group\" aria-label=\"{l}, {k} {}\"><div class=\"grp\" aria-hidden=\"true\"><span>{l}</span><span class=\"n\">{k}</span></div>{markup}</div>",
                    if k == 1 { "change" } else { "changes" }
                ));
            }
        } else {
            // With only one group there is no group heading: the pane's header says it.
            let grp = if attention.is_empty() && checking.is_empty() {
                String::new()
            } else {
                format!("<div class=\"grp\" aria-hidden=\"true\"><span>Waiting for you</span><span class=\"n\">{n}</span></div>")
            };
            body.push_str(&format!("<div role=\"group\" aria-label=\"Waiting for you, {n} {}\">{grp}{items}</div>", if n == 1 { "change" } else { "changes" }));
        }
    }
    let empty = body.is_empty();
    if empty {
        body = format!("<div class=\"empty-m\">{}</div>", inbox_empty(shell.root, false, list.last_applied));
    }
    format!(
        "<section class=\"list-pane\" aria-labelledby=\"listH\">{head}<div class=\"list\" id=\"list\" data-list=\"inbox\" aria-labelledby=\"listH\">{body}</div>{TOASTS_SLOT}{}</section>",
        hints_bar(if empty { Hints::None } else { Hints::Decide })
    )
}

/// Which keys the hints bar names: J, K, A and R in an Inbox with changes, J and K in History,
/// none in an empty list (craft S10).
#[derive(Clone, Copy, PartialEq, Eq)]
enum Hints {
    Decide,
    Move,
    None,
}

/// The hints bar under the list. Single keys work only with the script, so it is hidden until
/// the script shows it; the stylesheet hides the keys while they are turned off (walk-through
/// F18).
fn hints_bar(hints: Hints) -> String {
    let keys = match hints {
        Hints::Decide => "<kbd>J</kbd><kbd>K</kbd> move<span class=\"sep\"></span><kbd>A</kbd> approve<span class=\"sep\"></span><kbd>R</kbd> reject",
        Hints::Move => "<kbd>J</kbd><kbd>K</kbd> move",
        Hints::None => "",
    };
    format!(
        "<footer class=\"list-foot\" id=\"listFoot\" hidden><span aria-hidden=\"true\" class=\"fk\">{keys}</span><button class=\"foot-btn\" type=\"button\" data-act=\"kbd\" aria-haspopup=\"dialog\" data-keys=\"?\">{}Shortcuts</button></footer>",
        icon::KEYBOARD
    )
}

/// What History lists by default, and its filters: every decided change, then applied,
/// rejected, and not applied (a stale change and one not applied).
pub const HISTORY_FILTERS: [(&str, &str); 4] = [("all", "All"), ("applied", "Applied"), ("rejected", "Rejected"), ("not-applied", "Not applied")];

/// The listing a History filter names; the earlier status names still work.
pub fn history_listing(status: Option<&str>) -> Listing {
    match status {
        None | Some("all") => Listing::Any(crate::store::DECIDED),
        Some("not-applied") => Listing::Any(crate::store::UNWRITTEN),
        Some("attention") => Listing::Attention,
        Some(s) => [Status::Pending, Status::Approved, Status::Applied, Status::Rejected, Status::Stale, Status::Unknown]
            .into_iter()
            .find(|f| f.as_str().replacen(' ', "-", 1) == s)
            .map_or(Listing::Any(crate::store::DECIDED), Listing::Status),
    }
}

/// The filter's name for a listing, as its link carries it.
pub fn filter_name(listing: Listing) -> String {
    match listing {
        Listing::All => "every".into(),
        Listing::Any(s) if s == crate::store::DECIDED => "all".into(),
        Listing::Any(_) => "not-applied".into(),
        Listing::Attention => "attention".into(),
        Listing::Status(s) => s.as_str().replacen(' ', "-", 1),
    }
}

pub const HISTORY_PAGE: usize = 50;

/// The History pane: its header, the filters with their counts, the items by day, and pages.
/// `query` carries the filter and page to each item's link (`?in=history&...`), escaped.
pub struct HistoryList<'a> {
    pub listing: Listing,
    pub page: usize,
    pub total: usize,
    pub items: &'a [ChangeSummary],
    /// The count of each filter, in the order of HISTORY_FILTERS.
    pub counts: [usize; 4],
    pub retention_days: u64,
}

impl HistoryList<'_> {
    /// The query that keeps this list beside a change: "?in=history&status=rejected&hpage=2".
    pub fn query(&self) -> String {
        let mut q = String::from("?in=history");
        let name = filter_name(self.listing);
        if name != "all" {
            q.push_str(&format!("&amp;status={name}"));
        }
        if self.page > 1 {
            q.push_str(&format!("&amp;hpage={}", self.page));
        }
        q
    }

    pub fn ids(&self) -> Vec<String> {
        self.items.iter().map(|c| c.id.clone()).collect()
    }
}

pub fn history_pane(shell: &Shell, list: &HistoryList, selected: Option<&str>, now_ms: i64) -> String {
    let root = esc(shell.root);
    let current = filter_name(list.listing);
    let seg: String = HISTORY_FILTERS
        .iter()
        .zip(list.counts)
        .map(|((name, word), n)| {
            let href = if *name == "all" { format!("{root}history") } else { format!("{root}history?status={name}") };
            format!("<a class=\"sg\" href=\"{href}\"{}>{word}<span class=\"n\">{n}</span></a>", if current == *name { " aria-current=\"page\"" } else { "" })
        })
        .collect();
    let decisions = list.counts[0];
    let head = format!(
        "<header class=\"pane-head\"><div class=\"ph-t\"><h1 id=\"listH\" tabindex=\"-1\">History</h1><span class=\"sub\">{decisions} {}</span></div>{}</header><nav class=\"seg\" aria-label=\"Show\">{seg}</nav>",
        if decisions == 1 { "decision" } else { "decisions" },
        phone_lock(shell)
    );
    let q = list.query();
    let mut body = String::new();
    if list.items.is_empty() {
        // One message, in the list, with the note on how long decisions are kept beside it;
        // the detail pane stays empty (craft S17).
        let words = if current == "all" && list.page == 1 { "No decisions yet." } else { "Nothing matches." };
        body.push_str(&format!("<div class=\"list-empty hist-empty\"><p>{words}</p><p class=\"keep\">Decided changes are kept for {} {}.</p></div>", list.retention_days, if list.retention_days == 1 { "day" } else { "days" }));
    } else {
        let today = local_time(now_ms);
        let mut groups: Vec<(String, Vec<&ChangeSummary>)> = Vec::new();
        let mut day: Option<i64> = None;
        for c in list.items {
            let at = c.decided_at.as_deref().unwrap_or(&c.updated_at);
            let t = ms_from_iso(at).map(local_time).unwrap_or(today);
            if day != Some(t.days) {
                groups.push((crate::page::day_label(&t, &today), Vec::new()));
                day = Some(t.days);
            }
            groups.last_mut().expect("a group").1.push(c);
        }
        for (label, items) in groups {
            let n = items.len();
            let rows: String = items
                .iter()
                .map(|c| {
                    let at = c.decided_at.as_deref().unwrap_or(&c.updated_at);
                    let t = ms_from_iso(at).map(local_time).unwrap_or(today);
                    let mut third = if c.closed.is_some() { closed_chip() } else { status_chip(c.status, c.cannot_decide) };
                    // An engine that gives no transaction id (MySQL) names none: no bare "tx"
                    // (ruling U8 of the page states).
                    if let (Status::Applied, Some(tx)) = (c.status, c.transaction_id.as_ref().filter(|t| !t.is_empty())) {
                        third.push_str(&format!("<span class=\"i-note\">tx <span class=\"mono\">{}</span></span>", esc(tx)));
                    }
                    let note = look_note(c);
                    if !note.is_empty() && c.status != Status::Approved {
                        // A closed change's note is a sentence of its own after the chip (ruling R1
                        // of the owner's decisions); white space between the line's items is not drawn.
                        let gap = if c.closed.is_some() { " " } else { "" };
                        third.push_str(&format!("{gap}<span class=\"i-note\">{note}</span>"));
                    }
                    if let Some(of) = &c.undo_of {
                        third.push_str(&format!("<span class=\"i-note\">undoes <span class=\"mono\">{}</span></span>", esc(&of.chars().take(8).collect::<String>())));
                    }
                    if c.status == Status::Rejected && c.reject_message.is_some() {
                        third.push_str("<span class=\"i-note\">with a message</span>");
                    }
                    third.push_str(&edited_chip(c));
                    list_item(c, &format!("{root}changes/{}{q}", esc(&c.id)), selected == Some(c.id.as_str()), &format!("{:02}:{:02}", t.hour, t.minute), &format!("Decided {}", full_time(at)), &third)
                })
                .collect();
            body.push_str(&format!(
                "<div role=\"group\" aria-label=\"{l}, {n} {c}\"><div class=\"grp\" aria-hidden=\"true\"><span>{l}</span><span class=\"n\">{n}</span></div>{rows}</div>",
                l = esc(&label),
                c = if n == 1 { "change" } else { "changes" }
            ));
        }
    }
    let pages = list.total.div_ceil(HISTORY_PAGE).max(1);
    let mut foot = String::new();
    if pages > 1 {
        let filter = if current == "all" { String::new() } else { format!("status={current}&amp;") };
        let link = |p: usize, word: &str| format!("<a class=\"link\" href=\"{root}history?{filter}page={p}\">{word}</a>");
        let prev = if list.page > 1 { link(list.page - 1, "Previous") } else { String::new() };
        let next = if list.page < pages { link(list.page + 1, "Next") } else { String::new() };
        let first = (list.page - 1) * HISTORY_PAGE + 1;
        let last = first + list.items.len().saturating_sub(1);
        foot = format!("<nav class=\"list-pages\" aria-label=\"Pages of History\"><span>{first} to {last} of {}</span>{prev}{next}</nav>", list.total);
    }
    let keep = if list.items.is_empty() { String::new() } else { format!("<p class=\"keep\">Decided changes are kept for {} {}.</p>", list.retention_days, if list.retention_days == 1 { "day" } else { "days" }) };
    format!(
        "<section class=\"list-pane\" aria-labelledby=\"listH\">{head}<div class=\"list\" id=\"list\" data-list=\"history\" aria-labelledby=\"listH\">{body}{foot}{keep}</div>{TOASTS_SLOT}{}</section>",
        hints_bar(if list.items.is_empty() { Hints::None } else { Hints::Move })
    )
}

/// Which list stands beside a change.
pub enum Beside<'a> {
    Inbox(&'a InboxList<'a>),
    History(&'a HistoryList<'a>),
}

/// The list beside one change, and the change's pane: the one place both lists are joined to a
/// change. The list marks the change the pane shows, taken from the change itself, so the mark
/// cannot depend on the bar's mode, an error, a decision, or how the page was reached. Returns
/// the view and what the live region says for the change.
pub fn split_view(shell: &Shell, beside: Beside, view: &crate::view::ChangeView, cx: &crate::detail::DetailContext, now_ms: i64, show_detail: bool) -> (String, String) {
    let (pane, said) = crate::detail::detail_pane(view, cx);
    let shown = Some(view.change_id.as_str());
    let list = match beside {
        Beside::Inbox(list) => inbox_pane(shell, list, shown, now_ms),
        Beside::History(list) => history_pane(shell, list, shown, now_ms),
    };
    let split = if show_detail { " show-detail" } else { "" };
    (format!("<div class=\"split{split}\" id=\"split\">{list}{pane}</div>"), said)
}

/// What an empty Inbox says, in the list on a phone and in the detail pane on wider screens:
/// the stamp and the change applied last, when there is one, as the mock has them (craft S10).
fn inbox_empty(root: &str, heading: bool, last: Option<&ChangeSummary>) -> String {
    let h = if heading { "<h2 id=\"emptyH\" tabindex=\"-1\">Nothing waiting.</h2>" } else { "<p class=\"sum\">Nothing waiting.</p>" };
    let (stamp, line) = match last {
        Some(c) => {
            let at = c.decided_at.as_deref().unwrap_or(&c.updated_at);
            let tx = c.transaction_id.as_ref().filter(|t| !t.is_empty()).map(|t| format!(" · tx <span class=\"mono\">{}</span>", esc(t))).unwrap_or_default();
            (
                format!("<span class=\"seal-sm\" aria-hidden=\"true\">{}</span>", seal(if heading { "seal-empty" } else { "seal-empty-m" })),
                format!("<p class=\"last\">Last applied {}{tx}</p>", crate::page::hour_minute(at)),
            )
        }
        None => (String::new(), String::new()),
    };
    format!(
        "<div class=\"empty\"><div class=\"empty-in\">{stamp}{h}<p>Your agent’s next change shows up here. Reload to check.</p>{line}<div><a class=\"btn\" href=\"{}history\">Open History {}</a></div></div></div>",
        esc(root),
        icon::ARROW
    )
}

/// The detail pane when no change is selected: an empty Inbox, under the pane's header line
/// as the mock has it (craft S10), or History with nothing to show, which leaves the pane
/// empty: the list says it (craft S17).
pub fn empty_detail(root: &str, inbox: bool, last: Option<&ChangeSummary>) -> String {
    let head = "<header class=\"pane-head dh\"><div class=\"dh-in\"></div></header>";
    let inner = if inbox { inbox_empty(root, true, last) } else { String::new() };
    format!("<section class=\"detail-pane\" id=\"detail\" aria-label=\"Change\">{head}<div class=\"dscroll\">{inner}</div></section>")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn summary(id: &str, undo_of: Option<&str>, status: Status, at: &str) -> ChangeSummary {
        let mut change = crate::store::tests::sample(id, status, at);
        change.kind = if undo_of.is_some() { "undo" } else { "change" }.into();
        change.undo_of = undo_of.map(str::to_string);
        change.reason = format!("Reason of {id} <i>.");
        change.digest = crate::model::change_digest(&change);
        ChangeSummary::of(&change, 0)
    }

    fn db() -> DatabaseIdentity {
        crate::store::tests::sample("00000000-0000-4000-8000-000000000001", Status::Pending, "2026-12-12T00:00:00.000Z").database
    }

    #[test]
    fn the_stamps_ids_hold_only_the_characters_of_chopmarks_own_ids() {
        // Audit C, N5: the change id goes into an SVG id and url(#...).
        let plain = seal("seal-0f8fad5b");
        assert!(plain.contains("<linearGradient id=\"seal-0f8fad5b\"") && plain.contains("fill=\"url(#seal-0f8fad5b)\" filter=\"url(#seal-0f8fad5b-ink)\""));
        let hostile = seal("seal-\"/><script>alert(1)</script><x y=\")#a b");
        assert!(!hostile.contains("<script") && !hostile.contains("<x") && !hostile.contains("#a b"), "{hostile}");
        assert!(hostile.contains("<linearGradient id=\"seal-scriptalert1scriptxya") && hostile.contains("fill=\"url(#seal-scriptalert1scriptxyab)\""), "{hostile}");
        assert_eq!(hostile.matches('"').count(), plain.matches('"').count(), "no quote added");
    }

    #[test]
    fn every_page_has_the_one_script_by_its_path_and_nothing_inline() {
        assert!(crate::style::script_integrity().starts_with("sha256-"), "the browser runs the script only with these bytes (A1)");
        // Every kind of page the server builds, not Unlock alone (audit E, section 5).
        let db = db();
        let shell = Shell { product: "Postgres", root: "/s/seg/", csrf: "t", database: &db, waiting: 1, place: Place::Inbox, health: None, ends: Some(0), agent: AgentSide::default(), try_href: None };
        let pages = [
            ("Unlock", unlock_page("t", "/", "localhost:7420", None)),
            ("Unlock, wrong", unlock_page("t", "/", "localhost:7420", Some(&TryError::Wrong { left: 2 }))),
            ("Unlock, wait", unlock_page("t", "/", "localhost:7420", Some(&TryError::Wait { seconds: 30 }))),
            ("Unlock, locked", unlock_page_locked("t", "/", "localhost:7420")),
            ("not found", not_found_page()),
            ("an app page", app_page("Inbox", &shell, "", "<p>view</p>", "Unlocked. Inbox, 1 waiting.")),
            ("an app page with toasts", app_page_with("Inbox", &shell, "", "<p>view</p>", "", &toast("info", "Dismissed from the Inbox.", "It stays in History.", Some("/s/seg/history"), false))),
            ("a message", message_page(&shell, "Not recorded yet", "The change is applied, but Chopmark could not record that.")),
        ];
        for (what, html) in &pages {
            assert_eq!(html.matches("<script").count(), 1, "{what}");
            assert!(html.contains(&format!("<script src=\"{}\" integrity=\"{}\" defer></script>", crate::style::script_path(), crate::style::script_integrity())), "{what}");
            assert!(!html.contains("<script>") && !html.contains("style=\"") && !html.contains("javascript:"), "{what}: no inline script, style or javascript: address");
            assert!(!html.split(" on").skip(1).any(|r| { let n = r.chars().take_while(|c| c.is_ascii_lowercase()).count(); n > 0 && r[n..].starts_with("=\"") }), "{what}: no event handler");
            assert!(html.contains("<div id=\"sr\" class=\"vh\" aria-live=\"polite\" aria-atomic=\"true\"></div>"), "{what}: one polite region, empty when the page loads");
            assert_eq!(html.matches("aria-live").count(), 1, "{what}");
        }
    }

    #[test]
    fn the_unlock_page_shows_no_change_data_and_says_what_went_wrong() {
        let html = unlock_page("tok\"en", "/changes/x", "127.0.0.1:7420", None);
        assert!(html.contains("<form class=\"unlock-card\" method=\"post\" action=\"/unlock\">"));
        assert!(html.contains("value=\"tok&quot;en\"") && html.contains("<input type=\"hidden\" name=\"next\" value=\"/changes/x\">"));
        assert!(html.contains("<h1 id=\"uTitle\">Unlock to review changes</h1>"));
        assert!(html.contains("<input id=\"passphrase\" name=\"passphrase\" type=\"password\" autocomplete=\"current-password\" required autofocus>"));
        assert!(html.contains("Local app on 127.0.0.1:7420") && html.contains("Stays unlocked for 12 hours. Approving or rejecting asks for the passphrase again."));
        assert!(!html.contains("autocomplete=\"off\""), "paste and password managers work (SC 3.3.8)");
        for private in ["name=\"digest\"", "/s/", "waiting", "class=\"side\"", "Lock"] {
            assert!(!html.contains(private), "{private}");
        }
        assert_eq!((html.matches("<h1").count(), html.matches("<main").count()), (1, 1));
        let wrong = unlock_page("t", "/", "localhost:7420", Some(&TryError::Wrong { left: 1 }));
        assert!(wrong.contains("<p class=\"u-err\" id=\"unlock-err\" tabindex=\"-1\" data-say=\"Wrong passphrase. 1 try left.\">Wrong passphrase. 1 try left.</p>"));
        assert!(wrong.contains("aria-invalid=\"true\" aria-describedby=\"unlock-err\""));
        assert!(wrong.contains("<title>Wrong passphrase · Unlock · Chopmark</title>"));
        let wait = unlock_page("t", "/", "localhost:7420", Some(&TryError::Wait { seconds: 30 }));
        assert!(wait.contains("data-wait=\"30\"") && wait.contains(">Too many tries. Wait 30 s.</p>") && wait.contains(" disabled>Unlock"));
        assert_eq!(wait_words(600), "10 min");
    }

    #[test]
    fn an_address_that_is_not_there_has_the_unlock_frame_and_names_nothing_private() {
        let html = not_found_page();
        assert!(html.contains("<title>Not found · Chopmark</title>") && html.contains("<h1>Not found</h1>"));
        assert_eq!(html.matches("<a ").count(), 2, "the skip link and one way back");
        assert!(html.contains("<a class=\"btn xl\" href=\"/\">Back to Chopmark</a>"));
        for private in ["class=\"side\"", "/s/", "Lock<", "class=\"ws\""] {
            assert!(!html.contains(private), "{private}");
        }
    }

    #[test]
    fn the_inbox_lists_links_in_two_groups_with_one_heading() {
        let db = db();
        let shell = Shell { product: "Postgres", root: "./", csrf: "t", database: &db, waiting: 2, place: Place::Inbox, health: None, ends: None, agent: AgentSide::default(), try_href: None };
        let now = ms_from_iso("2026-12-16T12:00:00.000Z").unwrap();
        let waiting = vec![
            summary("00000000-0000-4000-8000-000000000002", None, Status::Pending, "2026-12-16T11:58:00.000Z"),
            summary("00000000-0000-4000-8000-000000000003", None, Status::Pending, "2026-12-16T10:00:00.000Z"),
        ];
        let html = inbox_pane(&shell, &InboxList { attention: &[], needing: 0, waiting: &waiting, extra: None, last_applied: None }, Some("00000000-0000-4000-8000-000000000002"), now);
        assert!(html.contains("<h1 id=\"listH\" tabindex=\"-1\">Inbox</h1><span class=\"sub\" id=\"waitSub\">2 waiting</span>"));
        assert!(!html.contains("Waiting for you</span>"), "one group, no group heading");
        assert!(html.contains("<a class=\"item\" id=\"opt-00000000-0000-4000-8000-000000000002\" href=\"./changes/00000000-0000-4000-8000-000000000002\" data-id=\"00000000-0000-4000-8000-000000000002\" aria-current=\"true\">"));
        assert_eq!(html.matches("aria-current=\"true\"").count(), 1);
        assert!(html.contains("<span class=\"i-time\" title=\"Proposed ") && html.contains(">2 min</span>"));
        assert!(html.contains("<span class=\"v\">Reason of 00000000-0000-4000-8000-000000000002 &lt;i&gt;.</span>"), "the reason, escaped");
        assert!(html.contains("<footer class=\"list-foot\" id=\"listFoot\" hidden>"), "the hints only with the script");
        // A waiting item has no status chip (the old page.rs test; audit E17): every item is
        // found, and none holds a chip.
        let items: Vec<&str> = html.split("<a class=\"item\"").skip(1).map(|i| &i[..i.find("</a>").unwrap()]).collect();
        assert_eq!(items.len(), 2);
        assert!(items.iter().all(|i| !i.contains("class=\"chip")), "{items:?}");
        let attention = vec![summary("00000000-0000-4000-8000-000000000006", None, Status::Stale, "2026-12-16T10:00:00.000Z")];
        let html = inbox_pane(&shell, &InboxList { attention: &attention, needing: 1, waiting: &waiting, extra: None, last_applied: None }, None, now);
        assert!(html.contains("<span class=\"sub look\">· 1 needs a look</span>"));
        assert!(html.contains("<div role=\"group\" aria-label=\"Needs a look, 1 change\"><div class=\"grp look\" aria-hidden=\"true\"><span>Needs a look</span><span class=\"n\">1</span></div>"));
        assert!(html.contains("<span class=\"chip warn\">") && html.contains("Not applied</span><span class=\"i-note\">rows changed first</span>"));
        assert!(html.contains("<div role=\"group\" aria-label=\"Waiting for you, 2 changes\"><div class=\"grp\" aria-hidden=\"true\"><span>Waiting for you</span>"));
        // Nothing waiting.
        let empty = inbox_pane(&shell, &InboxList { attention: &[], needing: 0, waiting: &[], extra: None, last_applied: None }, None, now);
        assert!(empty.contains("Nothing waiting.") && empty.contains("href=\"./history\">Open History"));
    }

    #[test]
    fn a_change_just_decided_keeps_its_place_until_the_person_moves_on() {
        let db = db();
        let shell = Shell { product: "Postgres", root: "../", csrf: "t", database: &db, waiting: 2, place: Place::Inbox, health: None, ends: None, agent: AgentSide::default(), try_href: None };
        let now = ms_from_iso("2026-12-16T12:00:00.000Z").unwrap();
        let waiting = vec![
            summary("00000000-0000-4000-8000-000000000002", None, Status::Pending, "2026-12-16T11:00:00.000Z"),
            summary("00000000-0000-4000-8000-000000000004", None, Status::Pending, "2026-12-16T09:00:00.000Z"),
        ];
        let done = summary("00000000-0000-4000-8000-000000000003", None, Status::Applied, "2026-12-16T10:00:00.000Z");
        let list = InboxList { attention: &[], needing: 0, waiting: &waiting, extra: Some(&done), last_applied: None };
        assert_eq!(list.ids(), ["00000000-0000-4000-8000-000000000002", "00000000-0000-4000-8000-000000000003", "00000000-0000-4000-8000-000000000004"]);
        let html = inbox_pane(&shell, &list, Some(&done.id), now);
        assert!(html.contains("2 waiting</span>"), "it is not counted as waiting");
        assert!(html.contains("<span class=\"chip ok\">"));
    }

    #[test]
    fn needs_a_look_shows_at_most_50_and_says_how_many_more() {
        let db = db();
        let shell = Shell { product: "Postgres", root: "./", csrf: "t", database: &db, waiting: 0, place: Place::Inbox, health: None, ends: None, agent: AgentSide::default(), try_href: None };
        let attention: Vec<ChangeSummary> = (0..60).map(|i| summary(&format!("00000000-0000-4000-8000-{i:012}"), None, Status::Stale, "2026-12-16T10:00:00.000Z")).collect();
        let html = inbox_pane(&shell, &InboxList { attention: &attention, needing: 60, waiting: &[], extra: None, last_applied: None }, None, ms_from_iso("2026-12-16T12:00:00.000Z").unwrap());
        assert_eq!(html.matches("<a class=\"item\"").count(), 50);
        assert!(html.contains("10 more need a look. <a class=\"link\" href=\"./history?status=attention\">See them in History</a>"));
    }

    #[test]
    fn history_lists_every_decision_once_by_day_with_its_filters() {
        let db = db();
        let shell = Shell { product: "Postgres", root: "./", csrf: "t", database: &db, waiting: 0, place: Place::History, health: None, ends: None, agent: AgentSide::default(), try_href: None };
        let a = "aaaaaaaa-0000-4000-8000-000000000001";
        let b = "bbbbbbbb-0000-4000-8000-000000000002";
        let c = "cccccccc-0000-4000-8000-000000000003";
        let items = vec![
            summary(c, Some(b), Status::Rejected, "2026-12-16T10:03:00.000Z"),
            summary(b, Some(a), Status::Applied, "2026-12-16T10:02:00.000Z"),
            summary(a, None, Status::Stale, "2026-12-15T10:01:00.000Z"),
        ];
        let list = HistoryList { listing: history_listing(None), page: 1, total: 3, items: &items, counts: [3, 1, 1, 1], retention_days: 30 };
        let html = history_pane(&shell, &list, Some(b), ms_from_iso("2026-12-16T12:00:00.000Z").unwrap());
        for id in [a, b, c] {
            assert_eq!(html.matches(&format!("href=\"./changes/{id}?in=history\"")).count(), 1, "{id} once");
        }
        assert!(html.contains("<h1 id=\"listH\" tabindex=\"-1\">History</h1><span class=\"sub\">3 decisions</span>"));
        assert!(html.contains("<a class=\"sg\" href=\"./history\" aria-current=\"page\">All<span class=\"n\">3</span></a>"));
        assert!(html.contains("<a class=\"sg\" href=\"./history?status=not-applied\">Not applied<span class=\"n\">1</span></a>"));
        assert!(html.contains("aria-label=\"Today, 2 changes\"") && html.contains("aria-label=\"Yesterday, 1 change\""));
        assert!(html.contains("<span class=\"i-note\">undoes <span class=\"mono\">bbbbbbbb</span></span>"));
        assert!(html.contains("<p class=\"keep\">Decided changes are kept for 30 days.</p>"));
        assert_eq!(history_listing(Some("not-applied")), Listing::Any(crate::store::UNWRITTEN));
        assert_eq!(history_listing(Some("rejected")), Listing::Status(Status::Rejected));
        assert_eq!(history_listing(Some("attention")), Listing::Attention);
        assert_eq!(history_listing(Some("nonsense")), Listing::Any(crate::store::DECIDED));
        let filtered = HistoryList { listing: Listing::Status(Status::Rejected), page: 2, total: 60, items: &items, counts: [3, 1, 1, 1], retention_days: 30 };
        assert_eq!(filtered.query(), "?in=history&amp;status=rejected&amp;hpage=2");
    }

    #[test]
    fn the_shell_names_the_database_and_locks_with_a_form() {
        let db = db();
        let shell = Shell { product: "Postgres", root: "../", csrf: "t\"k", database: &db, waiting: 9, place: Place::Inbox, health: None, ends: None, agent: AgentSide::default(), try_href: None };
        let html = app_page("Inbox", &shell, "", "<div></div>", "Unlocked. Inbox, 9 waiting.");
        assert!(html.contains("<a class=\"nav-item\" href=\"../\" aria-current=\"page\">"));
        assert!(html.contains("<span class=\"count\"><span aria-hidden=\"true\">9</span><span class=\"vh\">9 waiting</span></span>"));
        assert_eq!(html.matches("<form class=\"lock").count(), 1, "the sidebar's Lock; the phone's is in the Inbox header");
        assert!(html.contains("action=\"../lock\"><input type=\"hidden\" name=\"csrf\" value=\"t&quot;k\">"));
        assert!(html.contains("data-say=\"Unlocked. Inbox, 9 waiting.\""));
        assert!(html.contains("<div id=\"kbdPanel\" class=\"kbd-panel\" role=\"dialog\" aria-modal=\"true\" aria-labelledby=\"kbdTitle\" hidden>"));
        // Setup (design section 26.13): Database and Agent, the database's block a link to
        // the first, the agent's block a link to the second.
        assert!(html.contains("<div class=\"nav-l\" id=\"navSetup\">Setup</div><nav class=\"nav\" aria-labelledby=\"navSetup\"><a class=\"nav-item\" href=\"../database\">"));
        assert!(html.contains("<a class=\"nav-item\" href=\"../agent\">") && html.contains("<span>Agent</span></a>"));
        assert!(html.contains(&format!("<a class=\"ws\" href=\"../database\" data-name=\"{}\">", esc(&db.database))) && html.contains("<span class=\"vh\">. Open Database</span></a>"));
        assert!(html.contains("<a class=\"side-agent\" href=\"../agent\"><span class=\"slot\"><span class=\"dot sm off\" aria-hidden=\"true\"></span></span><span class=\"sa-t\"><span class=\"sa-n\">The agent</span><span class=\"sa-s\">Not connected</span></span><span class=\"vh\">. Open Agent</span></a>"));
        assert!(!html.contains(">Connected<"), "never Connected without a recent request");
        // The three states of the agent's block (design section 26.14): Connected with the filled
        // dot; Idle, heard before but not lately, with the time of its last call and the hollow
        // dot; Not connected (above).
        let block = |agent: AgentSide| side_agent(&Shell { agent, ..Shell { product: "Postgres", root: "../", csrf: "t", database: &db, waiting: 0, place: Place::Inbox, health: None, ends: None, agent: AgentSide::default(), try_href: None } });
        let connected = block(AgentSide { name: Some("claude-code".into()), connected: true, last_call_ms: None, first_run: false });
        assert!(connected.contains("<span class=\"dot sm ok\" aria-hidden=\"true\">") && connected.contains("<span class=\"sa-n\">claude-code</span><span class=\"sa-s\">Connected</span>"), "{connected}");
        let at = ms_from_iso("2026-12-16T12:00:00.000Z").unwrap();
        let t = crate::util::local_time(at);
        let idle = block(AgentSide { name: Some("claude-code".into()), connected: false, last_call_ms: Some(at), first_run: false });
        assert!(idle.contains("<span class=\"dot sm off\" aria-hidden=\"true\">"), "{idle}");
        assert!(idle.contains(&format!("<span class=\"sa-s\">Idle · last call {:02}:{:02}</span>", t.hour, t.minute)), "{idle}");
        assert!(!idle.contains("Connected") && !idle.contains("Not connected"), "{idle}");
    }

    #[test]
    fn the_change_beside_a_list_is_marked_in_it_in_every_mode() {
        // The selected change is marked by the server in every mode of the bar, after an error,
        // after a decision and in History, since the mark is taken from the change shown.
        use crate::detail::{Asked, BarError, DetailContext, Mode};
        let db = db();
        let shell = Shell { product: "Postgres", root: "../", csrf: "t", database: &db, waiting: 3, place: Place::Inbox, health: None, ends: None, agent: AgentSide::default(), try_href: None };
        let now = ms_from_iso("2026-12-16T12:00:00.000Z").unwrap();
        let ids = ["00000000-0000-4000-8000-000000000002", "00000000-0000-4000-8000-000000000003", "00000000-0000-4000-8000-000000000004"];
        let waiting: Vec<ChangeSummary> = ids.iter().map(|id| summary(id, None, Status::Pending, "2026-12-16T10:00:00.000Z")).collect();
        let cx = |asked: Asked, error: Option<BarError>, history: bool, fresh: bool| DetailContext {
            root: "../",
            csrf: "t",
            now_ms: now,
            retention_days: 30,
            recovery_interval_ms: 2000,
            asked,
            error,
            message: String::new(),
            in_history: history,
            list_query: if history { "?in=history".into() } else { String::new() },
            position: Some((2, 3)),
            prev: None,
            next: None,
            fresh,
            next_waiting: None,
            reachable: true,
            refused: None,
            lock_timeout_ms: 3000,
            dismissed: None,
            rows_estimate: None,
            agent_name: None,
        };
        let marked = |html: &str| -> Vec<String> {
            html.split("<a class=\"item\"").skip(1).filter(|i| i[..i.find('>').unwrap()].contains("aria-current=\"true\"")).map(|i| i[i.find("data-id=\"").unwrap() + 9..][..36].to_string()).collect()
        };
        let modes: Vec<(&str, Asked, Option<BarError>)> = vec![
            ("idle", Asked::default(), None),
            ("approve", Asked { mode: Some(Mode::Approve), page: 1, only_changed: false, ..Asked::default() }, None),
            ("reject", Asked { mode: Some(Mode::Reject), page: 1, only_changed: false, ..Asked::default() }, None),
            ("wrong passphrase", Asked { mode: Some(Mode::Approve), page: 1, only_changed: false, ..Asked::default() }, Some(BarError::Try(TryError::Wrong { left: 3 }))),
            ("too many", Asked { mode: Some(Mode::Reject), page: 1, only_changed: false, ..Asked::default() }, Some(BarError::Try(TryError::Wait { seconds: 30 }))),
            ("message too long", Asked { mode: Some(Mode::Reject), page: 1, only_changed: false, ..Asked::default() }, Some(BarError::Message("Too long.".into()))),
            ("conflict", Asked { mode: Some(Mode::Approve), page: 1, only_changed: false, ..Asked::default() }, Some(BarError::Top("This change is applied.".into()))),
            ("changed columns only", Asked { mode: None, page: 1, only_changed: true, ..Asked::default() }, None),
        ];
        for (what, asked, error) in modes {
            let change = crate::store::tests::sample(ids[1], Status::Pending, "2026-12-16T10:00:00.000Z");
            let view = crate::view::change_view(&change, "u".into());
            let list = InboxList { attention: &[], needing: 0, waiting: &waiting, extra: None, last_applied: None };
            let (html, _) = split_view(&shell, Beside::Inbox(&list), &view, &cx(asked, error, false, false), now, true);
            assert_eq!(marked(&html), [ids[1]], "{what}");
            assert!(html.contains(&format!("<section class=\"detail-pane\" id=\"detail\" aria-labelledby=\"dTitle\" data-id=\"{}\" data-here=\"../changes/{}", ids[1], ids[1])), "{what}");
            // The bar carries the same change's id as the pane (design section 26.14): the
            // script's guard compares the two.
            assert!(html.contains(&format!("<div id=\"decide\" class=\"decide-wrap\" role=\"region\" aria-label=\"Decision\" data-id=\"{}\">", ids[1])), "{what}");
            for form in html.split("<form class=\"decide").skip(1) {
                assert!(form[..form.find('>').unwrap()].contains(&format!(" data-id=\"{}\"", ids[1])), "{what}: the form names the change shown");
            }
        }
        // Right after a decision the change keeps its place and its mark; in History too.
        for status in [Status::Applied, Status::Rejected, Status::Stale, Status::NotApplied, Status::Unknown] {
            let change = crate::store::tests::sample(ids[1], status, "2026-12-16T10:00:00.000Z");
            let view = crate::view::change_view(&change, "u".into());
            let done = ChangeSummary::of(&change, 0);
            let still: Vec<ChangeSummary> = waiting.iter().filter(|c| c.id != ids[1]).cloned().collect();
            let list = InboxList { attention: &[], needing: 0, waiting: &still, extra: Some(&done), last_applied: None };
            let (html, _) = split_view(&shell, Beside::Inbox(&list), &view, &cx(Asked::default(), None, false, true), now, true);
            assert_eq!(marked(&html), [ids[1]], "{status:?} after a decision");
            let items = [done.clone()];
            let history = HistoryList { listing: history_listing(None), page: 1, total: 1, items: &items, counts: [1, 0, 0, 0], retention_days: 30 };
            let (html, _) = split_view(&shell, Beside::History(&history), &view, &cx(Asked::default(), None, true, false), now, true);
            assert_eq!(marked(&html), [ids[1]], "{status:?} in History");
        }
    }


    #[test]
    fn toasts_sit_right_after_the_list_and_a_page_without_one_keeps_them_in_its_main_area() {
        // Design section 26.14 (craft M5, accessibility F6): in the list pane, one Tab after the
        // selected item; never at the page's edge over the sidebar.
        let db = db();
        let shell = Shell { product: "Postgres", root: "/s/x/", csrf: "t", database: &db, waiting: 1, place: Place::Inbox, health: None, ends: None, agent: AgentSide::default(), try_href: None };
        let now = ms_from_iso("2026-12-16T12:00:00.000Z").unwrap();
        let waiting = vec![summary("00000000-0000-4000-8000-000000000002", None, Status::Pending, "2026-12-16T11:58:00.000Z")];
        let pane = inbox_pane(&shell, &InboxList { attention: &[], needing: 0, waiting: &waiting, extra: None, last_applied: None }, None, now);
        let t = toast("info", "Dismissed from the Inbox.", "It stays in History.", Some("/s/x/changes/y?in=history"), false);
        assert!(t.starts_with("<div class=\"toast info\" role=\"group\" aria-label=\"Notification\">"), "{t}");
        assert!(t.contains("aria-label=\"Dismiss notification\""));
        let html = app_page_with("Inbox", &shell, "", &format!("<div class=\"split\">{pane}</div>"), "", &t);
        let list_end = html.find("</div><div id=\"toasts\" class=\"toasts\"><div class=\"toast info\"").expect("the toasts right after the list");
        assert!(html[list_end..].find("<footer class=\"list-foot\"").is_some(), "before the hints bar");
        assert_eq!(html.matches("id=\"toasts\"").count(), 1);
        assert!(html[..list_end].contains("id=\"list\""));
        // A page with no list pane: at the end of its main area, its own kind.
        let page = app_page_with("Database", &Shell { place: Place::Database, ..shell }, "", "<div class=\"page\"></div>", "", &t);
        assert!(page.contains("<div class=\"page\"></div></div><div id=\"toasts\" class=\"toasts page-toasts\"><div class=\"toast info\""));
        assert!(page.find("id=\"toasts\"").unwrap() < page.find("</main>").unwrap(), "inside main, after the content");
    }

    #[test]
    fn the_shortcuts_panel_lists_every_key_and_holds_both_switches() {
        // Accessibility review, at risk 5; the ruling: the panel holds "Move on automatically".
        let html = shortcuts_panel();
        for row in ["<dt><kbd>Home</kbd><kbd>End</kbd></dt><dd>First and last change in the list</dd>", "<dt><kbd>↵</kbd></dt><dd>Open the change and move to its title</dd>", "<dt><kbd class=\"mod\">Ctrl ↵</kbd></dt><dd>Send a rejection</dd>", "<dt><kbd>J</kbd></dt><dd>Next change</dd>", "<dt><kbd>Esc</kbd></dt><dd>Cancel, or stay on a receipt</dd>"] {
            assert!(html.contains(row), "{row}");
        }
        assert!(html.contains("data-act=\"keys\"") && html.contains("data-act=\"automove\""));
    }

    #[test]
    fn an_empty_inbox_has_its_stamp_its_header_line_and_no_keys_to_press() {
        // Craft S10.
        let db = db();
        let shell = Shell { product: "Postgres", root: "/s/x/", csrf: "t", database: &db, waiting: 0, place: Place::Inbox, health: None, ends: None, agent: AgentSide::default(), try_href: None };
        let now = ms_from_iso("2026-12-16T12:00:00.000Z").unwrap();
        let mut done = summary("00000000-0000-4000-8000-000000000009", None, Status::Applied, "2026-12-16T11:00:00.000Z");
        done.transaction_id = Some("48213902".into());
        let list = InboxList { attention: &[], needing: 0, waiting: &[], extra: None, last_applied: Some(&done) };
        let pane = inbox_pane(&shell, &list, None, now);
        assert!(pane.contains("Your agent’s next change shows up here.") && !pane.contains("agent's"));
        assert!(pane.contains("<footer class=\"list-foot\" id=\"listFoot\" hidden><span aria-hidden=\"true\" class=\"fk\"></span>"), "no keys to press with nothing waiting");
        let detail = empty_detail("/s/x/", true, list.last_applied);
        assert!(detail.contains("<section class=\"detail-pane\" id=\"detail\" aria-label=\"Change\"><header class=\"pane-head dh\"><div class=\"dh-in\"></div></header>"));
        assert!(detail.contains("<span class=\"seal-sm\" aria-hidden=\"true\"><svg") && detail.contains("<h2 id=\"emptyH\" tabindex=\"-1\">Nothing waiting.</h2>"));
        assert!(detail.contains("<p class=\"last\">Last applied ") && detail.contains(" · tx <span class=\"mono\">48213902</span></p>"));
        // Never applied: no stamp.
        assert!(!empty_detail("/s/x/", true, None).contains("seal-sm"));
        // An empty History says it once, in the list, with its note; the pane stays empty (S17).
        let history = HistoryList { listing: history_listing(None), page: 1, total: 0, items: &[], counts: [0; 4], retention_days: 30 };
        let hshell = Shell { product: "Postgres", root: "/s/x/", csrf: "t", database: &db, waiting: 0, place: Place::History, health: None, ends: None, agent: AgentSide::default(), try_href: None };
        let pane = history_pane(&hshell, &history, None, now);
        assert!(pane.contains("<div class=\"list-empty hist-empty\"><p>No decisions yet.</p><p class=\"keep\">Decided changes are kept for 30 days.</p></div>"));
        assert_eq!(pane.matches("Decided changes are kept").count(), 1);
        assert!(!empty_detail("/s/x/", false, None).contains("<p>"), "the detail pane says nothing");
        // History names an applied change's transaction (craft S16), and has the phone's Lock.
        let items = [done.clone()];
        let history = HistoryList { listing: history_listing(None), page: 1, total: 1, items: &items, counts: [1, 1, 0, 0], retention_days: 30 };
        let pane = history_pane(&hshell, &history, None, now);
        assert!(pane.contains("Applied</span><span class=\"i-note\">tx <span class=\"mono\">48213902</span></span>"));
        assert!(pane.contains("<form class=\"lock ph-lock\""), "Lock on a phone (walk-through F15)");
    }

    #[test]
    fn unlock_says_locked_after_lock_and_what_happens_after_the_last_try() {
        // Walk-through F17; SPEC-NOTES section 6 ("Locked.").
        let locked = unlock_page_locked("t", "/", "localhost:7420");
        assert!(locked.contains("<p class=\"u-locked\" data-say=\"Locked.\">Locked. Nothing waiting is lost.</p>"));
        assert!(!unlock_page("t", "/", "localhost:7420", None).contains("Locked."));
        let wrong = unlock_page("t", "/", "localhost:7420", Some(&TryError::Wrong { left: 2 }));
        assert!(wrong.contains("<p class=\"u-help\">After the last try, Unlock waits up to 10 minutes. Forgot the passphrase? Stop serve and run <span class=\"mono\">chopmark init --replace</span>: it sets a new passphrase and a new agent token.</p>"));
        assert!(wrong.contains("data-say=\"Wrong passphrase. 2 tries left.\""), "the live region says the error alone");
        // A list item's table carries its whole name, one step away (accessibility F8).
        let db = db();
        let shell = Shell { product: "Postgres", root: "/s/x/", csrf: "t", database: &db, waiting: 1, place: Place::Inbox, health: None, ends: None, agent: AgentSide::default(), try_href: None };
        let waiting = vec![summary("00000000-0000-4000-8000-000000000002", None, Status::Pending, "2026-12-16T11:58:00.000Z")];
        let pane = inbox_pane(&shell, &InboxList { attention: &[], needing: 0, waiting: &waiting, extra: None, last_applied: None }, None, ms_from_iso("2026-12-16T12:00:00.000Z").unwrap());
        assert!(pane.contains("<span class=\"i-tbl\" title=\""));
    }

    /// A refusal of serve's sessions for the server's version, as the Postgres engine gives it.
    fn refused_for(login: &str, major: u32) -> crate::engine::SessionsRefused {
        crate::engine::SessionsRefused { note: crate::pg::version_changed_note(Some(login), major), server: crate::pg::version_changed_server(Some(login), major) }
    }

    #[test]
    fn health_remembers_since_when_and_the_app_bar_says_it() {
        let no_answer = || Err(crate::engine::PingFailed::NoAnswer("refused".into()));
        let down = Health::after(None, no_answer(), None, 1_000);
        assert_eq!((down.reachable, down.since, down.refused.is_none()), (false, Some(1_000), true));
        let still = Health::after(Some(&down), no_answer(), None, 9_000);
        assert_eq!(still.since, Some(1_000), "since the first failure");
        let up = Health::after(Some(&still), Ok(7), None, 12_000);
        assert_eq!((up.reachable, up.round_trip_ms, up.since), (true, Some(7), None));
        let db = db();
        let shell = Shell { product: "Postgres", root: "./", csrf: "t", database: &db, waiting: 0, place: Place::Inbox, health: Some(still), ends: Some(1_000_000), agent: AgentSide::default(), try_href: None };
        let html = app_page("Inbox", &shell, "", "<div></div>", "");
        // Ruling V1 of the page states: the bar is not a live region of its own.
        assert!(html.contains("<div class=\"sysbar\" id=\"sysbar\" data-state=\"down\">") && html.contains("is not reachable at <span class=\"mono\">"), "{html}");
        assert!(html.contains("<span class=\"ws-s warn\">Not reachable</span>"));
        assert!(html.contains("data-ends=\"1000000\"") && html.contains("data-ends-notice=\"true\"") && html.contains("Unlock again with the passphrase then."));
        assert!(!html.contains("Keep unlocked"), "a session is never made longer without the passphrase");
        let ok = Shell { product: "Postgres", root: "./", csrf: "t", database: &db, waiting: 0, place: Place::Inbox, health: Some(up), ends: None, agent: AgentSide::default(), try_href: None };
        let html = app_page("Inbox", &ok, "", "<div></div>", "");
        assert!(html.contains("<div class=\"sysbar\" id=\"sysbar\" role=\"status\" hidden></div>") && html.contains("<span class=\"dot sm ok\""));
    }

    #[test]
    fn f1_u1_sessions_refused_for_the_servers_version_are_said_in_one_short_line() {
        // Ruling F1 of round P3: not "not reachable"; the sidebar's label is "Restart serve". Ruling
        // U1 of the page states: the bar is one short line, the database's name in bold, that serve
        // must be started again and that the version changed, and a button to the Database page.
        // Ruling R2 of the owner's decisions (21 December 2026): Reject works meanwhile, approving
        // waits; the bar says so in one short sentence (it said that approving and rejecting wait).
        let refused = Health::after(None, Err(crate::engine::PingFailed::Refused(refused_for("14.12", 15))), None, 1_000);
        assert_eq!((refused.reachable, refused.refused.as_ref().map(|r| r.server.as_str())), (false, Some("Postgres 14.12 at login now; Postgres 15 when serve started")));
        let db = db();
        let shell = Shell { product: "Postgres", root: "/s/x/", csrf: "t", database: &db, waiting: 0, place: Place::Inbox, health: Some(refused.clone()), ends: None, agent: AgentSide::default(), try_href: None };
        let html = app_page("Inbox", &shell, "", "<div></div>", "");
        assert!(!html.to_lowercase().contains("not reachable"), "{html}");
        assert!(html.contains("<span class=\"ws-s warn\">Restart serve</span>"), "{html}");
        let bar = sysbar(&shell);
        assert_eq!(
            bar,
            format!("<div class=\"sysbar\" id=\"sysbar\" data-state=\"refused\">{}<span><b class=\"mono\"><span class=\"v\">app</span></b>: serve must be started again because the server's version changed. You can read and reject; approving waits until then.</span><a class=\"btn sm\" href=\"/s/x/database\">Open Database</a></div>", icon::WARN)
        );
        assert!(!bar.contains("rejecting wait") && !bar.contains("Deciding waits"), "R2: a rejection does not wait");
        let words = format!("app: {REFUSED_BAR} Open Database");
        assert!(words.chars().count() <= 160, "{} characters", words.chars().count());
        // Neither the long explanation nor the versions: they stand on the Database page.
        for never in ["pooler", "14.12", "at login", "role=\"status\""] {
            assert!(!bar.contains(never), "{never}: {bar}");
        }
        // On the Database page the button would lead to the page itself.
        let here = Shell { place: Place::Database, ..shell };
        assert!(!sysbar(&here).contains("Open Database"));
        // The database answering again ends it.
        let up = Health::after(Some(&refused), Ok(3), None, 2_000);
        assert_eq!((up.reachable, up.refused), (true, None));
    }

    #[test]
    fn u1_v1_the_scripts_notice_is_its_own_short_sentence_said_once_when_the_state_begins() {
        // Rulings U1, U3 and V1 of the page states: the script says a state in which deciding is off
        // once, when it begins, also on a move between "not reachable" and "refused", in its own
        // short words (never the server's text from /health); a greyed button, or A or R, says the
        // decision bar's own sentence; the parts that show the state are taken again on any move.
        // Whether a browser says it is for a browser to see; this pins the words and the states.
        // Ruling R2 of the owner's decisions (21 December 2026): Reject works while deciding is off
        // and approving waits, so the script says that (it said that deciding waits), and only the
        // greyed Approve, or A, says the decision bar's sentence: R opens the rejection as usual.
        let code: String = crate::style::SCRIPT.lines().filter(|l| !l.trim_start().starts_with("//")).collect::<Vec<_>>().join("\n");
        assert_eq!(code.matches(" is not reachable. You can read and reject; approving waits until it is back.');").count(), 1);
        assert_eq!(code.matches("\": the server's version changed. You can read and reject; approving waits until serve is started again.\");").count(), 1);
        assert!(!code.contains("Deciding waits"), "R2: a rejection does not wait");
        assert!(code.contains("} else if ((key === 'a' || key === 'A') && doc.querySelector('.decide [aria-disabled=true]')) {"), "A says why approving waits");
        assert!(!code.contains("key === 'r' || key === 'R') && doc.querySelector('.decide [aria-disabled=true]')"), "R2: R is not held back while deciding is off");
        assert_eq!(code.matches("refusedSay(").count(), 2, "defined once, said once");
        assert_eq!(code.matches("unreachableSay(").count(), 2, "defined once, said once");
        assert!(!code.contains("h.refused +") && !code.contains("+ h.refused") && !code.contains("say(h.refused") && !code.contains("refusedSay(note"), "the server's text is never said");
        // Ruling X2: the reader that cannot log in is a state of its own, which leaves deciding on;
        // said once when it begins and once when it ends, in the script's own words.
        assert!(code.contains("var state = h.reachable === true ? (h.readerCanLogIn === false ? 'reader' : 'ok') : refused ? 'refused' : 'down';"));
        assert!(code.contains("if (state !== healthy) {\n          if (state === 'ok') say(healthy === 'refused' ? 'Serve accepts sessions again.' : healthy === 'reader' ? \"Chopmark's reading role can log in again.\" : 'The database is reachable again.');\n          else if (state === 'reader') readerSay();\n          else if (refused) refusedSay();\n          else unreachableSay();\n        }\n        healthy = state;\n        if (shownState() !== state) return healthParts();"));
        assert_eq!(code.matches("readerSay(").count(), 2, "defined once, said once");
        assert_eq!(code.matches("\": Chopmark's reading role cannot log in. You can still decide.\");").count(), 1);
        assert!(code.contains("return drawn === 'refused' || drawn === 'reader' ? drawn : 'down';"), "the bar's state is read back, the reader's too");
        assert!(code.contains("if (act === 'off' || act === 'refused') {") && code.contains("offSay(doc.querySelector('.decide [aria-disabled=true]'));"));
        assert!(code.contains("var line = doc.getElementById('firstDb');"), "the first run's line is taken again with the bar");
        // The bar a database that does not answer shows: "not reachable", as the script says.
        let down = Health::after(None, Err(crate::engine::PingFailed::NoAnswer("no answer".into())), None, 1_000);
        let db = db();
        let shell = Shell { product: "Postgres", root: "./", csrf: "t", database: &db, waiting: 0, place: Place::Inbox, health: Some(down), ends: None, agent: AgentSide::default(), try_href: None };
        assert!(sysbar(&shell).contains("</span></b> is not reachable at <span class=\"mono\">h:1</span>"), "{}", sysbar(&shell));
        // Ruling R2: its one short sentence says Reject works and approving waits.
        assert_eq!(DOWN_BAR, "You can read and reject; approving waits until it is back.");
        assert!(sysbar(&shell).contains(&format!(". {DOWN_BAR}<span class=\"sb-dim js-only\"> Chopmark checks again every 5 s.</span></span>")), "{}", sysbar(&shell));
    }

    #[test]
    fn x2_a_reader_that_cannot_log_in_has_one_short_line_and_an_amber_label_and_deciding_stays_on() {
        // Ruling X2 of the page states: the writer answers, the server refused the reader's login.
        // The bar is one line (at most 160 characters with the button) that says the reading role
        // cannot log in, what the agent cannot do, and that the person can still decide; never that
        // the database is not reachable, and never that deciding waits. The sidebar's label is amber.
        let health = Health::after(None, Ok(3), Some(false), 1_000);
        assert!(health.reachable && health.reader_locked_out());
        assert_eq!(crate::web::deciding_off(&health), None, "the reader alone never turns deciding off");
        let db = db();
        let shell = Shell { product: "Postgres", root: "/s/x/", csrf: "t", database: &db, waiting: 0, place: Place::Inbox, health: Some(health.clone()), ends: None, agent: AgentSide::default(), try_href: None };
        assert_eq!(
            sysbar(&shell),
            format!(
                "<div class=\"sysbar\" id=\"sysbar\" data-state=\"reader\">{}<span><b class=\"mono\"><span class=\"v\">app</span></b>: Chopmark's reading role cannot log in. Until it can, the agent cannot read the tables. You can still decide changes.</span><a class=\"btn sm\" href=\"/s/x/database\">Open Database</a></div>",
                icon::WARN
            )
        );
        let words = format!("app: {READER_BAR} Open Database");
        assert!(words.chars().count() <= 160, "{} characters", words.chars().count());
        for never in ["not reachable", "wait", "propose"] {
            assert!(!READER_BAR.contains(never), "{never}");
        }
        // Ruling R5 of the owner's decisions (21 December 2026): the label names the reading role,
        // so it cannot be read as being about the person (it was "Reader cannot log in").
        let side = sidebar(&shell);
        assert_eq!(READER_LABEL, "Reading role cannot log in");
        assert!(side.contains("<span class=\"ws-s warn\">Reading role cannot log in</span>") && side.contains("<span class=\"dot sm warn\" aria-hidden=\"true\"></span>") && !side.contains(", reachable"), "{side}");
        assert!(!side.contains("Reader cannot log in"), "{side}");
        assert!(!sysbar(&Shell { place: Place::Database, ..shell }).contains("Open Database"));
        // A reader that logs in, or whose state is not known, leaves the bar hidden.
        for reader in [Some(true), None] {
            let shell = Shell { product: "Postgres", root: "/s/x/", csrf: "t", database: &db, waiting: 0, place: Place::Inbox, health: Some(Health::after(None, Ok(3), reader, 1_000)), ends: None, agent: AgentSide::default(), try_href: None };
            assert_eq!(sysbar(&shell), "<div class=\"sysbar\" id=\"sysbar\" role=\"status\" hidden></div>");
        }
        // The writer gets no answer: that state alone is said, whatever the reader's half found.
        let both = Health::after(None, Err(crate::engine::PingFailed::NoAnswer("no answer".into())), Some(false), 1_000);
        let shell = Shell { product: "Postgres", root: "/s/x/", csrf: "t", database: &db, waiting: 0, place: Place::Inbox, health: Some(both), ends: None, agent: AgentSide::default(), try_href: None };
        assert!(sysbar(&shell).contains("data-state=\"down\"") && !sysbar(&shell).contains("reading role") && sidebar(&shell).contains("Not reachable"));
    }

    #[test]
    fn x4_try_now_on_a_page_answered_at_a_forms_address_leads_to_the_changes_own_page() {
        // Ruling X4 of the page states (audit U2A-5): "Try now" is a link a GET opens.
        let down = Health::after(None, Err(crate::engine::PingFailed::NoAnswer("no answer".into())), None, 1_000);
        let db = db();
        let mut shell = Shell { product: "Postgres", root: "/s/x/", csrf: "t", database: &db, waiting: 0, place: Place::Inbox, health: Some(down), ends: None, agent: AgentSide::default(), try_href: None };
        assert!(sysbar(&shell).contains("<a class=\"btn sm\" href=\"\" data-act=\"try-now\">Try now</a>"), "a page at its own address reloads itself");
        shell.try_href = Some("/s/x/changes/00000000-0000-4000-8000-000000000001?decide=approve".into());
        assert!(sysbar(&shell).contains("<a class=\"btn sm\" href=\"/s/x/changes/00000000-0000-4000-8000-000000000001?decide=approve\" data-act=\"try-now\">Try now</a>"), "{}", sysbar(&shell));
    }

    #[test]
    fn u4_a_socket_is_named_by_its_engine_and_the_word_socket_and_no_port_leaves_no_colon() {
        let mut db = db();
        db.host = "/var/run/a/rather/long/socket/directory/for/the/database".into();
        db.port = String::new();
        let shell = Shell { product: "MySQL", root: "./", csrf: "t", database: &db, waiting: 0, place: Place::Inbox, health: None, ends: None, agent: AgentSide::default(), try_href: None };
        let side = sidebar(&shell);
        assert!(side.contains("<span class=\"ws-s\">MySQL socket</span>") && !side.contains("/var/run"), "{side}");
        assert_eq!(address(&db), "/var/run/a/rather/long/socket/directory/for/the/database");
        db.port = "5432".into();
        assert_eq!(address(&db), "/var/run/a/rather/long/socket/directory/for/the/database:5432");
    }

    #[test]
    fn r26_the_bar_names_a_socket_as_the_sidebar_does_and_never_carries_its_path() {
        // Ruling R26 of the owner's decisions (B19's own test).
        let mut db = db();
        db.host = "/private/var/folders/xy/a-rather-long-test-directory-name/mysql/proxy-socket-directory/mysqld.sock".into();
        db.port = String::new();
        let down = Health::after(None, Err(crate::engine::PingFailed::NoAnswer("no answer".into())), None, 1_000);
        let shell = Shell { product: "MySQL", root: "./", csrf: "t", database: &db, waiting: 0, place: Place::Inbox, health: Some(down.clone()), ends: None, agent: AgentSide::default(), try_href: Some("./".into()) };
        let bar = sysbar(&shell);
        assert!(bar.contains("</span></b> is not reachable through its MySQL socket since ") && !bar.contains("/private") && !bar.contains("mysqld.sock"), "{bar}");
        let mut text = String::new();
        let mut tag = false;
        for c in bar.chars() {
            match c {
                '<' => tag = true,
                '>' => tag = false,
                _ if !tag => text.push(c),
                _ => {}
            }
        }
        assert!(text.chars().count() <= 160, "{} characters: {text}", text.chars().count());
        // A host and port as before.
        db.host = "h".into();
        db.port = "1".into();
        let shell = Shell { product: "MySQL", root: "./", csrf: "t", database: &db, waiting: 0, place: Place::Inbox, health: Some(down), ends: None, agent: AgentSide::default(), try_href: None };
        assert!(sysbar(&shell).contains("</span></b> is not reachable at <span class=\"mono\">h:1</span>"), "{}", sysbar(&shell));
    }

    #[test]
    fn u5_cannot_decide_has_one_name_and_checking_is_neutral() {
        assert_eq!(chip_of(Status::Unknown, true), (" warn", icon::WARN_SM, "Cannot decide"));
        assert_eq!(chip_of(Status::Unknown, false), ("", icon::CLOCK_SM, "Checking"));
        assert_eq!(chip_of(Status::Approved, false), ("", icon::CLOCK_SM, "Checking"));
        assert_eq!(chip_of(Status::Stale, true), (" warn", icon::WARN_SM, "Not applied"), "only an unknown change");
        assert!(crate::engine::words::CANNOT_DECIDE.to_lowercase().contains(&CANNOT_DECIDE_CHIP.to_lowercase()), "the chip's words are the banner's lead");
    }

    #[test]
    fn a_long_inbox_is_grouped_by_time() {
        let db = db();
        let shell = Shell { product: "Postgres", root: "./", csrf: "t", database: &db, waiting: 25, place: Place::Inbox, health: None, ends: None, agent: AgentSide::default(), try_href: None };
        let now = ms_from_iso("2026-12-16T12:00:00.000Z").unwrap();
        let at = |m: i64| crate::util::iso_from_ms(now - m * 60_000);
        let waiting: Vec<ChangeSummary> = (0..25).map(|i| summary(&format!("00000000-0000-4000-8000-{i:012}"), None, Status::Pending, &at(if i < 3 { 10 } else if i < 20 { 120 } else { 60 * 30 }))).collect();
        let html = inbox_pane(&shell, &InboxList { attention: &[], needing: 0, waiting: &waiting, extra: None, last_applied: None }, None, now);
        assert!(html.contains("aria-label=\"Last hour, 3 changes\""), "{html}");
        assert_eq!(html.matches("<a class=\"item\"").count(), 25);
        let short = &waiting[..20];
        let html = inbox_pane(&shell, &InboxList { attention: &[], needing: 0, waiting: short, extra: None, last_applied: None }, None, now);
        assert!(!html.contains("Last hour") && html.contains("aria-label=\"Waiting for you, 20 changes\""));
    }


    #[test]
    fn r1_13_a_change_of_another_engine_is_listed_as_it_is() {
        // Audit R1-13: the Inbox's note does not say the rows changed.
        let mut change = crate::store::tests::sample("00000000-0000-4000-8000-0000000000f1", Status::Stale, "2026-12-18T00:00:00.000Z");
        change.status_reason = Some("This change was reviewed on a MySQL database; this install is set up for PostgreSQL. Nothing was written.".into());
        let note = look_note(&ChangeSummary::of(&change, 0));
        assert_ne!(note, "rows changed first");
        assert!(note.contains("another"), "{note}");
        change.status_reason = Some("The table changed since the review: x. Nothing was written.".into());
        assert_eq!(look_note(&ChangeSummary::of(&change, 0)), "rows changed first");
    }
}
