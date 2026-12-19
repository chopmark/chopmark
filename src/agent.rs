// The agent as the review app sees it (design section 26.13): the name its MCP client gave
// itself, whether it has been heard from lately, and its last calls. All of it is kept in
// memory only, for as long as serve runs, and none of it is used for any decision: it is
// shown, and the name is copied onto the records of the changes the client proposes.
//
// The name is text the agent chose. It is kept to its first NAME_KEPT characters, and the
// pages show at most NAME_SHOWN of them, escaped, with every character that does not show
// (a control character or a line break included) as its token, never raw.
//
// The ring of calls holds, for each call, the tool, the time, whether it was answered or
// refused, and what it touched: a table's name as describe shows it, a change id Chopmark
// made, a status, and counts. Never a value from a table, never a reason, never SQL, and
// never the text of a refused call. It holds at most RING calls.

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

    /// The name kept, as the client gave it (cut to NAME_KEPT characters).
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
