// The agent as the review app sees it (design section 26.13): the name its MCP client gave
// itself, whether it has been heard from lately, and its last calls. All of it is kept in
// memory only, for as long as serve runs, and none of it is used for any decision: it is
// shown. The name here is that of the client heard last. A change is recorded under the name its
// own client gave, which mcp.rs reads from the request (design section 38).
//
// The name is text the agent chose. It is kept to its first NAME_KEPT characters, and the
// pages show at most NAME_SHOWN of them, escaped, with every character that does not show
// (a control character or a line break included) as its token, never raw.
//
// The ring of calls holds, for each call, the tool, the time, whether it was answered or
// refused, and what it touched: a table's name as describe shows it, a change id Chopmark
// made, a status, and counts. Never a value from a table, never a reason, never SQL, and
// never the text of a refused call: for a refusal Chopmark knows, its own short words from a
// fixed list (ruling U8 of the page states, `refusal_gist`). It holds at most RING calls.

use crate::model::{Action, Status};
use std::collections::VecDeque;
use std::sync::Mutex;
use std::time::Duration;
use tokio::time::Instant;

/// The agent counts as connected while its last request is at most this old. MCP over HTTP
/// keeps no connection open, so being heard from is all Chopmark can know.
pub const CONNECTED_WINDOW: Duration = Duration::from_secs(120);
/// The most calls the ring holds; an older one goes when a new one comes.
pub const RING: usize = 50;
/// The most characters of the name that are kept, in memory and on a record.
pub const NAME_KEPT: usize = 100;
/// The most characters of the name a page shows.
pub const NAME_SHOWN: usize = 40;

/// The five tools, in the order the agent is given them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tool {
    Describe,
    Read,
    Propose,
    Status,
    ProposeUndo,
}

impl Tool {
    pub const ALL: [Tool; 5] = [Tool::Describe, Tool::Read, Tool::Propose, Tool::Status, Tool::ProposeUndo];

    /// The tool a call names, or None for a name Chopmark does not have.
    pub fn named(name: &str) -> Option<Tool> {
        Tool::ALL.into_iter().find(|t| t.as_str() == name)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Tool::Describe => "describe",
            Tool::Read => "read",
            Tool::Propose => "propose",
            Tool::Status => "status",
            Tool::ProposeUndo => "propose_undo",
        }
    }

    fn index(self) -> usize {
        Tool::ALL.iter().position(|t| *t == self).unwrap_or(0)
    }
}

/// What an answered call touched. Only Chopmark's own facts: no value, no reason, no SQL.
#[derive(Clone, Debug, PartialEq)]
pub enum Target {
    /// Nothing to say (and every refused call).
    Nothing,
    /// describe: how many tables it described.
    Tables(usize),
    /// read: how many rows it returned.
    Rows(usize),
    /// propose and propose_undo: the table as describe shows it, the action, how many rows,
    /// and the id of the change Chopmark made.
    Change { table: String, action: Action, rows: usize, change: String },
    /// status: the change asked about, and its status.
    Status { change: String, status: Status },
    /// A call that stopped on an internal error in Chopmark (a panic, caught): not a refusal, and
    /// shown as its own outcome (ruling B5). Recorded with `ok: false`.
    InternalError,
    /// A refused call, with Chopmark's own short words for why when the refusal is one it knows
    /// (ruling U8 of the page states), from a fixed list: never the refusal's text. Recorded with
    /// `ok: false`.
    Refused(Option<&'static str>),
}

/// Refusals whose reason is the database's own text (ruling X6 of the page states): the page does
/// not repeat that text, so it says "the agent's answer said why". Each is Chopmark's fixed words
/// at the start of the refusal, then what the database (or its driver) said.
pub const DATABASE_TEXT: [&str; 6] = ["The database refused", "The query failed:", "The read failed:", "The preview failed:", "Could not read the catalogs:", "Chopmark could not read the catalogs:"];

/// Every kind of refusal serve itself makes, and Chopmark's own short words for it (rulings U8 and
/// X6 of the page states): the first entry whose words the refusal holds, outside its quoted
/// parts, names the kind. The order matters where one refusal holds the words of two kinds.
pub const KINDS: [(&[&str], &str); 45] = [
    // Any tool: Chopmark's own limits.
    (&["Chopmark is already doing"], "Chopmark was already doing as much for the agent as it does at once"),
    (&["changes are waiting for review, the most Chopmark keeps"], "as many changes are waiting as Chopmark keeps"),
    (&["The changes waiting for review"], "the changes waiting would hold more bytes than Chopmark keeps"),
    (&["maxSequenceValuesPerHour"], "previews took as many sequence numbers this hour as they may"),
    // status and propose_undo.
    (&["Give the change id."], "no change id was given"),
    (&["No such change."], "no change has that id"),
    (&["Only an applied change can be undone"], "only an applied change can be undone"),
    (&["Undoing this insert would delete its rows"], "undoing it would delete rows, and MySQL takes no deletes in this build"),
    (&["does not hold the rows as this change wrote them"], "Chopmark does not hold the rows as the change wrote them"),
    (&["record holds a table shape Chopmark cannot read"], "the change's record cannot be read for an undo"),
    (&["it was previewed by an earlier version of Chopmark under rules"], "the change was made under rules of an earlier version"),
    (&["its record was changed after it was made"], "the change's record was changed after it was made"),
    (&[crate::store::OTHER_ENGINE_REASON], "the change was reviewed on another kind of database"),
    (&["Stale:"], "the table changed since the change was applied"),
    // propose: the arguments.
    (&["Give one sentence of reason", "The reason is longer than"], "the reason was missing or too long"),
    (&["Give at least one operation."], "no operation was given"),
    (&["A change may touch at most", "and one change names at most"], "the change was larger than one change may be"),
    (&["Every operation of one change must be the same action"], "the operations mixed actions"),
    (
        &[
            "an operation holds only",
            "or be an insert",
            "must map each column to text or null",
            "must map every primary key column to its text",
            "values must be text",
            "names the column",
            "names no column",
            "cannot hold the NUL character",
            "an operation names each column at most once",
        ],
        "an operation was not in the form Chopmark takes",
    ),
    (&["Name the table as", "names more than one table given to Chopmark", "More than one table given to Chopmark is named"], "the table's name did not name exactly one table"),
    (&["was not given to Chopmark", "is no longer given to Chopmark"], "the table was not given to Chopmark"),
    (&["and how Chopmark shows the column"], "a column's name did not name exactly one column"),
    (&["has no column"], "a column the table does not have"),
    (
        &["is not a primary key column", "the key must give every primary key column", "Two operations name the same row", "is part of the primary key; give it a value", "cannot tell the primary key of the inserted row"],
        "the key did not match the table's primary key",
    ),
    (
        &["is generated by the database and cannot be set", "cannot be changed: it is", "cannot be given:", "must be null in an inserted row", "must be given as null", "cannot be left to the database", "must be given:", "cannot be given back"],
        "a column cannot take a value that way",
    ),
    (&["has exactly the primary key text"], "no row has that key"),
    // propose: the table and the database.
    (&["Deletes are not possible on MySQL"], "MySQL takes no deletes in this build"),
    (&["is not supported:", "Rows cannot be inserted into", "Rows cannot be deleted from"], "the table does not take this change in this build"),
    (&["by an earlier version, which granted its writer role updates only", "init did not grant Chopmark's writer role"], "init did not grant Chopmark's writer what the change needs"),
    (&["can now reach more than the tables they were given", "roles now have settings of their own", "can reach more or less than init grants it"], "Chopmark's roles can reach more than init gave them"),
    (&["Chopmark will not read its marker tables"], "Chopmark's marker tables are not as init made them"),
    (&["is not the database Chopmark was set up for"], "the database is not the one Chopmark was set up for"),
    (&["is a standby server"], "the database is a standby"),
    (&["Chopmark will not preview a change here"], "Chopmark will not preview a change on this server as it is now"),
    (&["Chopmark's turn for", "its turn for", "approvals come before previews"], "another change of such a table had Chopmark's turn"),
    (&["The target rows are locked by another session"], "the rows were locked by another session"),
    (&["changed while the preview ran", "changed as the preview began"], "the table or its rows changed during the preview"),
    (&["The before and after images of this change are"], "the change's rows were larger than Chopmark keeps"),
    (&["The session variable insert_id is"], "a session setting would change the new row's number"),
    (&["which is part of an index. MySQL does not show Chopmark the foreign keys"], "the update would change an indexed column"),
    (
        &[
            "could not be updated in the preview",
            "could not be read back",
            "did not return exactly one row",
            "the insert returned the primary key",
            "The insert returned the primary key",
            "was still there after the delete",
            "MySQL answered an INSERT with rows",
            "rows, not one",
            "rows in the preview, not one",
            "The preview's transaction did not end plainly",
            "The preview's connection closed as its transaction ended",
            "Chopmark could not record the table's shape",
            "The database changed column",
            "Chopmark could not keep this preview",
        ],
        "the preview did not pass Chopmark's checks",
    ),
    // read.
    (&["advisory lock function"], "the read names an advisory lock function"),
    (&["it names pg_logical_emit_message"], "the read names a function that sends a message"),
    (&["it names pg_terminate_backend", "it names pg_cancel_backend"], "the read names a function that ends or stops another session"),
    (&["The read takes one statement of this form", "the read takes only the tables themselves", "Give one SELECT statement.", "The query is longer than", "The query holds a NUL character"], "the read was not of a form Chopmark takes"),
];

/// Kinds named by the refusal's first words, whatever follows them (the text of a driver or of
/// the database can follow): asked before the kinds above.
pub const LEAD_KINDS: [(&[&str], &str); 3] = [
    (&["Chopmark could not connect", "Could not connect as"], "Chopmark could not connect to the database"),
    (&["The read did not finish within its time limit"], "the read ran past its time limit"),
    // MySQL: an answer larger than Chopmark takes on the read's connection (its own words).
    (&["The read was refused:"], "the read's answer was larger than Chopmark takes"),
];

/// Kinds asked after the kinds above, whose words also begin refusals of those.
pub const LATE_KINDS: [(&[&str], &str); 2] = [
    (&["read-only transaction could not be started"], "the read's transaction could not be started"),
    (&["Chopmark refused the read:", "Chopmark refused the preview:"], "a session setting was not the one Chopmark sets"),
];

/// A refusal's text with each quoted part (a JSON string: a name, a key or a value, which can be
/// the agent's own text) left out, so that words in it never name the kind.
fn outside_quotes(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut quoted = false;
    let mut escaped = false;
    for c in text.chars() {
        if quoted {
            match (escaped, c) {
                (true, _) => escaped = false,
                (false, '\\') => escaped = true,
                (false, '"') => quoted = false,
                _ => {}
            }
        } else if c == '"' {
            quoted = true;
        } else {
            out.push(c);
        }
    }
    out
}

/// Chopmark's own short words for a refusal, from the fixed list, or None for a refusal whose
/// reason is the database's own text, or one Chopmark does not know (rulings U8 and X6 of the page
/// states). Only fixed text is returned: nothing of the refusal's own text, which can hold a value
/// or SQL, reaches the ring.
pub fn refusal_gist(refusal: &str) -> Option<&'static str> {
    if DATABASE_TEXT.iter().any(|lead| refusal.starts_with(lead)) {
        return None;
    }
    if let Some((_, gist)) = LEAD_KINDS.iter().find(|(said, _)| said.iter().any(|s| refusal.starts_with(s))) {
        return Some(gist);
    }
    let text = outside_quotes(refusal);
    KINDS.iter().chain(LATE_KINDS.iter()).find(|(said, _)| said.iter().any(|s| text.contains(s))).map(|(_, gist)| *gist)
}

/// One call to a tool.
#[derive(Clone, Debug, PartialEq)]
pub struct Call {
    pub at_ms: i64,
    pub tool: Tool,
    /// Answered (true), or refused or stopped on an internal error (false; the target says which).
    pub ok: bool,
    pub target: Target,
}

/// Whether the agent is heard from (design sections 26.13 and 26.14; SPEC-NOTES section 8,
/// item 3). The pages say "Not connected", "Connected" and "Idle · last call 21:04".
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Presence {
    /// No request since serve started: "Not connected".
    Never,
    /// Heard from within CONNECTED_WINDOW: since when, without a gap longer than it, and last.
    Connected { since_ms: i64, last_ms: i64 },
    /// Heard from before, but not within CONNECTED_WINDOW: "Idle". MCP over HTTP keeps no
    /// connection open, so an agent waiting for the person looks the same as one stopped.
    Quiet { last_ms: i64 },
}

/// Calls to one tool since serve started, and the last one.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ToolUse {
    pub calls: u64,
    pub last_ms: Option<i64>,
}

/// What a page shows about the agent, taken at one moment.
#[derive(Clone, Debug)]
pub struct Snapshot {
    pub name: Option<String>,
    pub presence: Presence,
    /// When serve started.
    pub started_ms: i64,
    /// The calls in the ring, newest first.
    pub calls: Vec<Call>,
    /// Each tool's use, in the order of Tool::ALL.
    pub tools: [ToolUse; 5],
}

impl Snapshot {
    /// Every call since serve started, the ones the ring no longer holds included.
    pub fn total_calls(&self) -> u64 {
        self.tools.iter().map(|t| t.calls).sum()
    }
}

struct Inner {
    name: Option<String>,
    /// The last request: on the monotonic clock, for the window, and in ms, for the page.
    last: Option<(Instant, i64)>,
    /// When the present stretch of requests began.
    since_ms: i64,
    calls: VecDeque<Call>,
    tools: [ToolUse; 5],
}

/// The agent as heard, in memory only (design section 26.13).
pub struct AgentLog {
    started_ms: i64,
    inner: Mutex<Inner>,
}

/// The name as it is kept: its first NAME_KEPT characters, or None when it is empty.
pub fn kept_name(name: &str) -> Option<String> {
    (!name.is_empty()).then(|| name.chars().take(NAME_KEPT).collect())
}

/// A request heard at `at`, under the log's lock.
fn heard_in(inner: &mut Inner, at: Instant, at_ms: i64, name: Option<&str>) {
    let fresh = inner.last.is_none_or(|(last, _)| at.saturating_duration_since(last) > CONNECTED_WINDOW);
    if fresh {
        inner.since_ms = at_ms;
    }
    inner.last = Some((at, at_ms));
    if let Some(n) = name.and_then(kept_name) {
        inner.name = Some(n);
    }
}

impl AgentLog {
    pub fn new(started_ms: i64) -> AgentLog {
        AgentLog { started_ms, inner: Mutex::new(Inner { name: None, last: None, since_ms: started_ms, calls: VecDeque::with_capacity(RING), tools: [ToolUse::default(); 5] }) }
    }

    /// An authenticated request arrived now. `name` is the name it gave, when it gave one.
    pub fn heard(&self, name: Option<&str>) {
        self.heard_at(Instant::now(), crate::util::now_ms(), name);
    }

    pub fn heard_at(&self, at: Instant, at_ms: i64, name: Option<&str>) {
        heard_in(&mut self.inner.lock().expect("agent log"), at, at_ms, name);
    }

    /// A client connected (MCP `initialize`): its name replaces the one kept, and a client
    /// that gave none leaves no name, so that it is never shown as the one before it. One
    /// lock for both steps, so a named request cannot slip in between them (audit D6).
    pub fn connected(&self, name: Option<&str>) {
        let mut inner = self.inner.lock().expect("agent log");
        heard_in(&mut inner, Instant::now(), crate::util::now_ms(), name);
        if name.and_then(kept_name).is_none() {
            inner.name = None;
        }
    }

    /// The name kept, as the client gave it (cut to NAME_KEPT characters). For the tests: a page
    /// takes it from the snapshot, and no change is recorded under it.
    #[cfg(test)]
    pub fn name(&self) -> Option<String> {
        self.inner.lock().expect("agent log").name.clone()
    }

    /// One call to a tool, answered or refused.
    pub fn record(&self, call: Call) {
        let mut inner = self.inner.lock().expect("agent log");
        let use_ = &mut inner.tools[call.tool.index()];
        use_.calls = use_.calls.saturating_add(1);
        use_.last_ms = Some(call.at_ms);
        if inner.calls.len() >= RING {
            inner.calls.pop_front();
        }
        inner.calls.push_back(call);
    }

    pub fn snapshot(&self) -> Snapshot {
        self.snapshot_at(Instant::now())
    }

    pub fn snapshot_at(&self, now: Instant) -> Snapshot {
        let inner = self.inner.lock().expect("agent log");
        let presence = match inner.last {
            None => Presence::Never,
            Some((at, last_ms)) if now.saturating_duration_since(at) <= CONNECTED_WINDOW => Presence::Connected { since_ms: inner.since_ms, last_ms },
            Some((_, last_ms)) => Presence::Quiet { last_ms },
        };
        Snapshot { name: inner.name.clone(), presence, started_ms: self.started_ms, calls: inner.calls.iter().rev().cloned().collect(), tools: inner.tools }
    }
}

/// What the ring keeps of a change the agent proposed: its table as describe shows it, its
/// action, how many rows, and its id. Not its reason, not a value.
pub fn proposed(r: &crate::view::ProposalResult) -> Target {
    Target::Change { table: r.table.clone(), action: r.action, rows: r.counts.rows, change: r.change_id.clone() }
}

/// The agent's name as a page shows it: at most NAME_SHOWN characters, escaped, each
/// character that does not show (a control character and a line break included) and each
/// look-alike letter as its token, then "…" when it was longer. The text of the element is
/// still the name's characters. Never raw.
pub fn name_markup(name: &str) -> String {
    let shown = crate::page::line_markup_to(name, NAME_SHOWN);
    if name.chars().count() > NAME_SHOWN { format!("{shown}<span class=\"ell\" aria-hidden=\"true\">…</span><span class=\"vh\">, cut</span>") } else { shown }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn presence_is_connected_while_heard_within_two_minutes_then_last_seen() {
        // Design section 26.13: "Connected" only with a real recent request; once quiet, the
        // time it was last heard; before any request, never connected.
        let log = AgentLog::new(1_000);
        assert_eq!(log.snapshot().presence, Presence::Never);
        log.heard_at(Instant::now(), 5_000, Some("claude-code"));
        assert_eq!(log.snapshot().presence, Presence::Connected { since_ms: 5_000, last_ms: 5_000 });
        tokio::time::advance(Duration::from_secs(60)).await;
        log.heard_at(Instant::now(), 65_000, None);
        assert_eq!(log.snapshot().presence, Presence::Connected { since_ms: 5_000, last_ms: 65_000 }, "a stretch of calls keeps its start");
        tokio::time::advance(CONNECTED_WINDOW).await;
        assert_eq!(log.snapshot().presence, Presence::Connected { since_ms: 5_000, last_ms: 65_000 }, "two minutes exactly is still connected");
        tokio::time::advance(Duration::from_millis(1)).await;
        assert_eq!(log.snapshot().presence, Presence::Quiet { last_ms: 65_000 });
        tokio::time::advance(Duration::from_secs(3600)).await;
        log.heard_at(Instant::now(), 9_000_000, None);
        assert_eq!(log.snapshot().presence, Presence::Connected { since_ms: 9_000_000, last_ms: 9_000_000 }, "a new stretch after a gap");
        assert_eq!(log.name().as_deref(), Some("claude-code"), "a request without a name keeps the name");
        log.connected(None);
        assert_eq!(log.name(), None, "a client that connects without a name is not shown as the last one");
        log.connected(Some(""));
        assert_eq!(log.name(), None);
    }

    #[test]
    fn the_ring_holds_the_last_fifty_calls_and_counts_every_call() {
        let log = AgentLog::new(0);
        for i in 0..120 {
            log.record(Call { at_ms: i, tool: if i % 2 == 0 { Tool::Read } else { Tool::Status }, ok: i % 3 != 0, target: Target::Rows(i as usize) });
        }
        let s = log.snapshot();
        assert_eq!(s.calls.len(), RING);
        assert_eq!(s.calls.first().map(|c| c.at_ms), Some(119), "newest first");
        assert_eq!(s.calls.last().map(|c| c.at_ms), Some(70));
        assert_eq!(s.total_calls(), 120);
        assert_eq!(s.tools[Tool::Read.index()], ToolUse { calls: 60, last_ms: Some(118) });
        assert_eq!(s.tools[Tool::Propose.index()], ToolUse::default());
    }

    #[test]
    fn the_name_is_escaped_shown_with_tokens_and_cut_at_forty_characters() {
        let name = "<script>alert(1)</script>\u{7}\nx\u{200B}y\u{1b}[2J";
        let html = name_markup(name);
        assert!(!html.contains("<script>") && html.contains("&lt;script&gt;alert(1)&lt;/script&gt;"), "{html}");
        for (c, code) in [('\u{7}', "U+0007"), ('\n', "U+000A"), ('\u{200B}', "U+200B"), ('\u{1b}', "U+001B")] {
            assert!(html.contains(&format!("data-u=\"{code}\"")), "{code} as a token: {html}");
            assert!(!html.replace(&format!("<span class=\"vh\">{c}</span>"), "").contains(c), "{code} never raw outside its token's hidden text");
        }
        // A look-alike letter inside a Latin word is drawn in its mark.
        assert!(name_markup("pаypal").contains("class=\"tokg\""), "{}", name_markup("pаypal"));
        // At most 40 characters are shown.
        let long: String = "abcdefghij".repeat(10);
        let shown = name_markup(&long);
        assert!(shown.starts_with(&"abcdefghij".repeat(4)) && !shown.contains(&"abcdefghij".repeat(5)));
        assert!(shown.contains("…") && shown.contains("<span class=\"vh\">, cut</span>"));
        assert_eq!(name_markup("claude-code"), "claude-code");
        assert_eq!(kept_name(&"x".repeat(500)).map(|n| n.chars().count()), Some(NAME_KEPT));
        assert_eq!(kept_name(""), None);
    }

    #[test]
    fn a_proposal_leaves_its_table_action_count_and_id_in_the_ring_and_no_value_or_reason() {
        // A change whose values and reason are distinctive: what the ring keeps of the answer
        // the agent got holds neither.
        use crate::model::{ChangeColumn, OrderedMap, RowImages};
        let mut change = crate::store::tests::sample("00000000-0000-4000-8000-0000000000c1", Status::Pending, "2026-12-17T10:00:00.000Z");
        change.reason = "REASON-SECRET-7f1d".into();
        change.action = Some(Action::Update);
        change.columns = ["id", "v"].iter().map(|n| ChangeColumn { name: n.to_string(), type_name: "text".into() }).collect();
        change.primary_key = vec!["id".into()];
        let s = |v: &str| Some(v.to_string());
        change.rows = (0..2)
            .map(|i| RowImages {
                key: OrderedMap(vec![("id".into(), i.to_string())]),
                after_key: OrderedMap(vec![("id".into(), i.to_string())]),
                asked: OrderedMap(vec![("v".into(), s("VALUE-SECRET-9a2e"))]),
                before: vec![s(&i.to_string()), s("VALUE-SECRET-old")],
                after: vec![s(&i.to_string()), s("VALUE-SECRET-9a2e")],
                filled: OrderedMap::default(),
            })
            .collect();
        let view = crate::view::change_view(&change, "http://localhost:7420/changes/x".into());
        let result = crate::view::proposal_result(&change, view);
        let answer = serde_json::to_string(&result).unwrap();
        assert!(answer.contains("REASON-SECRET-7f1d") && answer.contains("VALUE-SECRET-9a2e"), "the agent's own answer holds both");
        let log = AgentLog::new(0);
        log.record(Call { at_ms: 1, tool: Tool::Propose, ok: true, target: proposed(&result) });
        log.record(Call { at_ms: 2, tool: Tool::Propose, ok: false, target: Target::Nothing });
        let kept = format!("{:?}", log.snapshot());
        for secret in ["VALUE-SECRET", "REASON-SECRET"] {
            assert!(!kept.contains(secret), "{secret} in {kept}");
        }
        assert_eq!(log.snapshot().calls[1].target, Target::Change { table: result.table.clone(), action: result.action, rows: result.counts.rows, change: change.id.clone() });
    }
}
