// The review app's Setup pages (design section 26.13): Database, Agent, and the Inbox's first
// run. Each is whole without the script: server-rendered, with links only. Every value from
// the database or the agent goes through `esc`, `text_markup`, `shown_markup` or
// `agent::name_markup`. No page holds the agent token: Chopmark keeps only its hash, so it
// has nothing to show, and the copy texts hold the placeholder `<token>`. A command to copy
// is plain text with no character a terminal could act on (`page::plain_tokens`, design
// section 26.14).

use crate::agent::{Call, Presence, Snapshot, Target, Tool};
use crate::app::{AgentSide, Health, Shell, icon};
use crate::model::DatabaseIdentity;
use crate::model::Action;
use crate::page::{esc, plain_tokens, shown_markup, text_markup, thousands};
use crate::engine::{Described, ObjectSummary, Reason};
use crate::util::local_time;

/// The commands the Setup pages give, made once when serve starts (`init::setup_commands`),
/// with the program's name as the person typed it.
#[derive(Clone, Debug, Default)]
pub struct Commands {
    /// `npx chopmark init`: what the person ran.
    pub init: String,
    /// init again for Claude Code: it writes .mcp.json with a new agent token.
    pub connect: String,
    /// init again, to change the rules.
    pub change: String,
    /// `connect` names no table, so init asks which tables to give Chopmark: a chosen
    /// table's name holds a character the command may not carry (design section 26.14).
    pub asks_tables: bool,
}

/// "21:04".
fn hm(ms: i64) -> String {
    let t = local_time(ms);
    format!("{:02}:{:02}", t.hour, t.minute)
}

/// "20:39:18".
fn hms(ms: i64) -> String {
    let t = local_time(ms);
    format!("{:02}:{:02}:{:02}", t.hour, t.minute, t.second)
}

/// "09:02 today", "09:02 yesterday", "09:02 on Mon 14 Dec".
fn hm_day(ms: i64, now_ms: i64) -> String {
    let (t, today) = (local_time(ms), local_time(now_ms));
    match today.days - t.days {
        0 => format!("{} today", hm(ms)),
        1 => format!("{} yesterday", hm(ms)),
        _ => format!("{} on {}", hm(ms), crate::page::day_label(&t, &today)),
    }
}

/// "just now", "3 min ago", "2 h ago", "3 d ago": said once, when the page is made.
fn ago_short(ms: i64, now_ms: i64) -> String {
    let s = (now_ms - ms).max(0) / 1000;
    if s < 60 {
        "just now".into()
    } else if s < 3600 {
        format!("{} min ago", s / 60)
    } else if s < 86_400 {
        format!("{} h ago", s / 3600)
    } else {
        format!("{} d ago", s / 86_400)
    }
}

fn plural(n: usize, one: &str, many: &str) -> String {
    format!("{} {}", thousands(n), if n == 1 { one } else { many })
}

/// A page of its own: the header with the page's one h1 (and the phone's Lock, walk-through
/// F15), and its body in a scrolling region.
fn page(title: &str, lock: &str, body: &str) -> String {
    format!(
        "<div class=\"page\"><header class=\"pane-head page-head\"><div class=\"wrap\"><div class=\"ph-t\"><h1 id=\"pageH\" tabindex=\"-1\">{title}</h1></div>{lock}</div></header><div class=\"page-scroll\" tabindex=\"0\" role=\"region\" aria-labelledby=\"pageH\"><div class=\"page-body\">{body}</div></div></div>"
    )
}

fn fact(label: &str, value: &str) -> String {
    format!("<div class=\"fact\"><div class=\"fact-l\">{label}</div>{value}</div>")
}

// ---- connecting an agent ----------------------------------------------------------------

/// A block to copy: the text, and a Copy button the script shows. The copy text is the text
/// shown, which never holds the agent token. The text wraps, so none of it is cut or hidden
/// under the button.
fn code_block(label: &str, shown: &str, copy: &str) -> String {
    format!("<div class=\"code\"><pre tabindex=\"0\" aria-label=\"{label}\">{shown}</pre>{}</div>", crate::detail::text_copy_button(copy, label, "Copy"))
}

/// A command to paste into a terminal, as a block to copy (design section 26.14, audit D1).
/// What is shown and what is copied are one text, with each control character, character
/// that does not show, character that changes the direction of text and look-alike letter
/// written as a token (`<U+202E>`), so nothing on the clipboard can act on the terminal and
/// the command cannot read differently from what is copied. Chopmark's own commands hold
/// none: `init::setup_commands` leaves out a table whose name would bring one.
fn command_block(label: &str, command: &str) -> String {
    let text = plain_tokens(command);
    code_block(label, &text_markup(&text), &text)
}

/// A command block that is also a named region a keyboard can reach and scroll, where it stands
/// in a banner (ruling R52 of the owner's decisions, Addendum 11).
fn command_region(label: &str, command: &str) -> String {
    command_block(label, command).replacen("<pre tabindex=\"0\"", "<pre role=\"region\" tabindex=\"0\"", 1)
}

/// The MCP settings init writes for Claude Code, with `<token>` where the agent token goes.
pub fn client_settings(mcp_url: &str) -> String {
    format!(
        "{{\n  \"mcpServers\": {{\n    \"chopmark\": {{\n      \"type\": \"http\",\n      \"url\": \"{mcp_url}\",\n      \"headers\": {{ \"Authorization\": \"Bearer <token>\" }}\n    }}\n  }}\n}}"
    )
}

/// How to connect an agent (design sections 26.13 and 26.14), the common case first: init
/// wrote `.mcp.json`, so starting the agent in the project is all there is to do. Then the
/// settings for another client. Then, under its own heading and not as a step, init again
/// with `--replace` for a lost token, with what it replaces. The commands are this install's
/// own; the token is never shown, and the page says why.
fn steps(mcp_url: &str, commands: &Commands, h: &str) -> String {
    let settings = client_settings(mcp_url);
    let shown = esc(&settings)
        .replace("&quot;http&quot;,", "<span class=\"str\">&quot;http&quot;</span>,")
        .replacen(&format!("&quot;{}&quot;", esc(mcp_url)), &format!("<span class=\"str\">&quot;{}&quot;</span>", esc(mcp_url)), 1);
    let tables = if commands.asks_tables {
        "<p>Because a table’s name holds a character this command cannot carry, it does not name the tables: init asks which tables to give Chopmark.</p>"
    } else {
        ""
    };
    format!(
        "<div class=\"step\"><div><{h}>Already ran init?</{h}><p>Start your agent in this project; it reads <span class=\"mono\">.mcp.json</span>. Chopmark tells it to call <span class=\"mono\">describe</span> first. Its proposals arrive in your Inbox; nothing is written until you approve.</p></div></div><div class=\"step\"><div><{h}>Or add Chopmark to another MCP client</{h}><p>Paste this into its MCP settings, with the agent token in place of <span class=\"mono\">&lt;token&gt;</span>: the one init printed, or the one in the <span class=\"mono\">.mcp.json</span> it wrote. Chopmark keeps only a hash of the token, so this page cannot show it. Then start that client.</p>{config}</div></div><div class=\"redo\"><{h}>Lost the token, or setting up again?</{h}><p>Run init again with <span class=\"mono\">--replace</span>. It replaces the agent token, both roles’ passwords and grants, and the passphrase, writes the new token into <span class=\"mono\">.mcp.json</span>, and saves Chopmark’s configuration again. Stop serve while it runs: init does not start while serve uses the data directory. Then start serve again and restart your agent, so it uses the new token.</p>{command}{tables}</div>",
        config = code_block("Configuration", &shown, &settings),
        command = command_block("Command", &commands.connect),
    )
}

/// The steps, open, for a page where no agent has been heard since serve started: the first
/// run and the Agent page. `h`: the steps' heading level, one under the heading before them
/// (accessibility review, at risk 9).
pub fn connect_steps(mcp_url: &str, commands: &Commands, h: &str) -> String {
    format!("<div class=\"panel steps\">{}</div>", steps(mcp_url, commands, h))
}

/// The same steps, folded under "Connect another client", once an agent has been heard
/// (design section 26.14): nothing is broken, so they do not lead the page. A native
/// `details` element: it opens without the script.
fn connect_more(mcp_url: &str, commands: &Commands) -> String {
    format!(
        "<section class=\"connect\" aria-labelledby=\"conH\"><details class=\"tech steps-more\"><summary>{}<span id=\"conH\">Connect another client</span></summary><div class=\"tech-body steps\">{}</div></details></section>",
        icon::RIGHT.replace("class=\"i\"", "class=\"i chev\""),
        steps(mcp_url, commands, "h3")
    )
}

// ---- the Inbox's first run -----------------------------------------------------------------

/// The Inbox before anything happened (design section 26.13): no change at all, and no agent
/// heard from since serve started. The list says so; beside it, how to connect an agent.
pub fn first_run_split(shell: &Shell, mcp_url: &str, commands: &Commands) -> String {
    let db = &shell.database;
    let state = match &shell.health {
        // Ruling X2 of the page states: an agent connected now could not read.
        Some(h) if h.reader_locked_out() => format!("<span><span class=\"mono\"><span class=\"v\">{}</span></span>: {READER_FIRST}</span>", text_markup(&db.database)),
        Some(h) if h.reachable => format!("<span><span class=\"mono\"><span class=\"v\">{}</span></span> is connected</span>", text_markup(&db.database)),
        // Ruling F1 of round P3: serve refuses the sessions until it is started again.
        Some(h) if h.refused.is_some() => format!("<span><span class=\"mono\"><span class=\"v\">{}</span></span>: serve must be started again</span>", text_markup(&db.database)),
        Some(_) => format!("<span><span class=\"mono\"><span class=\"v\">{}</span></span> is not reachable</span>", text_markup(&db.database)),
        None => String::new(),
    };
    let list = format!(
        "<section class=\"list-pane\" aria-labelledby=\"listH\"><header class=\"pane-head\"><div class=\"ph-t\"><h1 id=\"listH\" tabindex=\"-1\">Inbox</h1><span class=\"sub\" id=\"waitSub\">nothing yet</span></div>{}</header><div class=\"list\" id=\"list\" data-list=\"inbox\" aria-labelledby=\"listH\"><p class=\"list-empty\">No changes yet.</p></div>{}</section>",
        crate::app::phone_lock(shell),
        crate::app::TOASTS_SLOT
    );
    // Ruling U3 of the page states: the line about the database has an id (`firstDb`, its d-meta),
    // so the script takes it again from the page when the database's state changes, with the bar.
    let detail = format!(
        "<section class=\"detail-pane\" id=\"detail\" aria-labelledby=\"dTitle\" data-first-run=\"true\"><header class=\"pane-head dh\"><div class=\"dh-in\"><span class=\"dh-id\">Getting started</span></div></header><div class=\"dscroll\" tabindex=\"0\" role=\"region\" aria-label=\"Getting started\"><div class=\"first\"><div class=\"d-meta\" id=\"firstDb\"><span class=\"chip\">{plug}No agent connected</span>{state}</div><h2 id=\"dTitle\" tabindex=\"-1\">Connect an agent to start</h2><p>Chopmark is running and guarding <span class=\"mono\"><span class=\"v\">{name}</span></span>. Your agent reads through it and proposes changes; each one waits here until you approve it.<span class=\"js-only\"> This page updates when the agent connects.</span><span class=\"nojs-only\"> Reload this page after the agent connects.</span></p>{steps}</div></div></section>",
        plug = icon::PLUG_SM,
        name = text_markup(&db.database),
        steps = connect_steps(mcp_url, commands, "h3"),
    );
    // On a phone the first run shows the list and the steps together, one under the other, so
    // a first-time person sees the next step in the Inbox (ruling; walk-through B2).
    format!("<div class=\"split first-run\" id=\"split\">{list}{detail}</div>")
}

// ---- the Agent page -------------------------------------------------------------------------

/// What the Agent page shows.
pub struct AgentView<'a> {
    /// Leads from the page back to the session's root.
    pub root: &'a str,
    pub snapshot: &'a Snapshot,
    pub side: &'a AgentSide,
    pub now_ms: i64,
    pub mcp_url: &'a str,
    pub commands: &'a Commands,
    pub reader_role: &'a str,
    pub read_max_rows: u64,
    pub proposed_today: usize,
    pub waiting: usize,
    /// The phone's Lock, for the page's header (walk-through F15).
    pub lock: &'a str,
}

/// What each tool does, in the words the person reads.
fn tool_words(tool: Tool, reader_role: &str, read_max_rows: u64) -> String {
    match tool {
        Tool::Describe => "Lists the tables it may use, their columns and types, and which changes each allows.".into(),
        Tool::Read => format!(
            "Runs a read-only query as <span class=\"mono\"><span class=\"name\">{}</span></span>. Up to {} {}.",
            text_markup(reader_role),
            thousands(read_max_rows as usize),
            if read_max_rows == 1 { "row" } else { "rows" }
        ),
        Tool::Propose => "Proposes one change for you to review, with a reason.".into(),
        Tool::Status => "Asks whether a change is waiting, applied, rejected or not applied, and reads your message.".into(),
        Tool::ProposeUndo => "Proposes putting back an applied change from its receipt. You review it like any other.".into(),
    }
}

/// A change id as the pages show it: its first 8 characters, a link to the change.
fn change_link(root: &str, id: &str) -> String {
    format!("<a class=\"link mono\" href=\"{}changes/{}\">{}</a>", esc(root), esc(id), esc(&id.chars().take(8).collect::<String>()))
}

/// What a call touched, as the feed says it: Chopmark's own facts only.
fn target_markup(root: &str, call: &Call) -> String {
    // A call that stopped on an internal error is not a refusal (ruling B5).
    if call.target == Target::InternalError {
        return "<span class=\"ref\">Failed</span> <span class=\"dim\">· an internal error in Chopmark</span>".into();
    }
    if !call.ok {
        // Ruling U8 of the page states: why, in Chopmark's own words, when it is a refusal it knows.
        let why = match &call.target {
            Target::Refused(Some(gist)) => esc(gist),
            _ => "the agent’s answer said why".to_string(),
        };
        return format!("<span class=\"ref\">Refused</span> <span class=\"dim\">· {why}</span>");
    }
    match &call.target {
        Target::Nothing | Target::InternalError | Target::Refused(_) => "Answered".into(),
        Target::Tables(n) => plural(*n, "table", "tables"),
        Target::Rows(n) => plural(*n, "row", "rows"),
        Target::Change { table, action, rows, change } => {
            let rows = match action {
                Action::Update => plural(*rows, "row", "rows"),
                Action::Insert => plural(*rows, "new row", "new rows"),
                Action::Delete => format!("delete {}", plural(*rows, "row", "rows")),
            };
            format!("{} · {rows} → {}", shown_markup(table), change_link(root, change))
        }
        Target::Status { change, status } => format!("{} → {}", change_link(root, change), esc(status.as_str())),
    }
}

/// The ring, newest first: time, tool, and what it touched or "Refused".
fn feed(root: &str, calls: &[Call]) -> String {
    let rows: String = calls
        .iter()
        .map(|c| {
            format!(
                "<div class=\"feed-row\" role=\"listitem\" data-outcome=\"{}\"><span class=\"t\">{}</span><span class=\"tool\">{}</span><span class=\"x\">{}</span></div>",
                if c.target == Target::InternalError {
                    "failed"
                } else if c.ok {
                    "ok"
                } else {
                    "refused"
                },
                hms(c.at_ms),
                c.tool.as_str(),
                target_markup(root, c)
            )
        })
        .collect();
    format!("<div class=\"feed\" role=\"list\" aria-labelledby=\"calH\">{rows}</div>")
}

/// The Agent page (design sections 26.13 and 26.14): who the agent is, whether it is heard
/// from (Connected, Idle or Not connected), its tools and calls when it is, how to connect
/// one (open until an agent is heard, then folded), and its last calls.
pub fn agent_page(a: &AgentView) -> String {
    let s = a.snapshot;
    let host_path = a.mcp_url.strip_prefix("http://").unwrap_or(a.mcp_url);
    let label = a.side.label();
    let h2 = if a.side.name.is_some() { format!("<h2>{label}</h2>") } else { format!("<h2 class=\"plain\">{label}</h2>") };
    // This name is the one a client gave last, whichever client it was (design section 38).
    let name_note = if a.side.name.is_some() {
        " The name is the one the agent’s MCP client reported about itself; with several clients on one token, it is the name the last of them reported."
    } else {
        ""
    };
    let calls = |sub: &str| {
        let list = if s.calls.is_empty() { "<p class=\"cfg\">Calls show up here once an agent connects.</p>".to_string() } else { feed(a.root, &s.calls) };
        format!("<section aria-labelledby=\"calH\"><div class=\"sec-h\"><h3 id=\"calH\">Recent calls</h3><span class=\"sub\">{sub}</span></div>{list}</section>")
    };
    let quiet = "<p class=\"p-sub\">Chopmark is not hearing from an agent. Your Inbox still works: changes already proposed can be read and decided. To connect, follow the steps below.</p>";
    let window = plural((crate::agent::CONNECTED_WINDOW.as_secs() / 60) as usize, "minute", "minutes");
    let body = match s.presence {
        Presence::Connected { since_ms, last_ms } => {
            let tools: String = Tool::ALL
                .iter()
                .zip(s.tools.iter())
                .map(|(t, u)| {
                    let last = match u.last_ms {
                        Some(ms) => esc(&ago_short(ms, a.now_ms)),
                        None => "<span class=\"dim\">Not yet</span>".into(),
                    };
                    format!(
                        "<tr><th scope=\"row\" class=\"t\"><span class=\"mono\">{}</span></th><td class=\"wrap\">{}</td><td class=\"r\" data-l=\"Calls\">{}</td><td class=\"r\" data-l=\"Last used\">{last}</td></tr>",
                        t.as_str(),
                        tool_words(*t, a.reader_role, a.read_max_rows),
                        thousands(u.calls as usize)
                    )
                })
                .collect();
            format!(
                "<div class=\"d-meta\"><span class=\"chip ok\">{ok}Connected</span><span>over MCP at <span class=\"mono\">{host_path}</span></span></div><div class=\"p-title\">{h2}</div><p class=\"p-sub\">It can read and propose. It cannot write: every change waits in your Inbox until you approve it.{name_note}</p><div class=\"facts\">{f1}{f2}{f3}{f4}</div><section class=\"sec\" aria-labelledby=\"toolH\"><div class=\"sec-h\"><h3 id=\"toolH\">Tools it has</h3><span class=\"sub\">5 tools · calls since Chopmark started at {started}</span></div><div class=\"tbl rows\"><table class=\"grid\" aria-label=\"Tools it has\"><thead><tr><th scope=\"col\">Tool</th><th scope=\"col\">What it does</th><th scope=\"col\" class=\"r\">Calls</th><th scope=\"col\" class=\"r\">Last used</th></tr></thead><tbody>{tools}</tbody></table></div></section><div class=\"cols2 even sec\">{more}{calls}</div>",
                ok = icon::OK_CIRCLE_SM,
                host_path = esc(host_path),
                f1 = fact("Last seen", &format!("<div class=\"fact-v plain\">{}</div>", esc(&ago_short(last_ms, a.now_ms)))),
                f2 = fact("Connected since", &format!("<div class=\"fact-v plain\">{}</div>", esc(&hm_day(since_ms, a.now_ms)))),
                f3 = fact("Calls", &format!("<div class=\"fact-v\"><span class=\"big\">{}</span><span class=\"dim\">since {}</span></div>", thousands(s.total_calls() as usize), hm(s.started_ms))),
                f4 = fact("Changes proposed today", &format!("<div class=\"fact-v\"><span class=\"big\">{}</span><span class=\"dim\">{} waiting</span></div>", thousands(a.proposed_today), thousands(a.waiting))),
                started = hm(s.started_ms),
                more = connect_more(a.mcp_url, a.commands),
                calls = calls("newest first"),
            )
        }
        // Idle: heard since serve started, not lately. Nothing is known to be wrong, so the
        // steps stay folded (design section 26.14).
        Presence::Quiet { last_ms } => format!(
            "<div class=\"d-meta\"><span class=\"chip\">{clock}Idle</span><span>last call at {}, {}</span></div><div class=\"p-title\">{h2}</div><p class=\"p-sub\">No call in the last {window}. It may be waiting for you, or stopped: MCP keeps no connection open, so Chopmark cannot tell. Your Inbox works either way.{name_note}</p><div class=\"cols2 even sec\">{more}{}</div>",
            hm(last_ms),
            esc(&ago_short(last_ms, a.now_ms)),
            calls("before it went idle"),
            clock = icon::CLOCK_SM,
            more = connect_more(a.mcp_url, a.commands),
        ),
        // Not heard since serve started: the steps open, as the way to go on.
        Presence::Never => format!(
            "<div class=\"d-meta\"><span class=\"chip\">{plug}Not connected</span><span>no agent has connected since Chopmark started at {}</span></div><div class=\"p-title\">{h2}</div>{quiet}<div class=\"cols2 even sec\"><section aria-labelledby=\"conH\"><div class=\"sec-h\"><h3 id=\"conH\">Connect an agent</h3></div>{steps}</section>{}</div>",
            hm_day(s.started_ms, a.now_ms),
            calls("none yet"),
            plug = icon::PLUG_SM,
            steps = connect_steps(a.mcp_url, a.commands, "h4"),
        ),
    };
    page("Agent", a.lock, &body)
}

// ---- the Database page -------------------------------------------------------------------

/// What the Database page shows.
pub struct DatabaseView<'a> {
    pub database: &'a DatabaseIdentity,
    /// The words of the install's engine.
    pub words: &'static crate::engine::words::Words,
    pub health: Option<&'a Health>,
    /// What describe found, or why it could not be read just now.
    pub tables: Result<&'a Described, &'a str>,
    pub writer_role: &'a str,
    pub reader_role: &'a str,
    /// What the marker table lacks, as Chopmark last saw it (Postgres, ruling P2-2), and when it
    /// looked (ms since 1970), or None.
    pub marker_note: Option<(&'a str, i64)>,
    pub max_rows: u64,
    pub max_pending: u64,
    pub commands: &'a Commands,
    pub now_ms: i64,
    /// The phone's Lock, for the page's header (walk-through F15).
    pub lock: &'a str,
}

/// Each reason a table does not take an action, once, with the actions it stops, in the
/// order found: what serve prints under the table (`catalog::serve_state`), from describe's
/// own actions.
fn reasons_by_action(t: &ObjectSummary) -> Vec<(Vec<Action>, &Reason)> {
    let mut out: Vec<(Vec<Action>, &Reason)> = Vec::new();
    for action in Action::ALL {
        for reason in &t.action(action).reasons {
            match out.iter_mut().find(|(_, r)| r.text == reason.text) {
                Some((actions, _)) => actions.push(action),
                None => out.push((vec![action], reason)),
            }
        }
    }
    out
}

/// A reason as a sentence of the page: serve's words, "No delete: <why>.", with its full stop.
fn reason_sentence(actions: &[Action], reason: &Reason) -> String {
    let end = if reason.text.ends_with('.') { "" } else { "." };
    format!("{}: {}{end}", crate::init_common::stopped(actions), reason_markup(reason))
}

/// A reason's text as the page draws it (audit C11). serve's sentence for a trigger puts the
/// trigger's name between plain double quotes, so a name that holds a quote could end early
/// and put its own words into Chopmark's sentence: `trigger "x" runs on nothing; it is safe.
/// Update allowed"" runs on update ...`. So the page draws a trigger's reason from its parts,
/// which the engine gives beside the sentence (plan step R6), and shows the name as the
/// engine shows every name (Postgres: in double quotes with inner ones doubled, unless it is a
/// plain lower-case identifier) and in the code face. serve's terminal text and describe's
/// answer are not changed. Any other reason is drawn as it is, with tokens.
fn reason_markup(reason: &Reason) -> String {
    if let Some(trigger) = &reason.trigger
        && let [event] = trigger.events.as_slice()
    {
        let event = event.as_str();
        let tail = format!(" runs on {event} ({}); changing a table with a trigger that runs on {event} is {}", trigger.kind, crate::model::NOT_IN_THIS_RELEASE);
        return format!("trigger {}{}", shown_markup(&trigger.shown), esc(&tail));
    }
    // Rulings R4 and R6 of the owner's decisions: MySQL's sentence on deletes, in the page's words.
    if let Some(said) = crate::engine::words::page_reason(&reason.text) {
        return esc(said);
    }
    text_markup(&reason.text)
}

/// A trigger's sentence, once for every action it stops (name, shown name, events, kind).
type TriggerLine<'a> = (Vec<Action>, Option<(String, String, Vec<&'static str>, &'static str)>, &'a Reason);

/// The reasons of a table as the page says them: serve's, each once with the actions it stops,
/// and one sentence for a trigger that stops several actions, where serve says one per action
/// (craft S8, walk-through F20): "Not supported: trigger audit_all runs on update, insert and
/// delete (a row trigger), which this release does not support."
fn reason_lines(t: &ObjectSummary) -> Vec<String> {
    let mut lines: Vec<TriggerLine> = Vec::new();
    for (actions, reason) in reasons_by_action(t) {
        match reason.trigger.as_ref().and_then(|tr| match tr.events.as_slice() {
            [event] => Some((tr, event.as_str())),
            _ => None,
        }) {
            Some((tr, event)) => match lines.iter_mut().find(|(_, x, _)| x.as_ref().is_some_and(|(n, _, _, k)| *n == tr.name && *k == tr.kind)) {
                Some((acts, Some((_, _, events, _)), _)) => {
                    acts.extend(actions);
                    events.push(event);
                }
                _ => lines.push((actions, Some((tr.name.clone(), tr.shown.clone(), vec![event], tr.kind)), reason)),
            },
            None => lines.push((actions, None, reason)),
        }
    }
    lines
        .into_iter()
        .map(|(mut actions, trigger, reason)| match trigger {
            Some((_, shown, events, kind)) if events.len() > 1 => {
                actions.sort_by_key(|a| Action::ALL.iter().position(|x| x == a));
                actions.dedup();
                let events = match events.as_slice() {
                    [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
                    [] => String::new(),
                };
                format!(
                    "{}: trigger {} runs on {events} ({kind}), which this release does not support.",
                    crate::init_common::stopped(&actions),
                    shown_markup(&shown)
                )
            }
            _ => reason_sentence(&actions, reason),
        })
        .collect()
}

/// A table's shown name longer than this many characters makes the Table column a fixed 320
/// pixels on a wide screen: a table cell's max-width does nothing in a table's layout, which
/// otherwise gives such a column a share of the spare width by its one-line width (found by
/// the browser check of fix round 1, phase 3; craft S9). Shorter names keep the mock's layout.
const LONG_TABLE_NAME: usize = 24;

/// A reason longer than this many characters that several tables share is said once, under the
/// tables, and each row says only which action it stops (ruling U8 of the page states).
const SHARED_REASON_OVER: usize = 80;

/// How many characters a person reads in a piece of the page's markup: tags left out, an entity
/// counted as one.
fn text_len(markup: &str) -> usize {
    let (mut n, mut tag, mut entity) = (0, false, false);
    for c in markup.chars() {
        match c {
            '<' => tag = true,
            '>' if tag => tag = false,
            _ if tag => {}
            '&' => {
                entity = true;
                n += 1;
            }
            ';' if entity => entity = false,
            _ if entity => {}
            _ => n += 1,
        }
    }
    n
}

/// The long reasons that more than one table that takes an action gives, each once, in order.
fn shared_reasons(tables: &[&ObjectSummary]) -> Vec<String> {
    let mut seen: Vec<(String, usize)> = Vec::new();
    for t in tables {
        for line in reason_lines(t) {
            match seen.iter_mut().find(|(l, _)| *l == line) {
                Some((_, n)) => *n += 1,
                None => seen.push((line, 1)),
            }
        }
    }
    seen.into_iter().filter(|(line, n)| *n > 1 && text_len(line) > SHARED_REASON_OVER).map(|(line, _)| line).collect()
}

fn table_row(t: &ObjectSummary, max_rows: u64, shared: &[String]) -> String {
    let can: Vec<Action> = Action::ALL.into_iter().filter(|a| t.action(*a).possible).collect();
    // A long name wraps at its parts, in a column of at most 320 pixels (craft S9).
    let name = crate::page::with_breaks(&shown_markup(&t.shown));
    let class = if t.shown.chars().count() > LONG_TABLE_NAME { "t long" } else { "t" };
    let reasons = reason_lines(t);
    if can.is_empty() {
        let why: String = reasons.iter().map(|r| format!("<span class=\"lim\">{r}</span>")).collect();
        return format!(
            "<tr class=\"ro\" data-table=\"{}\"><th scope=\"row\" class=\"{class}\">{name}</th><td><span class=\"act ro\">{}Read only</span></td><td class=\"wrap\">{why}</td></tr>",
            esc(&t.shown),
            icon::WARN_SM
        );
    }
    let slot = |a: Action| {
        if can.contains(&a) {
            let mark = match a {
                Action::Update => "~",
                Action::Insert => "+",
                Action::Delete => "−",
            };
            format!("<span class=\"act {0}\"><b aria-hidden=\"true\">{mark}</b>{0}</span>", a.as_str())
        } else {
            "<span aria-hidden=\"true\"></span>".to_string()
        }
    };
    let mut lines: Vec<String> = Vec::new();
    if can.contains(&Action::Update) {
        for c in t.fields.iter().filter(|c| !c.changeable) {
            let note = c.note.as_deref().unwrap_or("");
            let note = note.strip_prefix("not changeable: ").unwrap_or(note);
            lines.push(format!("<span class=\"lim\"><span class=\"mono\">{}</span> cannot change: {}.</span>", shown_markup(&c.shown), text_markup(note)));
        }
    }
    for r in &reasons {
        // A long reason several tables share stands once under the tables: here, the actions it
        // stops ("No delete.").
        match shared.contains(r).then(|| r.split(": ").next()).flatten() {
            Some(stopped) => lines.push(format!("<span class=\"lim\">{stopped}.</span>")),
            None => lines.push(format!("<span class=\"lim\">{r}</span>")),
        }
    }
    let limits = if lines.is_empty() {
        let default = crate::config::Limits::default().max_rows == max_rows;
        format!("<td>Up to {} per change{}</td>", plural(max_rows as usize, "row", "rows"), if default { " (default)" } else { "" })
    } else {
        format!("<td class=\"wrap\">{}</td>", lines.concat())
    };
    format!(
        "<tr data-table=\"{}\"><th scope=\"row\" class=\"{class}\">{name}</th><td><span class=\"acts\">{}{}{}</span></td>{limits}</tr>",
        esc(&t.shown),
        slot(Action::Update),
        slot(Action::Insert),
        slot(Action::Delete)
    )
}

/// The Database page's sentence after what serve's log says, while serve refuses the sessions
/// (ruling U1 of the page states); ruling R6 of the owner's decisions puts it before what to do.
pub const REFUSED_ANOTHER: &str = "If you did not change the database, find out why its version changed before you start serve again: another server may be answering.";

/// The heading of the Database page's banner while serve refuses the sessions: what happened
/// first (ruling R6 of the owner's decisions).
pub const REFUSED_HEADING: &str = "The server's version changed.";

/// The first run's line after the database's name while the server refuses the reader's login
/// (ruling X2 of the page states).
pub const READER_FIRST: &str = "Chopmark's reading role cannot log in";

/// The Database page's banner while the database answers the writer and refuses the reader's
/// login (ruling X2 of the page states): its heading, and its last sentence. Between them, which
/// role it is and that deciding works (`reader_banner`).
pub const READER_HEADING: &str = "Chopmark's reading role cannot log in.";
pub const READER_FIND: &str = "Find out what changed for that role: its password, whether it may log in, or the database's rules for logins. Something changed it.";
/// Ruling R5 of the owner's decisions: then how to set both roles up again.
pub const READER_REPLACE: &str = "Then, to set both roles up again, stop serve and run npx chopmark init --replace: it gives both roles new passwords.";
/// The command in `READER_REPLACE`, which the page shows in code type and breaks only at its
/// spaces, never inside its flag (ruling R43 of the owner's decisions).
const READER_COMMAND: &str = "npx chopmark init --replace";

/// The banner's middle: the reader's name, what does not work, and what still does; then what to
/// find out, and how to set both roles up again (ruling R5 of the owner's decisions), with the
/// exact command of this setup to copy.
fn reader_banner(reader: &str, writer: &str, replace: &str) -> String {
    let sentence = READER_REPLACE.replacen(READER_COMMAND, "<span class=\"mono\">npx chopmark init <span class=\"nw\">--replace</span></span>", 1);
    format!(
        "<section class=\"banner warn\" aria-labelledby=\"rdH\">{}<div><h3 id=\"rdH\">{READER_HEADING}</h3><p>The database refused the login of <span class=\"mono\"><span class=\"name\">{}</span></span>, the role the agent reads as. Until it can log in, the agent cannot read the tables. Approving and rejecting work as before: changes are written as <span class=\"mono\"><span class=\"name\">{}</span></span>.</p><p>{READER_FIND}</p><p>{sentence}</p>{}</div></section>",
        icon::WARN,
        text_markup(reader),
        text_markup(writer),
        command_region("The command for this setup", replace)
    )
}

/// The table list's line while the reading role cannot log in (ruling R5 of the owner's decisions).
pub const READER_TABLES_LINE: &str = "Chopmark cannot read the tables until its reading role can log in.";

/// The Server fact while serve refuses the sessions (ruling R6 of the owner's decisions): what the
/// login names now, then the version serve itself found at its start, the one the banner names
/// (ruling R25: never the version init recorded), both in the product's own naming, as the normal
/// page names the server. `said`: the engine's fact ("Postgres 14.12 at login now; Postgres 15 when
/// serve started"). `normal`: the server as the normal page names it, for a fact that does not say
/// what serve found.
fn refused_server(said: &str, normal: &str) -> String {
    let product = |t: &str| t.strip_prefix("Postgres ").map(|v| format!("PostgreSQL {v}")).unwrap_or_else(|| t.to_string());
    let mut parts = said.splitn(2, "; ");
    let now = product(parts.next().unwrap_or(said));
    match parts.next().filter(|t| t.ends_with(" when serve started")) {
        Some(then) => format!("{now}; {}", product(then)),
        None => format!("{now}; {normal} when serve started"),
    }
}

/// The Database page (design section 26.13): the database, whether it answers, the roles,
/// the tables with the actions the agent may propose and every reason it may not, and the
/// rules that hold for every change.
pub fn database_page(d: &DatabaseView) -> String {
    let db = d.database;
    let meta = match d.health {
        // Ruling X2 of the page states: the database answers the writer and refused the reader's
        // login; a short line here, as for the two states in which deciding is off, and the banner
        // below says the rest.
        Some(h) if h.reader_locked_out() => format!(
            "<span class=\"chip warn\">{}{}</span><span>since {} · you can still decide</span>",
            icon::WARN_SM,
            crate::app::READER_LABEL,
            esc(&hm(h.reader_since.unwrap_or(h.checked)))
        ),
        Some(h) if h.reachable => format!(
            "<span class=\"chip ok\">{}Connected</span><span>every health check since {} has answered</span>",
            icon::OK_CIRCLE_SM,
            esc(&hm_day(h.answering_since.unwrap_or(h.checked), d.now_ms))
        ),
        // Ruling F1 of round P3: the database answers, and serve refuses its sessions until it is
        // started again. Ruling U1 of the page states: a short line here, as for "not reachable";
        // the banner below says the whole of what serve's log says.
        // Ruling R6 of the owner's decisions: the bar and the banner's heading say what happened;
        // this line says since when, so the problem is not said three times at the top.
        Some(h) if h.refused.is_some() => format!("<span class=\"chip warn\">{}Restart serve</span><span>since {}</span>", icon::WARN_SM, esc(&hm(h.since.unwrap_or(h.checked)))),
        Some(h) => format!(
            "<span class=\"chip warn\">{}Not reachable</span><span>since {}<span class=\"js-only\"> · Chopmark checks again every 5 s</span></span>",
            icon::WARN_SM,
            esc(&hm(h.since.unwrap_or(h.checked)))
        ),
        None => String::new(),
    };
    let round_trip = match d.health {
        Some(h) if h.reachable => {
            let ms = h.round_trip_ms.unwrap_or(0);
            format!("{}, checked {}", if ms == 0 { "under 1 ms".to_string() } else { format!("{ms} ms") }, hm(h.checked))
        }
        Some(h) if h.refused.is_some() => format!("Sessions refused, checked {}", hm(h.checked)),
        Some(h) => format!("No answer, checked {}", hm(h.checked)),
        None => "Not checked yet".into(),
    };
    let reader_out = d.health.is_some_and(Health::reader_locked_out);
    // Ruling U1 of the page states: while serve refuses the sessions, the Server fact shows both
    // versions, not the old one as current. Ruling U4: a socket is named so, its path whole.
    // Ruling R6 of the owner's decisions: the server as the normal page names it.
    // Ruling R51 of the owner's decisions: on MySQL a neutral "Preview" chip beside the server's
    // version.
    let preview = if d.words.product == crate::engine::words::MYSQL.product { " <span class=\"chip\">Preview</span>" } else { "" };
    let server = match d.health.and_then(|h| h.refused.as_ref()) {
        Some(refused) => format!("<div class=\"fact-v plain warn\">{}{preview}</div>", esc(&refused_server(&refused.server, &(d.words.server_line)(&db.server_version)))),
        None => format!("<div class=\"fact-v plain\">{}{preview}</div>", esc(&(d.words.server_line)(&db.server_version))),
    };
    let facts = format!(
        "<div class=\"facts f5\">{}{}{}{}{}</div>",
        fact(if crate::app::is_socket(&db.host) { "Socket" } else { "Host" }, &format!("<div class=\"fact-v\"><span class=\"mono\">{}</span></div>", esc(&crate::app::address(db)))),
        fact("Server", &server),
        fact("Writes as", &format!("<div class=\"fact-v\"><span class=\"mono\"><span class=\"name\">{}</span></span></div>", text_markup(d.writer_role))),
        // Ruling X2 of the page states: the role whose login the server refused, in amber.
        fact(
            "Agent reads as, read only",
            &format!("<div class=\"fact-v{}\"><span class=\"mono\"><span class=\"name\">{}</span></span></div>", if reader_out { " warn" } else { "" }, text_markup(d.reader_role))
        ),
        fact("Round trip", &format!("<div class=\"fact-v plain\">{}</div>", esc(&round_trip))),
    );
    let tables = match d.tables {
        Ok(describe) => {
            let all = &describe.objects;
            let changeable: Vec<&ObjectSummary> = all.iter().filter(|t| Action::ALL.iter().any(|a| t.action(*a).possible)).collect();
            let read_only: Vec<&ObjectSummary> = all.iter().filter(|t| !Action::ALL.iter().any(|a| t.action(*a).possible)).collect();
            let found = all.iter().filter(|t| t.found).count();
            // "it can read all 4", but "it can read 1" when there is one table.
            let reads = if found == all.len() && found > 1 { format!("it can read all {found}") } else { format!("it can read {found}") };
            let shared = shared_reasons(&changeable);
            let rows: String = changeable.iter().chain(read_only.iter()).map(|t| table_row(t, d.max_rows, &shared)).collect();
            // Ruling R44 of the owner's decisions: on MySQL, once, that MySQL support in this
            // release is a preview, as a sentence of its own after the one that states this
            // build's limits (no deletes), or alone when no table shares that sentence.
            let mysql = d.words.product == crate::engine::words::MYSQL.product;
            let deletes = esc(crate::engine::words::MYSQL_DELETES_PAGE);
            let mut preview = mysql;
            let mut once = String::new();
            for line in &shared {
                let said = if preview && line.contains(&deletes) {
                    preview = false;
                    format!(" {}", crate::engine::words::MYSQL_PREVIEW_PAGE)
                } else {
                    String::new()
                };
                once.push_str(&format!("<p class=\"cfg\">{}<span>{line}{said}</span></p>", icon::WARN_SM));
            }
            if preview {
                once.push_str(&format!("<p class=\"cfg\">{}<span>{}</span></p>", icon::WARN_SM, crate::engine::words::MYSQL_PREVIEW_PAGE));
            }
            // Ruling R4 of the owner's decisions: on MySQL, once, that an insert cannot be undone.
            if mysql && changeable.iter().any(|t| t.action(Action::Insert).possible) {
                once.push_str(&format!("<p class=\"cfg\">{}<span>{}</span></p>", icon::WARN_SM, crate::engine::words::MYSQL_INSERTS_PAGE));
            }
            format!(
                "<div class=\"sec-h\"><h3 id=\"tblH\">Tables the agent may change</h3><span class=\"sub\">{} of {} · {reads}</span></div><div class=\"tbl rows\" role=\"region\" tabindex=\"0\" aria-label=\"Tables the agent may change, scrolls sideways\"><table class=\"grid\" aria-label=\"Tables the agent may change\"><thead><tr><th scope=\"col\">Table</th><th scope=\"col\">Agent may propose</th><th scope=\"col\">Limits</th></tr></thead><tbody>{rows}</tbody></table></div>{once}",
                changeable.len(),
                all.len()
            )
        }
        // Ruling R5 of the owner's decisions: the tables are read as the reading role, and cannot
        // be read until it can log in; a reload does not help.
        Err(_) if reader_out => format!(
            "<div class=\"sec-h\"><h3 id=\"tblH\">Tables the agent may change</h3></div><p class=\"cfg\">{}{READER_TABLES_LINE}</p>",
            icon::WARN_SM
        ),
        Err(why) => format!(
            "<div class=\"sec-h\"><h3 id=\"tblH\">Tables the agent may change</h3></div><p class=\"cfg\">{}Chopmark could not read the tables just now: {} {}</p>",
            icon::WARN_SM,
            text_markup(why),
            // Ruling K1 of round P3: while serve refuses the sessions, a reload alone reads nothing.
            if d.health.is_some_and(|h| h.refused.is_some()) { "Reload this page after serve is started again." } else { "Reload this page to try again." }
        ),
    };
    // The seal column of the marker table, when it lacks one (ruling P2-2): one sentence.
    // It is as Chopmark saw it when last checked (audit P2A-10): the time says when.
    let seal = d
        .marker_note
        .map(|(said, at)| format!("<p class=\"cfg\">{}<span>{} This is as Chopmark saw it when last checked, at {}.</span></p>", icon::WARN_SM, esc(said), esc(&crate::app::full_time_ms(at))))
        .unwrap_or_default();
    // Ruling U1 of the page states: the whole explanation of refused sessions stands once, here.
    // Ruling R6 of the owner's decisions: what happened, then to find out why if the person did
    // not change the database, then to stop serve and start it again.
    let refused = d
        .health
        .and_then(|h| h.refused.as_ref())
        .map(|r| {
            let (happened, todo) = match r.note.find(crate::pg::VERSION_RESTART) {
                Some(at) => (r.note[..at].trim_end(), crate::pg::VERSION_RESTART),
                None => (r.note.as_str(), ""),
            };
            let todo = if todo.is_empty() { String::new() } else { format!("<p>{}</p>", esc(todo)) };
            format!(
                "<section class=\"banner warn\" aria-labelledby=\"rfH\">{}<div><h3 id=\"rfH\">{REFUSED_HEADING}</h3><p>{}</p><p>{REFUSED_ANOTHER}</p>{todo}</div></section>",
                icon::WARN,
                esc(happened)
            )
        })
        .unwrap_or_default();
    // Ruling X2 of the page states: the database answers the writer and refused the reader's
    // login; the page says what that stops and what it does not, once, in the same place.
    let refused = if reader_out { reader_banner(d.reader_role, d.writer_role, &d.commands.change) } else { refused };
    let body = format!(
        "<div class=\"d-meta\">{meta}</div><div class=\"p-title\"><h2><span class=\"v\">{name}</span></h2></div><p class=\"p-sub\">The database Chopmark guards. Your agent reads through Chopmark and can only propose changes. Each change is written when you approve it here, as the writer role below.</p>{refused}{facts}{seal}<section class=\"sec\" aria-labelledby=\"tblH\">{tables}<p class=\"cfg\">{file}<span>Set when you ran <span class=\"mono\">{init}</span>. This page shows the rules; it does not change them. To change them, run <span class=\"mono\">{change}</span>.</span></p></section><section class=\"sec\" aria-labelledby=\"ruleH\"><div class=\"sec-h\"><h3 id=\"ruleH\">Safety rules</h3><span class=\"sub\">the same for every table</span></div><div class=\"facts\">{r1}{r2}{r3}{r4}</div></section>",
        name = text_markup(&db.database),
        file = icon::FILE_SM,
        init = text_markup(&d.commands.init),
        change = text_markup(&d.commands.change),
        r1 = fact("Every change", "<div class=\"fact-v plain\">One transaction, all or nothing</div>"),
        r2 = fact("Before writing", "<div class=\"fact-v plain\">Rows must still hold the values you reviewed</div>"),
        r3 = fact("Waiting at once", &format!("<div class=\"fact-v plain\">Up to {}</div>", plural(d.max_pending as usize, "change", "changes"))),
        r4 = fact("Unlocked", "<div class=\"fact-v plain\">For 12 hours. Approving or rejecting asks for the passphrase again</div>"),
    );
    page("Database", d.lock, &body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::ToolUse;
    use crate::app::{Place, app_page};
    use crate::model::Status;

    /// The rules every whole page keeps: one h1 and one main, the one script by its path and
    /// nothing inline, named tables with scoped headers and a row header on every body row,
    /// unique ids, no passphrase field.
    pub(crate) fn assert_page(html: &str, what: &str) {
        assert_eq!(html.matches("<h1").count(), 1, "{what}: one h1");
        assert_eq!(html.matches("<main").count(), 1, "{what}: one main");
        assert_eq!(html.matches("<script").count(), 1, "{what}: the one script");
        assert!(html.contains(&format!("<script src=\"{}\" integrity=\"{}\" defer></script>", crate::style::script_path(), crate::style::script_integrity())), "{what}");
        assert!(!html.contains("style=\"") && !html.contains(" onclick=") && !html.contains(" onload="), "{what}: nothing inline");
        assert!(!html.contains("type=\"password\""), "{what}: no passphrase field");
        for table in html.split("<table").skip(1) {
            let open = &table[..table.find('>').unwrap()];
            assert!(open.contains("aria-label=\""), "{what}: a table without a name: {open}");
            let table = &table[..table.find("</table>").unwrap()];
            for th in table.split("<th").skip(1).filter(|th| th.starts_with(' ') || th.starts_with('>')) {
                assert!(th.starts_with(" scope="), "{what}: a header without scope: <th{}", &th[..th.len().min(60)]);
            }
            for row in table.split("<tr").skip(2) {
                assert!(row.contains("<th scope=\"row\""), "{what}: a body row without its row header");
            }
        }
        let mut ids = std::collections::HashSet::new();
        for part in html.split(" id=\"").skip(1) {
            let id = &part[..part.find('"').unwrap()];
            assert!(ids.insert(id.to_string()), "{what}: the id {id} twice");
        }
    }

    fn db() -> DatabaseIdentity {
        crate::store::tests::sample("00000000-0000-4000-8000-000000000001", Status::Pending, "2026-12-17T00:00:00.000Z").database
    }

    fn commands() -> Commands {
        Commands {
            init: "npx chopmark init".into(),
            connect: "npx chopmark init --tables public.t --port 7440 --client claude --replace".into(),
            change: "npx chopmark init --replace".into(),
            asks_tables: false,
        }
    }

    fn shell<'a>(db: &'a DatabaseIdentity, place: Place, agent: AgentSide, health: Option<Health>) -> Shell<'a> {
        Shell { product: "Postgres", root: "./", csrf: "t", database: db, waiting: 2, place, health, ends: None, agent, try_href: None }
    }

    fn healthy(now: i64) -> Health {
        Health { reachable: true, refused: None, round_trip_ms: Some(2), since: None, checked: now, answering_since: Some(now - 60_000), reader_can_log_in: Some(true), reader_since: None }
    }

    #[test]
    fn a_long_table_name_makes_the_table_column_320_pixels_and_wraps_at_its_parts() {
        // Craft S9, checked in a real browser in fix round 1, phase 3: a table cell's max-width
        // does nothing in a table's layout, so a long name marks its cell, and the stylesheet
        // gives that column a fixed width on a wide screen; a phone's cards are as wide as the screen.
        let long = "public.customer_billing_adjustments_archive_2026_q4_reconciliation";
        let describe = crate::engine::describe_sample(vec![
            ("public.customers", [vec![], vec![], vec![]], vec![("id", true, None)], true),
            (long, [vec![], vec![], vec![]], vec![("id", true, None)], true),
            ("public.subscriptions_202", [vec!["it has no primary key"], vec!["it has no primary key"], vec!["it has no primary key"]], vec![], true),
            ("public.subscriptions_2026", [vec!["it has no primary key"], vec!["it has no primary key"], vec!["it has no primary key"]], vec![], true),
        ]);
        let html: String = describe.objects.iter().map(|t| table_row(t, 500, &[])).collect();
        assert!(html.contains("<tr data-table=\"public.customers\"><th scope=\"row\" class=\"t\"><span class=\"name\">public.<wbr>customers</span></th>"), "{html}");
        assert!(html.contains(&format!("<tr data-table=\"{long}\"><th scope=\"row\" class=\"t long\"><span class=\"name\">public.<wbr>customer_<wbr>billing_<wbr>adjustments_<wbr>archive_<wbr>2026_<wbr>q4_<wbr>reconciliation</span></th>")), "{html}");
        // 24 characters keep the auto layout; 25 take the fixed column, read-only rows too.
        assert!(html.contains("data-table=\"public.subscriptions_202\"><th scope=\"row\" class=\"t\">"), "{html}");
        assert!(html.contains("data-table=\"public.subscriptions_2026\"><th scope=\"row\" class=\"t long\">"), "{html}");
        let css = crate::style::CSS;
        assert!(css.contains("\n.grid tr[data-table] th.t.long{width:320px}\n"), "a fixed column on a wide screen");
        assert!(css.contains("\n .grid tr[data-table] th.t.long{width:auto}\n"), "a card on a phone");
    }

    #[test]
    fn a_trigger_on_one_event_keeps_serves_sentence_and_one_on_several_is_one_sentence() {
        let on = |event: &str, name: &str| format!("trigger \"{name}\" runs on {event} (a row trigger); changing a table with a trigger that runs on {event} is not supported in this release");
        let (u, d) = (on("update", "audit"), on("delete", "audit"));
        let describe = crate::engine::describe_sample(vec![
            ("public.half", [vec![u.as_str()], vec![], vec![]], vec![("id", true, None)], true),
            ("public.two", [vec![u.as_str()], vec![], vec![d.as_str()]], vec![("id", true, None)], true),
        ]);
        // On one event, serve's own sentence.
        assert_eq!(reason_lines(&describe.objects[0]), ["No update: trigger <span class=\"name\">audit</span> runs on update (a row trigger); changing a table with a trigger that runs on update is not supported in this release."]);
        // On two, one sentence that names both actions and both events.
        assert_eq!(reason_lines(&describe.objects[1]), ["No update or delete: trigger <span class=\"name\">audit</span> runs on update and delete (a row trigger), which this release does not support."]);
        // The name is what lies between the sentence's fixed start and end, whatever it holds.
        assert_eq!(crate::engine::trigger_parts(&on("delete", "x\" runs on")), Some(("x\" runs on".to_string(), "delete", "a row trigger")));
        assert_eq!(crate::engine::trigger_parts("it has no primary key"), None);
    }

    #[test]
    fn the_database_page_lists_each_table_with_its_actions_and_every_reason_in_the_products_words() {
        let ledger_update = "trigger \"audit\" runs on update (a row trigger); changing a table with a trigger that runs on update is not supported in this release";
        let ledger_insert = "trigger \"audit\" runs on insert (a row trigger); changing a table with a trigger that runs on insert is not supported in this release";
        let ledger_delete = "trigger \"audit\" runs on delete (a row trigger); changing a table with a trigger that runs on delete is not supported in this release";
        let not_granted = "init did not grant Chopmark's writer role DELETE on public.notes (the table did not support it when init ran, or --actions left it out), so it may not delete from public.notes. To grant it, run chopmark init --replace (with the same --dir)";
        let describe = crate::engine::describe_sample(vec![
            ("public.events", [vec!["it has no primary key"], vec!["it has no primary key"], vec!["it has no primary key"]], vec![], true),
            ("public.customers", [vec![], vec![], vec![]], vec![("id", true, None), ("email", false, Some("generated by the database"))], true),
            ("public.ledger", [vec![ledger_update], vec![ledger_insert], vec![ledger_delete]], vec![], true),
            ("public.notes", [vec![], vec![], vec![not_granted]], vec![("id", true, None)], true),
            ("public.\"<b>\u{200B}\"", [vec![], vec![], vec![]], vec![("id", true, None)], true),
            ("public.gone", [vec!["the table was not found"], vec!["the table was not found"], vec!["the table was not found"]], vec![], false),
        ]);
        let db = db();
        let now = crate::util::now_ms();
        let health = healthy(now);
        let cmds = commands();
        let view = DatabaseView {
            words: crate::engine::words::words_for(None),
            database: &db,
            health: Some(&health),
            tables: Ok(&describe),
            writer_role: "chopmark_writer",
            reader_role: "chopmark_reader",
            marker_note: None,
            max_rows: 500,
            max_pending: 50,
            commands: &cmds,
            now_ms: now,
            lock: "",
        };
        let body = database_page(&view);
        let html = app_page("Database", &shell(&db, Place::Database, AgentSide::default(), Some(health.clone())), "", &body, "");
        assert_page(&html, "the Database page");
        assert!(html.contains("<title>Database · Chopmark</title>") && html.contains("<h1 id=\"pageH\" tabindex=\"-1\">Database</h1>"));
        assert!(html.contains("<a class=\"nav-item\" href=\"./database\" aria-current=\"page\">"), "its place in the sidebar");
        assert!(html.contains("<span class=\"chip ok\">") && html.contains("Connected</span><span>every health check since ") && html.contains(" has answered</span>"));
        assert!(html.contains("<div class=\"fact-l\">Round trip</div><div class=\"fact-v plain\">2 ms, checked "));
        assert!(html.contains("<div class=\"fact-l\">Server</div><div class=\"fact-v plain\">PostgreSQL 16</div>"));
        assert!(html.contains("<span class=\"sub\">3 of 6 · it can read 5</span>"), "the table not found is not readable");
        assert!(!html.contains("Rows, about"), "Chopmark does not read the tables' sizes here");
        // Changeable tables first, then the read-only ones, each in the configuration's order.
        let order: Vec<&str> = html.split("<tr data-table=\"").skip(1).chain(html.split("<tr class=\"ro\" data-table=\"").skip(1)).map(|r| &r[..r.find('"').unwrap()]).collect();
        let at = |t: &str| html.find(&format!("data-table=\"{t}\"")).unwrap();
        assert!(at("public.customers") < at("public.notes") && at("public.notes") < at("public.events") && at("public.events") < at("public.ledger"), "{order:?}");
        // The three slots: update, insert, delete.
        assert!(html.contains("<span class=\"acts\"><span class=\"act update\"><b aria-hidden=\"true\">~</b>update</span><span class=\"act insert\"><b aria-hidden=\"true\">+</b>insert</span><span aria-hidden=\"true\"></span></span>"), "notes takes no delete");
        assert!(html.contains("<span class=\"lim\"><span class=\"mono\"><span class=\"name\">email</span></span> cannot change: generated by the database.</span>"));
        assert!(html.contains("<span class=\"lim\">No delete: init did not grant Chopmark&#39;s writer role DELETE on public.notes"));
        assert!(html.contains("<td>Up to 500 rows per change (default)</td>"));
        // Read only, with every reason, as serve says it.
        assert_eq!(html.matches("Read only</span>").count(), 3);
        assert!(html.contains("<span class=\"lim\">Not supported: it has no primary key.</span>"));
        // A trigger's name as Chopmark shows names, in the code face (audit C11): plain here.
        // One trigger on all three events is one sentence, not three near-copies (craft S8,
        // walk-through F20).
        assert!(html.contains("<span class=\"lim\">Not supported: trigger <span class=\"name\">audit</span> runs on update, insert and delete (a row trigger), which this release does not support.</span>"));
        assert_eq!(html.matches("trigger <span class=\"name\">audit</span>").count(), 1);
        assert!(html.contains("<span class=\"lim\">Not supported: the table was not found.</span>"));
        // A name from the database is escaped, with its tokens.
        // (A long name may break after "." and "_": craft S9.)
        assert!(html.contains("public.<wbr>&quot;&lt;b&gt;<span class=\"tok\" data-u=\"U+200B\""), "{}", &html[html.find("public.&quot;").unwrap()..][..120]);
        assert!(!html.contains("<b>\u{200B}"));
        // The rules, and how to change them.
        assert!(html.contains("Set when you ran <span class=\"mono\">npx chopmark init</span>. This page shows the rules; it does not change them. To change them, run <span class=\"mono\">npx chopmark init --replace</span>."));
        assert!(html.contains("<div class=\"fact-l\">Waiting at once</div><div class=\"fact-v plain\">Up to 50 changes</div>"));
        // Unreachable: what it is, and no tables read.
        let down = Health { reachable: false, refused: None, round_trip_ms: None, since: Some(now - 5_000), checked: now, answering_since: None, reader_can_log_in: None, reader_since: None };
        let body = database_page(&DatabaseView { health: Some(&down), tables: Err("app is not reachable at h:1."), ..view });
        assert!(body.contains("Not reachable</span><span>since ") && body.contains("No answer, checked "));
        assert!(body.contains("Chopmark could not read the tables just now: app is not reachable at h:1. Reload this page to try again."));
        assert!(!body.contains("<table"));
        // Rulings F1 and K1 of round P3: serve refuses the database's sessions; to reload once serve
        // was started again, not that a reload alone tries again. Ruling U1 of the page states: a
        // short line beside the chip, the whole of serve's words once, in a banner, with one sentence
        // more, and the Server fact with both versions. Ruling R6 of the owner's decisions (21
        // December 2026): the banner says what happened, then to find out why if the person did not
        // change the database, then to stop serve and start it again (serve's words were whole,
        // then that sentence); the status line says since when only (it said the version changed
        // too: the problem is not said three times at the top); the Server fact names the server in
        // the product's own naming, as the normal page does ("PostgreSQL"; it said "Postgres").
        // Ruling R25 (Addendum 7, 22 December 2026): "when serve started" is the version serve
        // itself found at its start, the one the banner names, never the version init recorded. So
        // the three differ here: init recorded Postgres 16 (the configuration this page is drawn
        // from), serve found 15 when it started, and the login names 14.12 now.
        assert_eq!(db.server_version, "16", "the version init recorded");
        let note = crate::pg::version_changed_note(Some("14.12"), 15);
        let server = crate::pg::version_changed_server(Some("14.12"), 15);
        let refused = Health { reachable: false, refused: Some(crate::engine::SessionsRefused { note: note.clone(), server }), round_trip_ms: None, since: Some(now - 5_000), checked: now, answering_since: None, reader_can_log_in: None, reader_since: None };
        let body = database_page(&DatabaseView { health: Some(&refused), tables: Err("the server's version changed."), ..view });
        assert!(body.contains(&format!("<div class=\"d-meta\"><span class=\"chip warn\">{}Restart serve</span><span>since {}</span></div>", icon::WARN_SM, esc(&hm(now - 5_000)))), "{body}");
        assert!(!body.contains(" · the server's version changed</span>") && body.contains("Sessions refused, checked "), "{body}");
        assert!(body.contains("Chopmark could not read the tables just now: the server&#39;s version changed. Reload this page after serve is started again.</p>") && !body.contains("Reload this page to try again.") && !body.contains("not reachable"), "{body}");
        assert_eq!(body.matches("pooler").count(), 1, "{body}");
        assert_eq!(REFUSED_HEADING, "The server's version changed.");
        let happened = "The server named Postgres 14.12 at login, but serve found Postgres 15 when it started, so serve refuses each session whose login does not name Postgres 15.";
        assert_eq!(note, format!("{happened} {}", crate::pg::VERSION_RESTART), "the log's words: what happened, then what to do");
        assert!(
            body.contains(&format!("<section class=\"banner warn\" aria-labelledby=\"rfH\">{}<div><h3 id=\"rfH\">The server's version changed.</h3><p>{}</p><p>{}</p><p>{}</p></div></section>", icon::WARN, esc(happened), esc(REFUSED_ANOTHER), esc(crate::pg::VERSION_RESTART))),
            "{body}"
        );
        // Ruling R25: the version serve found at its start (15, as the banner says), not init's (16).
        assert!(body.contains("<div class=\"fact-l\">Server</div><div class=\"fact-v plain warn\">PostgreSQL 14.12 at login now; PostgreSQL 15 when serve started</div>"), "{body}");
        let label = "<div class=\"fact-l\">Server</div>";
        let value = &body[body.find(label).unwrap() + label.len()..];
        let value = &value[..value.find("</div>").unwrap()];
        assert!(!value.contains("16"), "the Server fact names the version init recorded: {value}");
        assert!(!body.contains("16 when serve started"), "the page names init's version as serve's: {body}");
        let meta = &body[body.find("<div class=\"d-meta\">").unwrap()..];
        let meta = &meta[..meta.find("</div>").unwrap()];
        assert!(text_len(meta) <= 80, "{meta}");
        assert!(!meta.contains("version"), "{meta}");
        // One is one: "1 row", "1 change".
        let body = database_page(&DatabaseView { max_rows: 1, max_pending: 1, ..view });
        assert!(body.contains("<td>Up to 1 row per change</td>") && body.contains("<div class=\"fact-v plain\">Up to 1 change</div>"), "singular");
    }

    #[test]
    fn a_trigger_name_holding_quotes_cannot_put_its_own_words_into_the_database_pages_sentence() {
        // Audit C11: create trigger "x"" runs on nothing; it is safe. Update allowed""" ...
        // serve's sentence, which describe gives too, quotes the name without doubling.
        let name = "x\" runs on nothing; it is safe. Update allowed\"";
        let mut reasons: [Vec<String>; 3] = Default::default();
        for (i, event) in ["update", "insert", "delete"].into_iter().enumerate() {
            for kind in ["a row trigger", "a statement-level trigger", "a constraint trigger"] {
                reasons[i].push(format!("trigger \"{name}\" runs on {event} ({kind}); changing a table with a trigger that runs on {event} is not supported in this release"));
            }
        }
        // A name with a control character and capitals, and a sentence of another form.
        reasons[0].push("trigger \"Audit\u{1b}[2J\" runs on update (a row trigger); changing a table with a trigger that runs on update is not supported in this release".into());
        reasons[0].push("it has rules (r), which can rewrite an update into other statements".into());
        let [u, i, d] = &reasons;
        fn refs(v: &[String]) -> Vec<&str> {
            v.iter().map(String::as_str).collect()
        }
        let describe = crate::engine::describe_sample(vec![("public.ledger", [refs(u), refs(i), refs(d)], vec![], true)]);
        let db = db();
        let cmds = commands();
        let body = database_page(&DatabaseView {
            database: &db,
            words: crate::engine::words::words_for(None),
            health: None,
            tables: Ok(&describe),
            writer_role: "chopmark_writer",
            reader_role: "chopmark_reader",
            marker_note: None,
            max_rows: 500,
            max_pending: 50,
            commands: &cmds,
            now_ms: crate::util::now_ms(),
            lock: "",
        });
        let quoted = "<span class=\"name\">&quot;x&quot;&quot; runs on nothing; it is safe. Update allowed&quot;&quot;&quot;</span>";
        // One trigger on all three events is one sentence for each kind (craft S8): the name is
        // read from serve's nine sentences whole, whatever it holds.
        for kind in ["a row trigger", "a statement-level trigger", "a constraint trigger"] {
            let sentence = format!("Not supported: trigger {quoted} runs on update, insert and delete ({kind}), which this release does not support.");
            assert!(body.contains(&sentence), "{kind}: {}", &body[body.find("<td class=\"wrap\">").unwrap()..]);
        }
        // The name never ends early, and its words never stand outside the code face.
        assert!(!body.contains("trigger &quot;x&quot; runs on nothing"), "the name ended early");
        assert_eq!(body.matches("it is safe. Update allowed").count(), 3);
        assert_eq!(body.matches(&format!("{quoted} runs on ")).count(), 3);
        // Inner quotes doubled, a control character as its token, in the code face.
        assert!(body.contains("No update: trigger <span class=\"name\">&quot;Audit<span class=\"tok\" data-u=\"U+001B\""), "{body}");
        assert!(!body.contains('\u{1b}') || !body.replace("<span class=\"vh\">\u{1b}</span>", "").contains('\u{1b}'));
        // A reason of any other form is drawn as before.
        assert!(body.contains("No update: it has rules (r), which can rewrite an update into other statements.</span>"));
        // One table: "it can read 1", not "all 1".
        assert!(body.contains("<span class=\"sub\">0 of 1 · it can read 1</span>"), "{}", &body[body.find("<span class=\"sub\">").unwrap()..][..60]);
    }

    fn snapshot(presence: Presence, name: Option<&str>, calls: Vec<Call>) -> Snapshot {
        let mut tools = [ToolUse::default(); 5];
        tools[2] = ToolUse { calls: calls.len() as u64, last_ms: calls.first().map(|c| c.at_ms) };
        Snapshot { name: name.map(str::to_string), presence, started_ms: 1_000, calls, tools }
    }

    fn agent_html(s: &Snapshot, side: &AgentSide, now: i64) -> String {
        let db = db();
        let cmds = commands();
        let body = agent_page(&AgentView {
            root: "./",
            snapshot: s,
            side,
            now_ms: now,
            mcp_url: "http://localhost:7440/mcp",
            commands: &cmds,
            reader_role: "chopmark_reader",
            read_max_rows: 1000,
            proposed_today: 3,
            waiting: 2,
            lock: "",
        });
        app_page("Agent", &shell(&db, Place::Agent, side.clone(), None), "", &body, "")
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn b5_a_call_that_ended_in_an_internal_error_shows_as_failed_not_refused() {
        // Ruling B5 (P1A-5): the Agent page shows a third outcome. A call that stopped on an
        // internal error is "Failed · an internal error in Chopmark", in the manner of the two
        // labels there are; a refusal stays "Refused · the agent's answer said why". The calls
        // go through the MCP layer as serve's do, so the page shows what the ring kept.
        let dir = std::env::temp_dir().join(format!("chopmark-unit-b5-{}", crate::util::hex(&crate::util::random_bytes::<6>())));
        std::fs::create_dir_all(&dir).unwrap();
        let config = crate::engine::tests::sample_config("postgresql://r:p@127.0.0.1:1/app?sslmode=disable");
        let adapter = crate::engine::fake::FakeEngine { panics: true, reports: Some(crate::engine::POSTGRESQL), ..Default::default() };
        let service = std::sync::Arc::new(crate::service::ChangeService::new(config, crate::config::Limits::default(), &dir, "http://localhost:7420".into(), crate::engine::AnyEngine::Test(adapter)).unwrap());
        let headers = || crate::mcp::Headers { accept: Some("application/json, text/event-stream".into()), content_type: Some("application/json".into()), ..Default::default() };
        let call = |tool: &str, args: serde_json::Value| serde_json::to_vec(&serde_json::json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": tool, "arguments": args } })).unwrap();
        // describe panics in the adapter (an internal error); status without an id is refused.
        let s = service.clone();
        let body = call("describe", serde_json::json!({}));
        let failed = tokio::spawn(async move { crate::mcp::handle_post(&s, &headers(), &body).await }).await.expect("an answer");
        assert_eq!(failed.body.expect("a body")["result"]["isError"], serde_json::json!(true));
        let refused = crate::mcp::handle_post(&service, &headers(), &call("status", serde_json::json!({}))).await;
        assert_eq!(refused.body.expect("a body")["result"]["content"][0]["text"], serde_json::json!("Give the change id."));
        let snapshot = service.agent.snapshot();
        let now = crate::util::now_ms();
        let side = AgentSide { name: None, connected: true, last_call_ms: None, first_run: false };
        let html = agent_html(&snapshot, &side, now);
        assert_page(&html, "the Agent page with a failed call");
        // Each feed row, as text without its tags.
        let rows: Vec<String> = html
            .split("<div class=\"feed-row\"")
            .skip(1)
            .map(|row| {
                let row = &row[..row.find("</div>").unwrap_or(row.len())];
                let mut text = String::new();
                // The piece starts inside the row's own opening tag.
                let mut in_tag = true;
                for c in row.chars() {
                    match c {
                        '<' => in_tag = true,
                        '>' => in_tag = false,
                        _ if !in_tag => text.push(c),
                        _ => {}
                    }
                }
                text
            })
            .collect();
        assert_eq!(rows.len(), 2, "{rows:?}");
        let describe = rows.iter().find(|r| r.contains("describe")).expect("the describe call's row");
        assert!(describe.contains("Failed · an internal error in Chopmark"), "the failed call's row (ruling B5): {describe}");
        assert!(!describe.contains("Refused"), "a call that failed is not a refusal: {describe}");
        let status = rows.iter().find(|r| r.contains("status")).expect("the status call's row");
        // Ruling U8 of the page states: a refusal Chopmark knows says why, in its own words.
        assert!(status.contains("Refused · no change id was given") && !status.contains("Failed"), "a refusal stays a refusal: {status}");
    }

    #[test]
    fn the_agent_page_says_connected_only_after_a_recent_request_and_never_shows_the_token() {
        let now = crate::util::now_ms();
        let id = "7f3a21b0-0000-4000-8000-000000000001";
        let calls = vec![
            Call { at_ms: now - 2_000, tool: Tool::Propose, ok: true, target: Target::Change { table: "public.things".into(), action: Action::Update, rows: 3, change: id.into() } },
            Call { at_ms: now - 3_000, tool: Tool::Propose, ok: false, target: Target::Nothing },
            Call { at_ms: now - 4_000, tool: Tool::Read, ok: true, target: Target::Rows(3) },
            Call { at_ms: now - 5_000, tool: Tool::Status, ok: true, target: Target::Status { change: id.into(), status: Status::NotApplied } },
            Call { at_ms: now - 6_000, tool: Tool::Describe, ok: true, target: Target::Tables(1) },
        ];
        let name = "<script>x</script>\u{7}";
        let connected = snapshot(Presence::Connected { since_ms: now - 600_000, last_ms: now - 2_000 }, Some(name), calls.clone());
        let side = AgentSide { name: Some(name.into()), connected: true, last_call_ms: None, first_run: false };
        let html = agent_html(&connected, &side, now);
        assert_page(&html, "the Agent page, connected");
        // The name is the client's own word for itself (design section 26.14): MCP over HTTP has
        // no session, so with several clients on one token it is the last one's.
        assert!(html.contains("It cannot write: every change waits in your Inbox until you approve it. The name is the one the agent’s MCP client reported about itself; with several clients on one token, it is the name the last of them reported.</p>"));
        assert!(html.contains("<title>Agent · Chopmark</title>") && html.contains("<a class=\"nav-item\" href=\"./agent\" aria-current=\"page\">"));
        assert!(html.contains("<span class=\"chip ok\">") && html.contains("Connected</span><span>over MCP at <span class=\"mono\">localhost:7440/mcp</span></span>"));
        assert!(!html.contains("<script>x") && html.contains("<h2>&lt;script&gt;x&lt;/script&gt;<span class=\"tok\" data-u=\"U+0007\""), "the name, escaped, with its tokens");
        assert!(html.contains("<span class=\"sa-n\">&lt;script&gt;x&lt;/script&gt;<span class=\"tok\""), "the sidebar's block too");
        assert!(html.contains("<div class=\"fact-l\">Last seen</div><div class=\"fact-v plain\">just now</div>"));
        assert!(html.contains("<table class=\"grid\" aria-label=\"Tools it has\">") && html.contains("Runs a read-only query as <span class=\"mono\"><span class=\"name\">chopmark_reader</span></span>. Up to 1,000 rows."));
        // The feed: time, tool, what it touched, and the outcome; never a value or a reason.
        assert!(html.contains("<div class=\"feed\" role=\"list\" aria-labelledby=\"calH\">"));
        assert!(html.contains("<span class=\"tool\">propose</span><span class=\"x\"><span class=\"name\">public.things</span> · 3 rows → <a class=\"link mono\" href=\"./changes/7f3a21b0-0000-4000-8000-000000000001\">7f3a21b0</a></span>"));
        // A refused call keeps none of the agent's words; the line says where the reason went
        // (walk-through F13).
        assert!(html.contains("data-outcome=\"refused\"><span class=\"t\">") && html.contains("<span class=\"x\"><span class=\"ref\">Refused</span> <span class=\"dim\">· the agent’s answer said why</span></span>"));
        assert!(html.contains("<span class=\"tool\">read</span><span class=\"x\">3 rows</span>"));
        assert!(html.contains("7f3a21b0</a> → not applied</span>"));
        assert!(html.contains("<span class=\"tool\">describe</span><span class=\"x\">1 table</span>"));
        assert_eq!(html.matches("class=\"feed-row\"").count(), 5);
        // How to connect: this install's own command and address; the token is a placeholder.
        assert!(html.contains("<pre tabindex=\"0\" aria-label=\"Command\">npx chopmark init --tables public.t --port 7440 --client claude --replace</pre>"));
        assert!(html.contains("data-copy=\"npx chopmark init --tables public.t --port 7440 --client claude --replace\""), "the copy text is the command shown");
        assert!(html.contains("&quot;url&quot;: <span class=\"str\">&quot;http://localhost:7440/mcp&quot;</span>,"));
        assert!(html.contains("&quot;Authorization&quot;: &quot;Bearer &lt;token&gt;&quot;"));
        assert!(html.contains("data-copy=\"{\n  &quot;mcpServers&quot;: {"), "the copy text is the settings shown");
        assert!(html.contains("Chopmark keeps only a hash of the token, so this page cannot show it."));
        // Heard from: the steps are folded under "Connect another client", a native details
        // element, closed; nothing says the agent is missing.
        let folded = "<section class=\"connect\" aria-labelledby=\"conH\"><details class=\"tech steps-more\"><summary>";
        assert!(html.contains(folded) && html.contains("<span id=\"conH\">Connect another client</span></summary><div class=\"tech-body steps\"><div class=\"step\">"));
        assert!(!html.contains("<details class=\"tech steps-more\" open") && !html.contains("<div class=\"panel steps\">"));
        assert!(!html.contains("Chopmark is not hearing from an agent.") && !html.contains(">Connect an agent<"));
        // Idle: heard since serve started, not in the last two minutes; when it was last heard,
        // and its calls; the steps still folded.
        let idle = snapshot(Presence::Quiet { last_ms: now - 3_600_000 }, Some("claude-code"), calls.clone());
        let side = AgentSide { name: Some("claude-code".into()), connected: false, last_call_ms: Some(now - 3_600_000), first_run: false };
        let html = agent_html(&idle, &side, now);
        assert_page(&html, "the Agent page, idle");
        assert!(html.contains("<span class=\"chip\"><svg class=\"i sm\"") && html.contains("Idle</span><span>last call at ") && html.contains(", 1 h ago</span>"));
        assert!(html.contains(&format!("<span class=\"sa-s\">{}</span>", side.status())) && side.status().starts_with("Idle · last call "), "the sidebar says the same");
        assert!(html.contains("<p class=\"p-sub\">No call in the last 2 minutes. It may be waiting for you, or stopped: MCP keeps no connection open, so Chopmark cannot tell. Your Inbox works either way. The name is the one"));
        assert!(html.contains("<span class=\"sub\">before it went idle</span>"));
        assert!(!html.contains("chip ok") && !html.contains(">Connected<") && !html.contains("Not connected"), "Idle is neither");
        assert!(html.contains(folded) && !html.contains("<div class=\"panel steps\">"), "folded once heard");
        assert!(!html.contains("Chopmark is not hearing from an agent."));
        // Never heard since serve started, nothing proposed: no agent yet, and the steps open.
        let never = snapshot(Presence::Never, None, vec![]);
        let html = agent_html(&never, &AgentSide { name: None, connected: false, last_call_ms: None, first_run: true }, now);
        assert_page(&html, "the Agent page, never heard");
        assert!(html.contains("<h2 class=\"plain\">No agent yet</h2>") && html.contains("no agent has connected since Chopmark started at "));
        assert!(html.contains("<span class=\"sub\">none yet</span></div><p class=\"cfg\">Calls show up here once an agent connects.</p>"));
        assert!(html.contains("<span class=\"sa-n\">No agent yet</span><span class=\"sa-s\">Not connected</span>"));
        assert!(html.contains("Chopmark is not hearing from an agent."));
        assert!(html.contains("<section aria-labelledby=\"conH\"><div class=\"sec-h\"><h3 id=\"conH\">Connect an agent</h3></div><div class=\"panel steps\"><div class=\"step\">"), "open");
        assert!(!html.contains("<details class=\"tech steps-more\"") && !html.contains("The name is the one"), "no name, no sentence about it");
        // Changes exist, but nothing was heard since serve started: "The agent".
        let html = agent_html(&never, &AgentSide { name: None, connected: false, last_call_ms: None, first_run: false }, now);
        assert!(html.contains("<h2 class=\"plain\">The agent</h2>"));
        assert!(html.contains("<div class=\"panel steps\">"), "not heard since serve started: the steps open");
    }

    #[test]
    fn the_steps_lead_with_the_common_case_and_put_init_replace_under_its_own_heading() {
        // Design section 26.14 (the walk-through's F1 and F12): starting the agent first; the
        // other client second; --replace apart, with what it replaces and that serve must be
        // stopped; and commands that wrap rather than hide under the Copy button (style.rs).
        let steps = connect_steps("http://localhost:7440/mcp", &commands(), "h4");
        assert_eq!(steps.matches("<div class=\"step\">").count(), 2);
        assert!(steps.starts_with("<div class=\"panel steps\"><div class=\"step\"><div><h4>Already ran init?</h4><p>Start your agent in this project; it reads <span class=\"mono\">.mcp.json</span>. Chopmark tells it to call <span class=\"mono\">describe</span> first."));
        let redo = &steps[steps.find("<div class=\"redo\">").expect("the --replace part")..];
        assert!(redo.starts_with("<div class=\"redo\"><h4>Lost the token, or setting up again?</h4><p>Run init again with <span class=\"mono\">--replace</span>. It replaces the agent token, both roles’ passwords and grants, and the passphrase, writes the new token into <span class=\"mono\">.mcp.json</span>, and saves Chopmark’s configuration again. Stop serve while it runs: init does not start while serve uses the data directory. Then start serve again and restart your agent, so it uses the new token.</p><div class=\"code\"><pre tabindex=\"0\" aria-label=\"Command\">"));
        assert!(!steps[..steps.find("<div class=\"redo\">").unwrap()].contains("--replace"), "no --replace before its own heading");
        assert!(!steps.contains("init asks which tables"), "the tables are named");
        let css = crate::style::CSS;
        assert!(css.contains(".code pre{white-space:pre-wrap;overflow-wrap:anywhere}"), "a command wraps");
    }

    #[test]
    fn a_table_name_that_could_act_on_a_terminal_is_left_out_of_the_command_to_copy() {
        // Audit D1: a table named with ESC [201~ (the end of a bracketed paste), U+202E (right
        // to left) and a carriage return. The command names no table, init asks, and neither
        // what is shown nor what is copied holds the raw characters.
        let evil = "x\u{1b}[201~y\u{202E}z\r";
        let table = |schema: &str, name: &str| crate::catalog::TableSettings { schema: schema.into(), name: name.into(), actions: None, sequences: vec![] };
        let config = |tables: Vec<crate::catalog::TableSettings>| crate::config::Config {
            version: 1,
            engine: None,
            created_at: String::new(),
            database: db(),
            reader_url: String::new(),
            writer_url: String::new(),
            roles: crate::config::Roles { reader: "chopmark_reader".into(), writer: "chopmark_writer".into(), host: None },
            tables,
            port: 7440,
            token_sha256: String::new(),
            passphrase: serde_json::from_value(serde_json::json!({ "algorithm": "scrypt", "N": 2, "r": 1, "p": 1, "keyLength": 32, "salt": "", "hash": "" })).unwrap(),
            approver_label: "local".into(),
            retention_days: 30,
            limits: None,
            lock_secret: None,
            operator: None,
            marker_sealed: false,
            marker_lost_at: None,
        };
        let program = crate::term::Program { command: "npx chopmark".into(), name: "npx chopmark".into() };
        let dir = std::path::Path::new("/p/.chopmark");
        let cwd = std::path::Path::new("/p");
        // A plain name is named, and nothing more is said.
        let fine = crate::init_common::setup_commands(&program, dir, cwd, &config(vec![table("public", "things")]), 7440);
        assert_eq!(fine.connect, "npx chopmark init --tables public.things --port 7440 --client claude --replace");
        assert!(!fine.asks_tables);
        // One evil name among plain ones: no --tables at all.
        let bad = crate::init_common::setup_commands(&program, dir, cwd, &config(vec![table("public", "things"), table("public", evil)]), 7440);
        assert_eq!(bad.connect, "npx chopmark init --port 7440 --client claude --replace");
        assert!(bad.asks_tables);
        for (schema, name) in [("s\u{202E}", "t"), ("public", "p\u{430}ypal"), ("public", "a\u{200B}b")] {
            let c = crate::init_common::setup_commands(&program, dir, cwd, &config(vec![table(schema, name)]), 7440);
            assert!(!c.connect.contains("--tables") && c.asks_tables, "{schema}.{name}: {}", c.connect);
        }
        // The page: the command shown and copied as one text, and the sentence near it.
        let steps = connect_steps("http://localhost:7440/mcp", &bad, "h4");
        for page in [steps.clone(), first_run_split(&shell(&db(), Place::Inbox, AgentSide::default(), None), "http://localhost:7440/mcp", &bad)] {
            let pre = &page[page.find("aria-label=\"Command\">").unwrap()..];
            let pre = &pre[..pre.find("</pre>").unwrap()];
            assert_eq!(pre, "aria-label=\"Command\">npx chopmark init --port 7440 --client claude --replace");
            assert!(page.contains("data-copy=\"npx chopmark init --port 7440 --client claude --replace\""));
            assert!(page.contains("<p>Because a table’s name holds a character this command cannot carry, it does not name the tables: init asks which tables to give Chopmark.</p>"));
            for raw in ['\u{1b}', '\u{202E}', '\r'] {
                assert!(!page.contains(raw), "{:?} raw on the page", raw);
            }
            assert!(!page.contains("&#13;"), "a carriage return the browser would turn back into one");
        }
        // Whatever else reaches a command (a folder's name, the program's words) is written
        // with text tokens, the same in the block and on the clipboard.
        let odd = Commands { connect: "npx chopmark init --dir 'a\u{202E}b\u{1b}' --client claude --replace".into(), ..commands() };
        let page = connect_steps("http://localhost:7440/mcp", &odd, "h4");
        let text = "npx chopmark init --dir &#39;a&lt;U+202E&gt;b&lt;U+001B&gt;&#39; --client claude --replace";
        assert!(page.contains(&format!("aria-label=\"Command\">{text}</pre>")) && page.contains(&format!("data-copy=\"{text}\"")), "{page}");
        assert!(!page.contains('\u{202E}') && !page.contains('\u{1b}'));
    }

    #[test]
    fn the_first_run_says_how_to_connect_an_agent_with_this_installs_commands() {
        let db = db();
        let now = crate::util::now_ms();
        let side = AgentSide { name: None, connected: false, last_call_ms: None, first_run: true };
        let sh = shell(&db, Place::Inbox, side, Some(healthy(now)));
        let cmds = commands();
        let view = first_run_split(&sh, "http://localhost:7440/mcp", &cmds);
        let html = app_page("Inbox, getting started", &sh, "", &view, "");
        assert_page(&html, "the first run");
        assert!(html.contains("<h1 id=\"listH\" tabindex=\"-1\">Inbox</h1><span class=\"sub\" id=\"waitSub\">nothing yet</span>"));
        assert!(html.contains("<div class=\"list\" id=\"list\" data-list=\"inbox\" aria-labelledby=\"listH\"><p class=\"list-empty\">No changes yet.</p></div>"));
        assert!(html.contains("<section class=\"detail-pane\" id=\"detail\" aria-labelledby=\"dTitle\" data-first-run=\"true\">"));
        assert!(html.contains("<div class=\"d-meta\" id=\"firstDb\">") && html.contains("No agent connected</span><span><span class=\"mono\"><span class=\"v\">app</span></span> is connected</span>"));
        assert!(html.contains("<h2 id=\"dTitle\" tabindex=\"-1\">Connect an agent to start</h2>"));
        assert!(html.contains("<span class=\"js-only\"> This page updates when the agent connects.</span><span class=\"nojs-only\"> Reload this page after the agent connects.</span>"));
        // The same steps as the Agent page, open: two steps, then --replace under its own heading.
        // Under the page's h2, the steps' headings are h3 (accessibility review, at risk 9).
        assert!(html.contains("<div class=\"panel steps\"><div class=\"step\"><div><h3>Already ran init?</h3>"));
        assert_eq!(html.matches("<div class=\"step\">").count(), 2);
        assert_eq!(html.matches("<div class=\"redo\"><h3>Lost the token, or setting up again?</h3>").count(), 1);
        assert!(!html.contains("<h4"), "no heading level skipped");
        // On a phone the steps show in the Inbox, under the list (ruling; walk-through B2).
        assert!(html.contains("<div class=\"split first-run\" id=\"split\">"));
        assert!(html.contains("</p></div><div id=\"toasts\" class=\"toasts\"></div></section>"), "the toasts' place, right after the list");
        assert_eq!(html.matches("data-copy=").count(), 2, "the command and the settings");
        assert!(html.contains("<form class=\"lock ph-lock\""), "Lock in the Inbox header on a phone");
    }
}
