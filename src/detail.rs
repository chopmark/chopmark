// One change in the detail pane, and the decision bar under it (design section 26.6): the
// status chip and when it was proposed; the title; Chopmark's own summary; the outcome (a
// banner, or the receipt with the stamp); the agent's reason; four facts; the flagged values;
// the rows in red and green with grey unchanged cells; the Timeline; Technical details. In the
// Inbox the decision bar holds one mode at a time, chosen by a link (?decide=approve or
// ?decide=reject), so a page never has more than one passphrase field and Enter does what the
// visible button says. History shows records and has no bar.

use crate::app::{TryError, icon, seal};
use crate::engine::words::words_for;
use crate::flags::{Flag, Kind, Place, flags};
use crate::model::{Action, Status};
use crate::page::{
    code_markup, cut_value, esc, fold_point, mixed_note, mixed_words, plain_tokens, plain_value, prose_markup, shown_markup, text_markup, thousands, unseen_note,
    unseen_words, value_markup, value_notes,
};
use crate::model::Cell;
use crate::view::{CellView, ChangeView, StaleCellView, StaleRowView};
use std::collections::HashMap;

/// Rows on one page of the rows table.
pub const ROWS_PAGE: usize = 50;
/// A value longer than this many characters, or with a line break, is shown stacked: before
/// above after (design section 24.15, M1).
pub const ONE_LINE: usize = 32;
/// More columns than this and the table is as wide as its content and scrolls sideways.
const WIDE: usize = 6;
/// A change that shows more columns than this shows only the changed columns and the key at
/// first (design section 26.14): the mock turns "Changed columns only" on for a table too wide
/// for its pane, and the server cannot see widths.
pub const ONLY_CHANGED_OVER: usize = 8;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Mode {
    Approve,
    Reject,
    /// A person closes a change Chopmark cannot decide (ruling R1 of the owner's decisions), with
    /// what they recorded: `?decide=written`, `not-written` or `dismiss`.
    Close(crate::model::Recorded),
}

impl Mode {
    pub fn as_str(self) -> &'static str {
        match self {
            Mode::Approve => "approve",
            Mode::Reject => "reject",
            Mode::Close(recorded) => recorded.form_word(),
        }
    }
}

/// What the address asked for: the bar's mode, the page of rows, changed columns only.
/// Anything else in the query is ignored.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Asked {
    pub mode: Option<Mode>,
    pub page: usize,
    /// `cols=changed`: "Changed columns only" asked for.
    pub only_changed: bool,
    /// `cols=all`: every column asked for, where the default would hide some.
    pub all_cols: bool,
    /// The change was decided while the person was reading it (`elsewhere=1`, the script's
    /// live Inbox, or a decision that arrived after another).
    pub elsewhere: bool,
    /// Only the list is wanted (`pane=list`, the script's live Inbox): no change is read.
    pub list_only: bool,
}

impl Asked {
    pub fn from_query(query: &HashMap<String, String>) -> Asked {
        Asked {
            mode: match query.get("decide").map(String::as_str) {
                Some("approve") => Some(Mode::Approve),
                Some("reject") => Some(Mode::Reject),
                Some(word) => crate::model::Recorded::from_form_word(word).map(Mode::Close),
                None => None,
            },
            page: query.get("page").and_then(|p| p.parse::<usize>().ok()).filter(|p| *p >= 1 && *p <= 100_000).unwrap_or(1),
            only_changed: query.get("cols").is_some_and(|c| c == "changed"),
            all_cols: query.get("cols").is_some_and(|c| c == "all"),
            elsewhere: query.get("elsewhere").is_some_and(|c| c == "1"),
            list_only: query.get("pane").is_some_and(|c| c == "list"),
        }
    }
}

/// What went wrong with a decision that was sent.
#[derive(Clone, Debug, PartialEq)]
pub enum BarError {
    /// A wrong passphrase or too many: in the bar, in the label's place.
    Try(TryError),
    /// A message to the agent that is too long: under the message box.
    Message(String),
    /// The change was already decided, or changed under the page: a banner at the top.
    Top(String),
    /// Nothing was decided: deciding is off (ruling U2 of the page states). True while serve
    /// refuses the database's sessions, false while the database does not answer. A banner at
    /// the top, in the warning colour, as the bar that says deciding is off.
    Off(bool),
}

/// What a change's pane needs besides the change.
pub struct DetailContext<'a> {
    /// Leads from the page's address back to the session's root.
    pub root: &'a str,
    pub csrf: &'a str,
    pub now_ms: i64,
    pub retention_days: u64,
    pub recovery_interval_ms: u64,
    pub asked: Asked,
    pub error: Option<BarError>,
    /// The message to the agent, kept when a reject comes back with an error.
    pub message: String,
    /// History shows records: no decision bar.
    pub in_history: bool,
    /// The list's own query, kept on every link of the pane ("" or "?in=history..."), escaped.
    pub list_query: String,
    /// "2 of 9" in the list beside it.
    pub position: Option<(usize, usize)>,
    pub prev: Option<String>,
    pub next: Option<String>,
    /// The person decided this change a moment ago in this session: the bar may move on.
    pub fresh: bool,
    /// After a decision, the change "Next change" opens: the next one waiting.
    pub next_waiting: Option<String>,
    /// Whether the database answered its last health check (design section 26.12).
    pub reachable: bool,
    /// The database answered, and serve refuses its sessions until it is started again (ruling
    /// F1 of round P3): what serve's log said.
    pub refused: Option<String>,
    /// How long apply waits for a row lock, for the words of a change the lock stopped.
    pub lock_timeout_ms: u64,
    /// When the person dismissed it from the Inbox, from the record.
    pub dismissed: Option<String>,
    /// About how many rows the table held when the change was proposed, from the record.
    pub rows_estimate: Option<i64>,
    /// The agent's name from the record, when it gave one (design section 26.13).
    pub agent_name: Option<String>,
}

impl DetailContext<'_> {
    /// A change's address in this list, with more of the query.
    fn href(&self, id: &str, more: &[String]) -> String {
        let mut q = self.list_query.clone();
        for m in more {
            q.push_str(if q.is_empty() { "?" } else { "&amp;" });
            q.push_str(m);
        }
        format!("{}changes/{}{q}", esc(self.root), esc(id))
    }

    /// This change's address in another mode of the bar, keeping the rows' page and columns.
    /// `cols`: Some(true) for `cols=changed`, Some(false) for `cols=all`, None for the default.
    fn here(&self, id: &str, mode: Option<Mode>, page: usize, cols: Option<bool>) -> String {
        let mut more = Vec::new();
        if let Some(m) = mode {
            more.push(format!("decide={}", m.as_str()));
        }
        if page > 1 {
            more.push(format!("page={page}"));
        }
        match cols {
            Some(true) => more.push("cols=changed".to_string()),
            Some(false) => more.push("cols=all".to_string()),
            None => {}
        }
        self.href(id, &more)
    }

    /// What an address keeps of the columns shown: nothing when they are the default.
    fn cols(&self, view: &ChangeView) -> Option<bool> {
        let (on, default) = columns_shown(view, self);
        (on != default).then_some(on)
    }
}

/// Whether "Changed columns only" is on for this page, and whether on is the default for this
/// change (more than ONLY_CHANGED_OVER columns).
fn columns_shown(view: &ChangeView, cx: &DetailContext) -> (bool, bool) {
    let default = view.action == Action::Update && view.columns.len() > ONLY_CHANGED_OVER;
    let on = view.action == Action::Update && (cx.asked.only_changed || (default && !cx.asked.all_cols));
    (on, default)
}

/// The agent as Chopmark names it, Chopmark's own word first and the name in the code face
/// (design section 26.14, C2): "Agent `claude-code`", or "The agent" when its client gave no
/// name. A client that calls itself "Chopmark" or "You" still reads as an agent. `start`: at
/// the start of a sentence.
pub fn agent_words(name: Option<&str>, start: bool) -> String {
    match name.filter(|n| !n.is_empty()) {
        Some(n) => format!("{} <span class=\"mono an\">{}</span>", if start { "Agent" } else { "agent" }, crate::agent::name_markup(n)),
        None => (if start { "The agent" } else { "the agent" }).to_string(),
    }
}

fn plural(n: usize, one: &str, many: &str) -> String {
    format!("{} {}", thousands(n), if n == 1 { one } else { many })
}

fn is_number(type_name: &str) -> bool {
    ["smallint", "integer", "bigint", "numeric", "real", "double precision", "money", "oid", "int2", "int4", "int8", "float"].iter().any(|t| type_name.starts_with(t))
}

fn long_value(value: &Cell) -> bool {
    value.as_deref().is_some_and(|t| t.contains('\n') || t.chars().count() > ONE_LINE)
}

fn value(cell: &Option<Cell>) -> Cell {
    cell.clone().flatten()
}

pub fn short(id: &str) -> String {
    id.chars().take(8).collect()
}

/// A column's name as the page shows it, in a name element.
/// A name as the page shows it (`page_name`), in code type: the markup of a column's name in a
/// plain line (ruling R57 of the owner's decisions).
pub fn code_name(shown: &str) -> String {
    format!("<span class=\"mono\">{}</span>", shown_markup(shown))
}

fn column_name(view: &ChangeView, i: usize) -> String {
    shown_markup(&(words_for(view.engine.as_deref()).page_name)(view.columns.get(i).map(|c| c.0.as_str()).unwrap_or("")))
}

/// A column's name as plain text, for a screen reader's sentence or an attribute (escaped),
/// with text tokens for what cannot be seen (design section 26.14).
fn column_text(view: &ChangeView, i: usize) -> String {
    esc(&plain_tokens(&(words_for(view.engine.as_deref()).page_name)(view.columns.get(i).map(|c| c.0.as_str()).unwrap_or(""))))
}

/// The places of the key's columns.
fn key_columns(view: &ChangeView) -> Vec<usize> {
    view.primary_key.iter().filter_map(|k| view.columns.iter().position(|c| &c.0 == k)).collect()
}

/// "Update 3 rows in public.customers", with the table as a name element.
pub fn title_markup(view: &ChangeView) -> String {
    let (verb, prep) = match view.action {
        Action::Update => ("Update", "in"),
        Action::Insert => ("Insert", "into"),
        Action::Delete => ("Delete", "from"),
    };
    // The table's name breaks after "." and "_" when it wraps (craft S13).
    format!("{verb} {} {prep} <span class=\"mono\">{}</span>", plural(view.counts.rows, "row", "rows"), crate::page::with_breaks(&shown_markup(&view.table)))
}

/// The same as text, for the page's title, the live region and the copied receipt: the table
/// with text tokens for what cannot be seen there (design section 26.14).
pub fn title_text(view: &ChangeView) -> String {
    let (verb, prep) = match view.action {
        Action::Update => ("Update", "in"),
        Action::Insert => ("Insert", "into"),
        Action::Delete => ("Delete", "from"),
    };
    format!("{verb} {} {prep} {}", plural(view.counts.rows, "row", "rows"), plain_tokens(&view.table))
}

// ---- notes on a cell (unchanged from the sheet of design section 24) ----------------------

/// The values of a cell that a note about them is about: after, then before.
fn texts_of(cell: &CellView) -> Vec<&str> {
    [&cell.after, &cell.before].into_iter().filter_map(|v| v.as_ref().and_then(|c| c.as_deref())).collect()
}

/// The sentence on a time the database filled, in the tense of the status.
fn time_words(status: Status) -> &'static str {
    match status {
        Status::Pending => "Not asked: the database set it when the change was proposed. Approving stores this same text, not the time of approval.",
        Status::Applied => "Not asked: the database set it when the change was proposed. Chopmark stored this same text, not the time of approval.",
        _ => "Not asked: the database set it when the change was proposed. The change holds this same text, not the time of approval.",
    }
}

/// The page's own words for a database whose sessions start in another time zone.
fn zone_words(zone: &str) -> String {
    format!(
        "Sessions of this database start in the time zone <code>{}</code>, so the application's own rows may hold local time there. The agent can give the column a value instead.",
        text_markup(zone)
    )
}

/// The note on one flag of a cell, with the data attribute the record's kind of flag has.
fn cell_note(view: &ChangeView, cell: &CellView, kind: &Kind) -> String {
    let status = view.status;
    match kind {
        Kind::Unseen(chars, side) => unseen_note(chars, *side),
        Kind::Mixed(chars, side) => mixed_note(&texts_of(cell), chars, *side),
        Kind::Asked { asked, stored } => format!(
            "<span class=\"note flag\" data-asked=\"true\">Asked for {}. The database stores {}.</span>",
            code_markup(asked, ""),
            code_markup(stored, "")
        ),
        // A column the database sets by itself whenever the row changes (plan 6.12).
        Kind::ByDatabase if cell.auto.is_some() => format!("<span class=\"note flag\" data-database=\"true\" data-auto=\"true\">{}</span>", cell.auto.unwrap_or_default()),
        Kind::ByDatabase => "<span class=\"note flag\" data-database=\"true\">Not asked: changed by the database.</span>".into(),
        Kind::Becomes("null") => "<span class=\"note flag\" data-becomes=\"null\">Becomes <b>null</b>: the current value is removed and nothing replaces it.</span>".into(),
        Kind::Becomes(_) => "<span class=\"note flag\" data-becomes=\"empty\">Becomes <b>empty text</b>: a value with no characters. It is not missing; it is blank.</span>".into(),
        Kind::EdgeSpace(where_) => crate::page::edge_space_note(where_),
        Kind::Time => {
            let mut note = format!("<span class=\"note flag\" data-filled=\"time\">{}</span>", time_words(status));
            if cell.utc.is_some() {
                note.push_str(" <span class=\"note\" data-utc=\"true\">The time is in UTC: the column has no time zone.</span>");
            }
            note
        }
        Kind::Zone(zone) => format!("<span class=\"note flag\" data-zone=\"warning\">{}</span>", zone_words(zone)),
        Kind::Undo(_) => String::new(),
    }
}

/// The bold lead of a flag on this change. Ruling U7 of the page states: on MySQL a column MySQL
/// sets itself has one lead, in an update (ON UPDATE) and in an insert (its default time).
fn lead_of(view: &ChangeView, flag: &Flag) -> &'static str {
    let mysql = view.engine.as_deref() == Some(crate::engine::MYSQL);
    let auto = |row: usize, col: usize| view.rows.get(row).and_then(|r| r.changed.iter().chain(r.untouched.iter()).find(|c| c.index == col)).is_some_and(|c| c.auto.is_some());
    match (&flag.kind, &flag.place) {
        (Kind::Time, _) if mysql => SET_BY_MYSQL,
        (Kind::ByDatabase, Place::Cell { row, col }) if mysql && auto(*row, *col) => SET_BY_MYSQL,
        (kind, _) => flag_lead(kind),
    }
}

/// The lead of a flag on a column MySQL sets itself.
const SET_BY_MYSQL: &str = "Set by MySQL";

/// Where a column's name goes in a sentence the engine words, before its markup takes its place: a
/// character of a private use area, which no word holds and escaping leaves as it is.
const NAME_HERE: &str = "\u{E000}";

/// The bold lead of a flag, as the flagged-values panel says it.
fn flag_lead(kind: &Kind) -> &'static str {
    match kind {
        Kind::Undo(_) => "Cannot be undone",
        Kind::Unseen(..) => "Hidden characters",
        Kind::Mixed(..) => "Mixes alphabets",
        Kind::Asked { .. } => "Stored differently",
        Kind::ByDatabase => "Changed by the database",
        Kind::Becomes(_) => "",
        Kind::EdgeSpace(_) => "White space at an end",
        Kind::Time => "Set by the database",
        Kind::Zone(_) => "Time zone",
    }
}

/// A cell MySQL set itself, not asked by the agent (ruling R3 of the owner's decisions): not a
/// flagged value, and not among the columns that change.
fn set_by_mysql(view: &ChangeView, cell: &CellView) -> bool {
    view.engine.as_deref() == Some(crate::engine::MYSQL) && cell.kind == "database"
}

/// How the database filled a new row's cell, as words: None for a value the agent gave, and
/// for a time, which is a flag (on MySQL, ruling R3: a neutral chip and a plain line).
fn provenance(view: &ChangeView, cell: &CellView) -> Option<&'static str> {
    match (cell.kind, cell.filled) {
        ("database", Some("time")) if view.engine.as_deref() == Some(crate::engine::MYSQL) => Some("time when proposed"),
        ("database", Some("time")) | (_, None) => None,
        ("database", Some("sequence")) => Some(cell.sequence_source),
        ("database", Some("default")) => Some("column default"),
        ("database", Some("uuid")) => Some("random uuid"),
        ("database", Some("generated")) => Some("generated"),
        ("database", Some(_)) => Some("no default, null"),
        _ => None,
    }
}

// ---- the rows that had changed (design sections 24.13, M3, and 24.15, M2) --------------

fn stale_entry(view: &ChangeView, r: usize) -> Option<&StaleRowView> {
    view.stale.as_ref().and_then(|s| s.rows.iter().find(|e| e.row == r))
}

/// A value in the sentence on a changed cell, cut when long (never in a part drawn marked).
fn since_value(value: &Cell, chars: Option<usize>) -> String {
    match (value, chars) {
        (Some(t), Some(n)) => {
            format!("<code>{}<span class=\"ell\" aria-hidden=\"true\">…</span></code><span class=\"len\">{} characters</span>", text_markup(t), thousands(n))
        }
        _ => cut_value(value, "", false),
    }
}

/// "Now 37, was 40 when proposed", under a cell that changed behind the change's back.
fn since_line(view: &ChangeView, entry: &StaleRowView, cell: &StaleCellView) -> String {
    let more = if entry.more_cells > 0 && entry.cells.last().is_some_and(|last| last.index == cell.index) {
        format!(" <span class=\"note flag\" data-changed=\"more\">{} of this row had changed too.</span>", plural(entry.more_cells, "more cell", "more cells"))
    } else {
        String::new()
    };
    format!(
        "<div class=\"dv-now\">{}<span class=\"note flag\" data-changed=\"since\"><span class=\"vh\">{} changed since: </span>Now {}, was {} when proposed</span>{more}</div>",
        icon::WARN_SM,
        column_text(view, cell.index),
        since_value(&cell.now, cell.now_chars),
        since_value(&cell.was, None)
    )
}

const GONE_WORDS: &str = "This row no longer exists, or its key changed.";

// ---- the rows table -----------------------------------------------------------------------

struct Table<'a> {
    view: &'a ChangeView,
    kinds: &'a HashMap<(usize, usize), Vec<Kind>>,
    /// Each row's cells by column, made once: the first changed cell of a column, else its
    /// first untouched one, as a search of `changed` then `untouched` finds it (ruling G2: the
    /// work grows with the cells, not with columns times cells).
    at: Vec<Vec<Option<(&'a CellView, bool)>>>,
    /// The column a phone's card shows beside the key, as a label: the first one the change
    /// leaves as it is.
    label: Option<usize>,
    /// The columns "Changed columns only" hides: no row changes them, nothing in them changed
    /// behind the change's back, they are not a key, and their name is not flagged.
    quiet: Vec<usize>,
    /// `quiet` by column, for lookups.
    is_quiet: Vec<bool>,
}

impl<'a> Table<'a> {
    fn quiet_at(&self, c: usize) -> bool {
        self.is_quiet.get(c).copied().unwrap_or(false)
    }

    fn kinds_of(&self, r: usize, c: usize) -> &[Kind] {
        self.kinds.get(&(r, c)).map(Vec::as_slice).unwrap_or(&[])
    }

    /// The cell of row `r` in column `c`, changed or not.
    fn cell(&self, r: usize, c: usize) -> Option<&CellView> {
        self.at.get(r).and_then(|row| row.get(c).copied().flatten()).map(|(cell, _)| cell)
    }

    fn changed(&self, r: usize, c: usize) -> bool {
        self.at.get(r).and_then(|row| row.get(c).copied().flatten()).is_some_and(|(_, changed)| changed)
    }

    /// The cells of every row by column (see `at`).
    fn cells_by_column(view: &'a ChangeView) -> Vec<Vec<Option<(&'a CellView, bool)>>> {
        view.rows
            .iter()
            .map(|row| {
                let mut at: Vec<Option<(&CellView, bool)>> = vec![None; view.columns.len()];
                for (cell, changed) in row.changed.iter().map(|c| (c, true)).chain(row.untouched.iter().map(|c| (c, false))) {
                    if cell.index >= at.len() {
                        at.resize(cell.index + 1, None);
                    }
                    if at[cell.index].is_none() {
                        at[cell.index] = Some((cell, changed));
                    }
                }
                at
            })
            .collect()
    }

    /// The value a cell shows when it is not a change: after for a new row, before otherwise.
    fn shown_value(&self, cell: &CellView) -> Cell {
        match self.view.action {
            Action::Insert => value(&cell.after),
            _ => value(&cell.before),
        }
    }

    /// The phone's label for a cell, hidden on wider screens (the header names it there).
    fn label(&self, c: usize) -> String {
        format!("<span class=\"cn\" aria-hidden=\"true\">{}</span>", column_name(self.view, c))
    }

    /// An update's changed cell: inline when both sides are short, stacked when either is
    /// long, in two boxes when either is folded.
    fn update_cell(&self, r: usize, cell: &CellView, stale: Option<(&StaleRowView, &StaleCellView)>) -> String {
        let (classes, inner) = self.update_parts(r, cell, stale);
        format!(
            "<td class=\"{}\" data-col=\"{}\" data-kind=\"{}\" id=\"c-{r}-{}\" tabindex=\"-1\">{}{inner}</td>",
            classes.join(" "),
            esc(&cell.name),
            cell.kind,
            cell.index,
            self.label(cell.index)
        )
    }

    /// The classes and the inside of an update's changed cell, the row's key included (design
    /// section 26.14, C1: a changed key shows before and after like any changed cell).
    fn update_parts(&self, r: usize, cell: &CellView, stale: Option<(&StaleRowView, &StaleCellView)>) -> (Vec<&'static str>, String) {
        let (b, a) = (value(&cell.before), value(&cell.after));
        let kinds = self.kinds_of(r, cell.index);
        let whole = !kinds.is_empty();
        let name = column_text(self.view, cell.index);
        // A value over the fold length is shown in two boxes, Before and After, each with its
        // length, whether it is folded or shown whole because something in it is flagged
        // (design section 26.14, craft S14).
        let over = |v: &Cell| v.as_deref().is_some_and(|t| t.chars().count() > crate::page::FOLD_AT);
        let folded = (!whole && (b.as_deref().and_then(fold_point).is_some() || a.as_deref().and_then(fold_point).is_some())) || over(&b) || over(&a);
        let mut classes = vec!["c-chg"];
        if !kinds.is_empty() {
            classes.push("flag");
        }
        if stale.is_some() {
            classes.push("c-stale");
        }
        if is_number(&cell.type_name) {
            classes.push("r");
        }
        let inner = if folded {
            classes.push("long");
            // Two values the same for their first FOLD_AT characters would fold into boxes that
            // look the same: each box says where they first differ, with the text around it
            // (design section 26.14, C8). The whole of each value stays in its disclosure.
            let differ = first_difference(&b, &a).filter(|at| *at >= crate::page::FOLD_AT);
            let box_ = |side: &str, sign: &str, class: &str, v: &Cell, code: &str| {
                let len = v.as_deref().map(|t| format!("<span class=\"len\">· {}</span>", plural(t.chars().count(), "character", "characters"))).unwrap_or_default();
                let at = differ.map(|at| difference_line(v, at)).unwrap_or_default();
                format!(
                    "<div class=\"lv {class}\" role=\"group\" aria-label=\"{side}\"><div class=\"lv-h\"><span class=\"sg\" aria-hidden=\"true\">{sign}</span>{side}{len}</div><div class=\"lv-t\"><span class=\"vh\">{name}, {lower}: </span>{}</div>{at}</div>",
                    value_markup(v, code, whole),
                    lower = side.to_lowercase()
                )
            };
            format!("{}{}", box_("Before", "−", "lv-old", &b, "b"), box_("After", "+", "lv-new", &a, "a"))
        } else if long_value(&b) || long_value(&a) {
            format!(
                "<div class=\"cv-pair stacked\"><div class=\"dv dv-old\"><span class=\"sg\" aria-hidden=\"true\">−</span><span class=\"vh\">{name}: was </span><span class=\"del\">{}</span></div><div class=\"dv dv-new\"><span class=\"sg\" aria-hidden=\"true\">+</span><span class=\"vh\">, now </span><span class=\"ins\">{}</span></div></div>",
                value_markup(&b, "b", whole),
                value_markup(&a, "a", whole)
            )
        } else {
            format!(
                "<div class=\"dv-inline\"><span class=\"vh\">{name}: was </span><span class=\"del\">{}</span><span class=\"arr\" aria-hidden=\"true\">→</span><span class=\"vh\">, now </span><span class=\"ins\">{}</span></div>",
                code_markup(&b, "b"),
                code_markup(&a, "a")
            )
        };
        let since = stale.map(|(e, s)| since_line(self.view, e, s)).unwrap_or_default();
        (classes, format!("{inner}{}{since}", look_alike_said(kinds)))
    }

    /// A new row's cell, or a deleted row's: one value, with how the database filled it.
    fn one_side_cell(&self, r: usize, cell: &CellView) -> String {
        let v = self.shown_value(cell);
        let kinds = self.kinds_of(r, cell.index);
        let mut classes = Vec::new();
        if !kinds.is_empty() {
            classes.push("flag");
        }
        if is_number(&cell.type_name) {
            classes.push("r");
        }
        let shown = value_markup(&v, "", !kinds.is_empty());
        let shown = if long_value(&v) { format!("<span class=\"cv-b\">{shown}</span>") } else { shown };
        let filled = provenance(self.view, cell).map(|w| format!(" <span class=\"pv\">{w}</span>")).unwrap_or_default();
        let filled = format!("{filled}{}", look_alike_said(kinds));
        format!(
            "<td class=\"{}\" data-col=\"{}\" data-kind=\"{}\" id=\"c-{r}-{}\" tabindex=\"-1\">{}{shown}{filled}</td>",
            classes.join(" "),
            esc(&cell.name),
            cell.kind,
            cell.index,
            self.label(cell.index)
        )
    }

    /// A cell the change leaves as it is: grey, and hidden by "Changed columns only" when its
    /// whole column is quiet (`qc`).
    fn unchanged_cell(&self, cell: &CellView, stale: Option<(&StaleRowView, &StaleCellView)>, r: usize) -> String {
        let v = self.shown_value(cell);
        let shown = value_markup(&v, "", false);
        let shown = if long_value(&v) { format!("<span class=\"cv-b\">{shown}</span>") } else { shown };
        let mut classes = vec!["u"];
        if self.label == Some(cell.index) {
            classes.push("lbl");
        }
        if self.quiet_at(cell.index) {
            classes.push("qc");
        }
        if is_number(&cell.type_name) {
            classes.push("r");
        }
        let (since, id) = match stale {
            Some((e, s)) => {
                classes.push("c-stale");
                (since_line(self.view, e, s), format!(" id=\"c-{r}-{}\" tabindex=\"-1\"", cell.index))
            }
            None => (String::new(), String::new()),
        };
        format!("<td class=\"{}\" data-col=\"{}\" data-kind=\"unchanged\"{id}>{}{shown}{since}</td>", classes.join(" "), esc(&cell.name), self.label(cell.index))
    }
}

/// What a screen reader hears of a look-alike letter in a cell, after the value: "Look-alike
/// letter: а, Cyrillic." (SPEC-NOTES section 6; accessibility review, at risk 8). The mark's
/// title says it to a pointer; this says it in the cell's own text, outside the code element,
/// whose text stays exactly the value.
fn look_alike_said(kinds: &[Kind]) -> String {
    let letters: Vec<String> = kinds
        .iter()
        .filter_map(|k| if let Kind::Mixed(chars, _) = k { Some(chars) } else { None })
        .flatten()
        .map(|c| format!("{}, {}", esc(&c.to_string()), crate::page::script(*c)))
        .collect();
    match letters.len() {
        0 => String::new(),
        1 => format!("<span class=\"vh\">. Look-alike letter: {}.</span>", letters[0]),
        _ => format!("<span class=\"vh\">. Look-alike letters: {}.</span>", letters.join("; ")),
    }
}

/// For each column, how many rows have a changed cell in it for which `which` holds (a row
/// counted once), in one pass over the cells (ruling G2: not columns times rows times cells).
fn rows_changing(view: &ChangeView, which: impl Fn(&CellView) -> bool) -> Vec<usize> {
    let mut counts = vec![0usize; view.columns.len()];
    let mut seen = vec![usize::MAX; view.columns.len()];
    for (r, row) in view.rows.iter().enumerate() {
        for cell in row.changed.iter().filter(|c| which(c)) {
            if cell.index >= counts.len() {
                counts.resize(cell.index + 1, 0);
                seen.resize(cell.index + 1, usize::MAX);
            }
            if seen[cell.index] != r {
                seen[cell.index] = r;
                counts[cell.index] += 1;
            }
        }
    }
    counts
}

/// "80 of the 130 rows are not on this page.", when the rows are paged (design section 26.14,
/// C4): the bar and the rows say it, as the old pages' Decide section did.
fn off_page(view: &ChangeView, cx: &DetailContext) -> Option<String> {
    let n = view.rows.len();
    if n <= ROWS_PAGE {
        return None;
    }
    let pages = n.div_ceil(ROWS_PAGE);
    let page = cx.asked.page.clamp(1, pages);
    let shown = (n - (page - 1) * ROWS_PAGE).min(ROWS_PAGE);
    let not = n - shown;
    Some(format!("{} of the {} {} not on this page.", thousands(not), plural(n, "row", "rows"), if not == 1 { "is" } else { "are" }))
}

/// The place, counting from 0, of the first character where two values differ, when both are
/// text and they differ.
fn first_difference(b: &Cell, a: &Cell) -> Option<usize> {
    let (b, a) = (b.as_deref()?, a.as_deref()?);
    if a == b {
        return None;
    }
    Some(b.chars().zip(a.chars()).take_while(|(x, y)| x == y).count())
}

/// "Differs from character 131: …AAAAX", the text of one value around where it first differs
/// from the other, with its tokens (design section 26.14, C8).
fn difference_line(v: &Cell, at: usize) -> String {
    let Some(t) = v.as_deref() else { return String::new() };
    let chars: Vec<char> = t.chars().collect();
    let from = at.saturating_sub(16);
    let to = (at + 40).min(chars.len());
    let part: String = chars[from.min(chars.len())..to].iter().collect();
    format!(
        "<div class=\"lv-diff\">Differs from character {}: <code>{}{}{}</code></div>",
        thousands(at + 1),
        if from > 0 { "<span class=\"ell\" aria-hidden=\"true\">…</span>" } else { "" },
        text_markup(&part),
        if to < chars.len() { "<span class=\"ell\" aria-hidden=\"true\">…</span>" } else { "" }
    )
}

/// The rows section: the legend, "Changed columns only", one table, and pages of 50 rows.
/// `flagged_cols`: columns whose name is flagged, which "Changed columns only" never hides.
fn rows_section(view: &ChangeView, cx: &DetailContext, kinds: &HashMap<(usize, usize), Vec<Kind>>, flagged_cols: &[usize]) -> String {
    let mut t = Table { view, kinds, at: Table::cells_by_column(view), label: None, quiet: Vec::new(), is_quiet: Vec::new() };
    let n = view.rows.len();
    let pages = n.div_ceil(ROWS_PAGE).max(1);
    let page = cx.asked.page.clamp(1, pages);
    let shown: Vec<usize> = (0..n).skip((page - 1) * ROWS_PAGE).take(ROWS_PAGE).collect();
    let keys = key_columns(view);
    let others: Vec<usize> = (0..view.columns.len()).filter(|c| !keys.contains(c)).collect();
    let order: Vec<usize> = keys.iter().chain(others.iter()).copied().collect();
    let changed_cols: Vec<usize> = (0..view.columns.len()).filter(|c| (0..n).any(|r| t.changed(r, *c))).collect();
    let stale_cols: Vec<usize> = view.stale.as_ref().map(|s| s.rows.iter().flat_map(|e| e.cells.iter().map(|c| c.index)).collect()).unwrap_or_default();
    // A column is hidden by "Changed columns only" when no row changes it, nothing in it
    // changed behind the change's back, and its name is not flagged. Keys always stay, and
    // so does a flagged cell (a key's or a changed cell's, the only cells an update flags).
    // Sets made once, so each column asks in one step (ruling G2).
    let changed_set: std::collections::HashSet<usize> = changed_cols.iter().copied().collect();
    let stale_set: std::collections::HashSet<usize> = stale_cols.iter().copied().collect();
    let flagged_set: std::collections::HashSet<usize> = flagged_cols.iter().copied().collect();
    let key_set: std::collections::HashSet<usize> = keys.iter().copied().collect();
    let quiet = |c: usize| view.action == Action::Update && !key_set.contains(&c) && !changed_set.contains(&c) && !stale_set.contains(&c) && !flagged_set.contains(&c);
    let decided = view.status != Status::Pending;
    t.label = others.iter().copied().find(|c| quiet(*c));
    t.quiet = others.iter().copied().filter(|c| quiet(*c)).collect();
    t.is_quiet = vec![false; view.columns.len()];
    for &c in &t.quiet {
        if c < t.is_quiet.len() {
            t.is_quiet[c] = true;
        }
    }
    let t = t;
    let (only, only_default) = columns_shown(view, cx);

    // The header: each column's name (whole: it wraps, design section 26.14, C9) and type; a
    // new row's column says how the database filled it when every row's was filled the same
    // way.
    let mut head = String::from("<th class=\"g\" scope=\"col\"><span class=\"th-n\">#</span></th>");
    for &c in &order {
        let (name, type_name) = &view.columns[c];
        let mut classes = Vec::new();
        if key_set.contains(&c) {
            classes.push("k");
        }
        if is_number(type_name) {
            classes.push("r");
        }
        if changed_set.contains(&c) && view.action == Action::Update {
            classes.push("hc");
        }
        if quiet(c) {
            classes.push("u");
        }
        if t.quiet_at(c) {
            classes.push("qc");
        }
        let filled: Vec<Option<&str>> = (0..n).filter_map(|r| t.cell(r, c)).map(|cell| provenance(view, cell)).collect();
        let auto = view.action == Action::Update && (0..n).filter_map(|r| t.cell(r, c)).any(|cell| cell.auto.is_some());
        let how = match filled.first() {
            Some(Some(w)) if view.action == Action::Insert && filled.iter().all(|f| f == &Some(*w)) => format!(" · {w}"),
            _ if auto => format!(" · {}", words_for(view.engine.as_deref()).auto_type),
            _ => String::new(),
        };
        let key = if keys.contains(&c) { icon::KEY_SM } else { "" };
        head.push_str(&format!(
            "<th scope=\"col\" class=\"{}\" id=\"h-{c}\" tabindex=\"-1\" data-col=\"{}\" title=\"{}\"><span class=\"th-n\">{key}{}</span><span class=\"ty\">{}{how}</span></th>",
            classes.join(" "),
            esc(name),
            esc(&plain_tokens(&(words_for(view.engine.as_deref()).page_name)(name))),
            column_name(view, c),
            esc(type_name)
        ));
    }

    let mut body = String::new();
    // Ruling R6 of the owner's decisions: the rows a change Chopmark cannot decide names, marked
    // as the rows to look at, with the mark a row that changed first has.
    let look = look_rows(view);
    for &r in &shown {
        let entry = stale_entry(view, r);
        let mut tr = Vec::new();
        let looked = look.contains(&r);
        if looked {
            tr.push("r-stale");
        }
        match view.action {
            Action::Insert => tr.push("r-ins"),
            Action::Delete => tr.push("r-del"),
            Action::Update => {}
        }
        if entry.is_some() {
            tr.push("r-stale");
        }
        if entry.is_some_and(|e| e.gone) {
            tr.push("r-gone");
        }
        let g = match view.action {
            Action::Insert => {
                let word = if view.status == Status::Applied { "inserted row" } else { "new row" };
                format!("<span aria-hidden=\"true\">+</span><span class=\"vh\">{word} {}</span>", r + 1)
            }
            Action::Delete => {
                let word = match view.status {
                    Status::Pending => "row to delete",
                    Status::Applied => "deleted row",
                    _ => "row it would have deleted",
                };
                format!("<span aria-hidden=\"true\">−</span><span class=\"vh\">{word} {}</span>", r + 1)
            }
            Action::Update => (r + 1).to_string(),
        };
        let mut cells = format!("<td class=\"g\">{g}</td>");
        // Ruling R52 of the owner's decisions (Addendum 11): a row to look at says so in its
        // header cell.
        let look_note = if looked { "<span class=\"vh\">, to look at</span>" } else { "" };
        // The first key column heads the row; any other key column follows it.
        for (i, &c) in order.iter().enumerate() {
            let Some(cell) = t.cell(r, c) else {
                cells.push_str(if t.quiet_at(c) { "<td class=\"u qc\" data-kind=\"unchanged\"></td>" } else { "<td class=\"u\" data-kind=\"unchanged\"></td>" });
                continue;
            };
            let stale = entry.and_then(|e| e.cells.iter().find(|s| s.index == c).map(|s| (e, s)));
            if i == 0 && keys.contains(&c) {
                let key_icon = icon::KEY_SM.replace("class=\"i sm\"", "class=\"i sm kk\"");
                if view.action == Action::Update && t.changed(r, c) {
                    // A key the change sets: before and after, like any changed cell, with its
                    // flags and its target (design section 26.14, C1).
                    let (classes, inner) = t.update_parts(r, cell, stale);
                    cells.push_str(&format!(
                        "<th scope=\"row\" class=\"k {}\" data-col=\"{}\" data-kind=\"{}\" id=\"c-{r}-{c}\" tabindex=\"-1\">{key_icon}{inner}{look_note}</th>",
                        classes.join(" "),
                        esc(&cell.name),
                        cell.kind
                    ));
                } else {
                    let v = t.shown_value(cell);
                    let flagged = !t.kinds_of(r, c).is_empty();
                    // A flag on an update's key (design section 26.14, C6) links here, as a new or
                    // a deleted row's key always does.
                    let target = if view.action == Action::Update && !flagged { String::new() } else { format!(" id=\"c-{r}-{c}\" tabindex=\"-1\"") };
                    let flag = if flagged { " flag" } else { "" };
                    let filled = provenance(view, cell).map(|w| format!(" <span class=\"pv\">{w}</span>")).unwrap_or_default();
                    cells.push_str(&format!(
                        "<th scope=\"row\" class=\"k{}{flag}\" data-col=\"{}\"{target}>{key_icon}{}{filled}{look_note}</th>",
                        if is_number(&cell.type_name) { " r" } else { "" },
                        esc(&cell.name),
                        code_markup(&v, "")
                    ));
                }
                if entry.is_some_and(|e| e.gone) {
                    cells.push_str(&format!(
                        "<td class=\"gone-cell\" colspan=\"{}\" id=\"gone-{r}\" tabindex=\"-1\"><span class=\"note flag\" data-changed=\"gone\">{}{GONE_WORDS}</span></td>",
                        order.len() - 1,
                        icon::WARN_SM
                    ));
                    break;
                }
                continue;
            }
            cells.push_str(&match view.action {
                Action::Update if t.changed(r, c) => t.update_cell(r, cell, stale),
                Action::Update => t.unchanged_cell(cell, stale, r),
                _ => t.one_side_cell(r, cell),
            });
        }
        // It can take focus from the banner's links to it (ruling R52).
        let look_attr = if looked { " data-look=\"true\" tabindex=\"-1\"" } else { "" };
        body.push_str(&format!("<tr class=\"{}\" id=\"row-{r}\"{look_attr}>{cells}</tr>", tr.join(" ")));
    }

    let (what, rows_word) = match (view.action, decided) {
        (Action::Update, false) => ("Changed rows", "Changed rows"),
        (Action::Update, true) => ("Rows", "Rows"),
        (Action::Insert, _) => ("New rows", "New rows"),
        (Action::Delete, false) => ("Rows to delete", "Rows to delete"),
        (Action::Delete, true) => ("Rows", "Rows"),
    };
    let _ = what;
    let table_text = esc(&plain_tokens(&view.table));
    let label = if pages > 1 {
        format!("{rows_word} {} to {} of {} in {table_text}", shown.first().map_or(0, |r| r + 1), shown.last().map_or(0, |r| r + 1), n)
    } else {
        format!("{rows_word} in {table_text}")
    };
    let wide = if order.len() > WIDE { " wide" } else { "" };
    let legend = match view.action {
        Action::Update => "<i><span class=\"lg del\"><span>−</span><s>abc</s></span>before</i><i><span class=\"lg ins\"><span>+</span><span>abc</span></span>after</i><i><span class=\"lg keep\">abc</span>unchanged</i>".to_string(),
        Action::Insert => format!("<i><span class=\"lg ins\"><span>+</span><span>abc</span></span>{}</i>", if view.status == Status::Applied { "inserted row" } else { "new row" }),
        Action::Delete => format!(
            "<i><span class=\"lg del\"><span>−</span><s>abc</s></span>{}</i>",
            match view.status {
                Status::Pending => "row to delete",
                Status::Applied => "deleted row",
                _ => "row it would have deleted",
            }
        ),
    };
    // The switch and its line are shown when there is a column to hide. Its link leads to the
    // other state, so it works without the script; the script uses the two addresses below
    // to keep the address bar right, and never rewrites a link.
    let can_hide = view.action == Action::Update && !t.quiet.is_empty();
    let cols_href = |on: bool| cx.here(&view.change_id, cx.asked.mode, page, (on != only_default).then_some(on));
    let toggle = if can_hide {
        format!(
            "<a class=\"toggle\" href=\"{}#rowsH\" role=\"button\" data-act=\"only\" aria-pressed=\"{only}\" data-on=\"{}\" data-off=\"{}\"><span class=\"sw\"></span>Changed columns only</a>",
            cols_href(!only),
            cols_href(true),
            cols_href(false)
        )
    } else {
        String::new()
    };
    // "Showing the 2 changed columns and the key. 7 unchanged columns hidden · Show all", while
    // the columns are hidden (design section 26.14).
    let hidden_line = if can_hide {
        let changed_n = changed_cols.len();
        let chg = if changed_n == 1 { "the changed column".to_string() } else { format!("the {} changed columns", thousands(changed_n)) };
        format!(
            "<p class=\"colnote cols\" id=\"colsLine\"{}>{}<span>Showing {chg} and the key. {} hidden <span class=\"sep\" aria-hidden=\"true\">·</span> <a class=\"link hit\" href=\"{}#rowsH\" data-act=\"only\" data-to=\"all\">Show all</a></span></p>",
            if only { "" } else { " hidden" },
            icon::HIDE,
            plural(t.quiet.len(), "unchanged column", "unchanged columns"),
            cols_href(false)
        )
    } else {
        String::new()
    };
    let off = off_page(view, cx).map(|o| format!("<p class=\"off-page\">{o}</p>")).unwrap_or_default();
    // Every row makes the same change: said once above the rows (design section 24.15, M4).
    let same = same_change(view, &t);
    // A column the database sets by itself whenever the row changes, said once above the
    // rows (plan 6.12): "MySQL sets updated_at on all 3 rows". Ruling R3 of the owner's
    // decisions: on MySQL every column the database sets itself (ON UPDATE, generated, a time it
    // fills on an insert) is one plain line here, not a flagged value, and says that the agent
    // did not ask for it.
    let auto_line: String = {
        let words = words_for(view.engine.as_deref());
        let mysql = view.engine.as_deref() == Some(crate::engine::MYSQL);
        let auto_rows = rows_changing(view, |cell| cell.auto.is_some());
        let set_rows = rows_changing(view, |cell| mysql && cell.kind == "database" && cell.auto.is_none() && view.action == Action::Update);
        let time_rows = rows_changing(view, |cell| mysql && cell.filled == Some("time"));
        let mut said = Vec::new();
        let unasked = if mysql { "; the agent did not ask for it" } else { "" };
        for (c, (name, _)) in view.columns.iter().enumerate() {
            let shown = (words.page_name)(name);
            let rows = auto_rows.get(c).copied().unwrap_or(0);
            if rows > 0 {
                // Ruling U7 of the page states: shown at every width, with its icon, as the phone has it.
                let note = if mysql { format!(" {}", words.auto_page_note) } else { String::new() };
                // Ruling R57 of the owner's decisions: the column's name in code type.
                let summary = esc(&(words.auto_summary)(NAME_HERE, rows)).replacen(NAME_HERE, &code_name(&shown), 1);
                said.push(format!("<p class=\"colnote\" data-auto=\"true\">{}<span>{summary}{unasked}.{}</span></p>", icon::DB, esc(&note)));
            }
            let set = set_rows.get(c).copied().unwrap_or(0);
            if set > 0 && rows == 0 {
                let on = match set {
                    1 => "the row".to_string(),
                    2 => "both rows".to_string(),
                    n => format!("all {n} rows"),
                };
                let on = if set == view.rows.len() || set <= 2 { on } else { plural(set, "row", "rows") };
                said.push(format!("<p class=\"colnote\" data-auto=\"true\">{}<span>MySQL computes {} itself on {on}{unasked}.</span></p>", icon::DB, code_name(&shown)));
            }
            if time_rows.get(c).copied().unwrap_or(0) > 0 {
                let stored = match view.status {
                    Status::Pending => "Approving stores this same text, not the time of approval.",
                    Status::Applied => "Chopmark stored this same text, not the time of approval.",
                    _ => "The change holds this same text, not the time of approval.",
                };
                said.push(format!("<p class=\"colnote\" data-auto=\"true\">{}<span>MySQL set {} when the change was proposed{unasked}. {stored}</span></p>", icon::DB, code_name(&shown)));
            }
        }
        said.concat()
    };
    let phone = match view.action {
        Action::Update => "Each card shows what changes in that row, with its key.",
        Action::Insert => "Each card is one new row.",
        Action::Delete => "Each card is one row.",
    };
    let pager = if pages > 1 {
        let link = |p: usize, inner: &str, label: &str, cur: bool| {
            format!(
                "<a class=\"pg\" href=\"{}#rowsH\" aria-label=\"{label}\"{}>{inner}</a>",
                cx.here(&view.change_id, cx.asked.mode, p, cx.cols(view)),
                if cur { " aria-current=\"page\"" } else { "" }
            )
        };
        let mut items = String::new();
        items.push_str(&if page > 1 { link(page - 1, icon::BACK, "Previous page", false) } else { format!("<span class=\"pg\" aria-hidden=\"true\">{}</span>", icon::BACK) });
        for p in 1..=pages {
            if pages > 9 && p != 1 && p != pages && (p as isize - page as isize).abs() > 2 {
                if p == 2 || p == pages - 1 {
                    items.push_str("<span class=\"pg\" aria-hidden=\"true\">…</span>");
                }
                continue;
            }
            items.push_str(&link(p, &p.to_string(), &format!("Page {p}"), p == page));
        }
        items.push_str(&if page < pages { link(page + 1, icon::RIGHT, "Next page", false) } else { format!("<span class=\"pg\" aria-hidden=\"true\">{}</span>", icon::RIGHT) });
        format!(
            "<nav class=\"pager\" aria-label=\"Pages of rows\"><span>Rows {} to {} of {}</span><span class=\"pages\">{items}</span></nav>",
            shown.first().map_or(0, |r| r + 1),
            shown.last().map_or(0, |r| r + 1),
            thousands(n)
        )
    } else {
        String::new()
    };
    format!(
        "<section class=\"sec\" id=\"rows\" aria-labelledby=\"rowsH\"><div class=\"sec-h\"><h3 id=\"rowsH\" tabindex=\"-1\">Rows</h3><span class=\"legend\" aria-hidden=\"true\">{legend}</span>{toggle}</div>{hidden_line}{same}{auto_line}<p class=\"colnote\">{}<span>{phone}</span></p><div class=\"twrap\"><div class=\"tw{}\" role=\"region\" aria-label=\"{label}, scrolls sideways\" tabindex=\"0\"><table class=\"diff{wide}\" aria-label=\"{label}\"><thead><tr>{head}</tr></thead><tbody>{body}</tbody></table></div></div>{off}{pager}</section>",
        icon::HIDE,
        if only { " only" } else { "" },
    )
}

/// "All 120 rows make the same change.", when every row changes the same columns from the
/// same values to the same values.
fn same_change(view: &ChangeView, t: &Table) -> String {
    if view.action != Action::Update || view.rows.len() < 2 {
        return String::new();
    }
    let sig = |r: usize| view.rows[r].changed.iter().map(|c| (c.index, value(&c.before), value(&c.after))).collect::<Vec<_>>();
    let first = sig(0);
    if first.is_empty() || !(1..view.rows.len()).all(|r| sig(r) == first) {
        return String::new();
    }
    let flagged = (0..view.rows.len()).any(|r| first.iter().any(|(c, _, _)| !t.kinds_of(r, *c).is_empty()));
    let changes: Vec<String> = first
        .iter()
        .map(|(c, b, a)| format!("{} <span class=\"del\">{}</span> <span aria-hidden=\"true\">→</span><span class=\"vh\">to</span> <span class=\"ins\">{}</span>", column_name(view, *c), cut_value(b, "", flagged), cut_value(a, "", flagged)))
        .collect();
    format!(
        "<div class=\"same\">{}<div><b>All {} rows make the same change.</b><p>{}. No other column changes.</p></div></div>",
        icon::OK_CIRCLE,
        thousands(view.rows.len()),
        changes.join(", ")
    )
}

// ---- the parts of the pane ----------------------------------------------------------------

/// Chopmark's own summary under the title: what changes, and that nothing else does.
fn summary(view: &ChangeView, cx: &DetailContext) -> String {
    if let (Some(of), true) = (&view.undo_of, view.kind == "undo") {
        let what = match view.action {
            Action::Update => "puts back the values it changed",
            Action::Delete => "deletes the rows it inserted",
            Action::Insert => "puts back the rows it deleted",
        };
        return format!(
            "<p class=\"d-sub undo-of\">Undo of <a class=\"link\" href=\"{}changes/{}?in=history\">{}</a>: {what}. Nothing else changes.</p>",
            esc(cx.root),
            esc(of),
            esc(&short(of))
        );
    }
    let n = view.rows.len();
    let text = match view.action {
        Action::Insert => format!("Adds {}. Nothing else changes.", plural(n, "new row", "new rows")),
        Action::Delete => format!("Removes {}. Nothing else changes.", plural(n, "row", "rows")),
        Action::Update => {
            // Columns grouped by how many rows change them, the most first. Ruling R3 of the
            // owner's decisions: on MySQL a column the database sets itself is not among them.
            let mut counts: Vec<(usize, usize)> = Vec::new();
            let changing = rows_changing(view, |c| !set_by_mysql(view, c));
            for (c, _) in view.columns.iter().enumerate() {
                let k = changing.get(c).copied().unwrap_or(0);
                if k > 0 {
                    counts.push((c, k));
                }
            }
            let mut groups: Vec<(usize, Vec<usize>)> = Vec::new();
            for (c, k) in counts {
                match groups.iter_mut().find(|g| g.0 == k) {
                    Some(g) => g.1.push(c),
                    None => groups.push((k, vec![c])),
                }
            }
            groups.sort_by(|a, b| b.0.cmp(&a.0));
            let names = |cols: &[usize]| {
                let parts: Vec<String> = cols.iter().map(|c| format!("<b class=\"mono\">{}</b>", column_name(view, *c))).collect();
                match parts.as_slice() {
                    [] => String::new(),
                    [one] => one.clone(),
                    [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
                }
            };
            if n == 1 {
                let all: Vec<usize> = groups.iter().flat_map(|g| g.1.clone()).collect();
                format!("Changes {}. Nothing else changes.", names(&all))
            } else {
                let parts: Vec<String> = groups
                    .iter()
                    .map(|(k, cols)| {
                        let rows = if *k == n {
                            if n == 2 { "both rows".to_string() } else { format!("all {} rows", thousands(n)) }
                        } else {
                            plural(*k, "row", "rows")
                        };
                        let each = if cols.len() > 1 && *k < n { " each" } else { "" };
                        format!("{} on {rows}{each}", names(cols))
                    })
                    .collect();
                format!("Changes {}. Nothing else changes.", parts.join("; "))
            }
        }
    };
    format!("<p class=\"d-sub\">{text}</p>")
}

fn approved_at(view: &ChangeView) -> Option<&str> {
    view.receipt.as_ref().and_then(|r| r.authorisation.as_ref()).map(|a| a.approved_at.as_str())
}

fn decided_at(view: &ChangeView, status: Status) -> Option<&str> {
    view.history.iter().rev().find(|h| h.status == status).map(|h| h.at.as_str())
}

/// When the database committed an applied change, from its own clock, in milliseconds.
fn committed_ms(view: &ChangeView) -> Option<i64> {
    let words = words_for(view.engine.as_deref());
    view.receipt.as_ref().and_then(|r| r.execution.as_ref()).and_then(|e| (words.commit_time_ms)(&e.transaction_time))
}

/// "row 1", "rows 1 and 3": the rows by their number in the table, each a link to where it is.
fn row_links(view: &ChangeView, rows: &[&StaleRowView], cx: &DetailContext) -> String {
    let link = |e: &StaleRowView| {
        let target = if e.gone { format!("#gone-{}", e.row) } else { e.cells.first().map(|c| format!("#c-{}-{}", e.row, c.index)).unwrap_or_else(|| format!("#row-{}", e.row)) };
        let page = e.row / ROWS_PAGE + 1;
        let href = if page == cx.asked.page.max(1) { target } else { format!("{}{target}", cx.here(&view.change_id, cx.asked.mode, page, cx.cols(view))) };
        format!("<a class=\"link\" href=\"{href}\">{}</a>", e.row + 1)
    };
    let links: Vec<String> = rows.iter().map(|e| link(e)).collect();
    let word = if rows.len() == 1 { "Row" } else { "Rows" };
    match links.as_slice() {
        [] => String::new(),
        [one] => format!("{word} {one}"),
        [rest @ .., last] => format!("{word} {} and {last}", rest.join(", ")),
    }
}

/// The message a person can paste into the agent's chat when a change went stale. The rows'
/// keys and the table are written with text tokens for what cannot be seen (design section
/// 26.14, B3): the page shows and Copy puts on the clipboard the same text, and nothing in it
/// is hidden from the person who pastes it.
fn stale_message(view: &ChangeView) -> String {
    let key_words = |r: usize| view.rows.get(r).map(|row| row.key.0.iter().map(|(k, v)| format!("{} {}", plain_tokens(k), plain_tokens(v))).collect::<Vec<_>>().join(", ")).unwrap_or_default();
    let what = match &view.stale {
        Some(s) if !s.rows.is_empty() => {
            let mut parts: Vec<String> = s
                .rows
                .iter()
                .map(|e| if e.gone { format!("row {} was deleted or its key changed", key_words(e.row)) } else { format!("row {} changed", key_words(e.row)) })
                .collect();
            if s.more_rows > 0 {
                parts.push(format!("{} changed too", plural(s.more_rows, "more row", "more rows")));
            }
            match parts.as_slice() {
                [one] => one.clone(),
                [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
                [] => String::new(),
            }
        }
        _ => "a row or the table changed".into(),
    };
    format!("Change {} was not applied. After you proposed it, {what}. Nothing was written. Read the current rows of {} and propose again.", view.change_id, plain_tokens(&view.table))
}

/// A change decided while the person was reading it, or before their own decision arrived
/// (design section 26.12): said once, above the outcome.
fn elsewhere(view: &ChangeView, cx: &DetailContext) -> String {
    if !cx.asked.elsewhere || cx.fresh || view.status == Status::Pending {
        return String::new();
    }
    let at = |s: Status| decided_at(view, s).or(approved_at(view)).map(crate::page::hour_minute).unwrap_or_default();
    let (head, body) = match view.status {
        Status::Rejected => (format!("Rejected elsewhere at {}.", at(Status::Rejected)), "Nothing more to do here. Nothing was written."),
        Status::Applied => (format!("Approved elsewhere at {}.", at(Status::Applied)), "Nothing more to do here. The receipt below is the same one History keeps."),
        _ => (format!("Approved elsewhere at {}.", at(Status::Approved)), "Nothing more to do here. What happened is below."),
    };
    format!("<section class=\"banner info\" aria-labelledby=\"elH\" data-elsewhere=\"true\">{}<div><h3 id=\"elH\">{head}</h3><p>{body}</p></div></section>", icon::OK_CIRCLE)
}

/// A change whose record was changed after it was made (ruling R6-DIGEST-1): said above
/// everything the record holds.
fn record_changed(view: &ChangeView) -> String {
    // Ruling R7-EARLIER-1: said before anyone decides. An approval is still taken, and ends stale.
    if let (Status::Pending, Some(why)) = (view.status, &view.earlier_rules) {
        return format!(
            "<section class=\"banner warn\" aria-labelledby=\"rcH\" data-earlier-rules=\"true\">{}<div><h3 id=\"rcH\">Chopmark never applies this change.</h3><p>{} Nothing was written. Reject the change to close it.</p></div></section>",
            icon::WARN,
            esc(why)
        );
    }
    let Some(said) = view.record_changed else { return String::new() };
    let (head, more) = if view.status == Status::Pending {
        ("This change cannot be approved.", "What stands below is what the record holds now, not what the agent proposed. Reject the change to close it, and ask the agent to propose it again if it is still wanted.")
    } else {
        ("This record was edited.", "Do not take what stands below as what was written. Chopmark does not undo this change.")
    };
    format!("<section class=\"banner warn\" aria-labelledby=\"rcH\" data-record-changed=\"true\">{}<div><h3 id=\"rcH\">{head}</h3><p>{said} {more}</p></div></section>", icon::WARN)
}

/// The outcome of a decided change, above the reason: a banner, or for an applied change the
/// receipt with the stamp.
fn outcome(view: &ChangeView, cx: &DetailContext) -> String {
    let db = format!("<span class=\"mono\"><span class=\"v\">{}</span></span>", text_markup(&view.database_identity.database));
    let banner = |class: &str, svg: &str, head: String, body: String| {
        format!("<section class=\"banner {class}\" aria-labelledby=\"bnH\">{svg}<div><h3 id=\"bnH\">{head}</h3>{body}</div></section>")
    };
    match view.status {
        Status::Pending => String::new(),
        Status::Applied => receipt(view, cx),
        Status::Approved => banner(
            "info",
            icon::CLOCK,
            "Approved. Chopmark is writing it now.".into(),
            format!("<p>Chopmark checks the rows are unchanged, then writes them in one transaction. Reload this page to see the outcome. <a class=\"link\" href=\"{}\">Reload</a></p>", cx.href(&view.change_id, &[])),
        ),
        Status::Rejected => {
            let at = decided_at(view, Status::Rejected).map(|a| crate::page::hour_minute(a)).unwrap_or_default();
            let said = match &view.person_message {
                Some(m) => format!("<p class=\"msg-l\">Your message to the agent:</p><div class=\"msgbox\" data-message=\"true\"><span>{}{}</span></div>", prose_markup(m), value_notes(m)),
                None => "<p data-message=\"true\">You sent no message.</p>".into(),
            };
            banner(
                "bad",
                icon::X_CIRCLE,
                format!("Rejected at {at}. Nothing was written."),
                format!("{said}<p class=\"b-sm\">{} sees this the next time it checks the change.</p>", agent_words(cx.agent_name.as_deref(), true)),
            )
        }
        // Audit R1-13: a change reviewed on another kind of database is not written here; no row
        // changed, and proposing it again from current data would not help.
        Status::Stale if crate::store::was_other_engine(view.status, view.status_reason.as_deref()) => banner(
            "warn",
            icon::WARN,
            "Not applied. This change was reviewed on another kind of database.".into(),
            format!(
                "<p>Chopmark does not write it here: this install is set up for another kind of database. Nothing was written and the database {db} is unchanged.</p><p class=\"b-sm\">{}</p>",
                prose_markup(view.status_reason.as_deref().unwrap_or(""))
            ),
        ),
        Status::Stale => {
            let head = match &view.stale {
                Some(s) if !s.rows.is_empty() => {
                    let changed: Vec<&StaleRowView> = s.rows.iter().filter(|e| !e.gone).collect();
                    let gone: Vec<&StaleRowView> = s.rows.iter().filter(|e| e.gone).collect();
                    let mut parts = Vec::new();
                    if !changed.is_empty() {
                        parts.push(format!("{} changed after the agent proposed this", row_links(view, &changed, cx)));
                    }
                    if !gone.is_empty() {
                        let words = row_links(view, &gone, cx);
                        let words = if parts.is_empty() { words } else { words.replacen("Row", "row", 1).replacen("Rows", "rows", 1) };
                        parts.push(format!("{words} no longer {}", if gone.len() == 1 { "exists" } else { "exist" }));
                    }
                    let more = if s.more_rows > 0 { format!(", and {} changed too", plural(s.more_rows, "more row", "more rows")) } else { String::new() };
                    format!("Not applied. {}{more}.", parts.join(", and "))
                }
                _ => "Not applied. A row or the table changed after the agent proposed this.".into(),
            };
            let approved = if approved_at(view).is_some() { "Chopmark checked the rows when you approved. " } else { "" };
            let message = stale_message(view);
            banner(
                "warn",
                icon::WARN,
                head,
                format!(
                    "<p>{approved}They no longer held the values you reviewed, so nothing was written and the database {db} is unchanged. The cells that moved are marked below.</p><p class=\"msg-l\">The agent does not see this by itself. Paste this into its chat, or press Copy:</p><div class=\"msgbox\"><span id=\"tell\">{}</span>{}</div>",
                    text_markup(&message),
                    text_copy_button(&message, "Message for the agent", "Copy")
                ),
            )
        }
        Status::NotApplied if crate::store::was_locked(view.status, view.status_reason.as_deref()) => {
            let seconds = cx.lock_timeout_ms.div_ceil(1000).max(1) as usize;
            let message = format!(
                "Change {} was not applied: another session held a lock on its rows for more than {}. Nothing was written. Propose it again when the other session is done.",
                view.change_id,
                plural(seconds, "second", "seconds")
            );
            banner(
                "warn",
                icon::WARN,
                "Not applied. The rows were locked by another session.".into(),
                format!(
                    "<p>Another connection held a lock on {} for more than {}, so Chopmark stopped and wrote nothing. The database {db} is unchanged. A change that was not applied cannot be approved again: the agent can propose it again when the other session is done.</p><p class=\"msg-l\">The agent does not see this by itself. Paste this into its chat, or press Copy:</p><div class=\"msgbox\"><span id=\"tell\">{}</span>{}</div><p class=\"b-sm\">{}</p>",
                    if view.counts.rows == 1 { "this row".to_string() } else { format!("these {} rows", view.counts.rows) },
                    plural(seconds, "second", "seconds"),
                    text_markup(&message),
                    text_copy_button(&message, "Message for the agent", "Copy"),
                    prose_markup(view.status_reason.as_deref().unwrap_or(""))
                ),
            )
        }
        // Ruling U8 of the page states, for every "Not applied" below: the cause in the heading, as
        // the stale and locked pages have it; the message for the agent in the box with Copy; and
        // Chopmark's own reason in plain small text under it, never in the agent's box.
        Status::NotApplied if crate::engine::words::not_applied_as_seen(view.engine.as_deref(), view.status, view.status_reason.as_deref()) => {
            let message = format!("Change {} was not applied: Chopmark read the database and found it most likely not written. Propose it again only if it is still wanted.", view.change_id);
            // Ruling R6 of the owner's decisions: the heading gives the cause Chopmark read.
            let reason = view.status_reason.as_deref().unwrap_or("");
            let head = if reason.contains("does not carry Chopmark's seal") {
                "Not applied. chopmark.applied holds a row for this change without Chopmark's seal: most likely not written."
            } else if reason.contains("holds a different record for this change id") {
                "Not applied. chopmark.applied holds another record under this change's id: most likely not written."
            } else if reason.contains("holds no marker row for this change") {
                "Not applied. chopmark.applied holds no marker row for this change: most likely not written."
            } else if reason.contains("hold their values from before the change") {
                "Not applied. Its rows hold their values from before the change: most likely not written."
            } else {
                "Not applied. Chopmark read the database: most likely not written."
            };
            banner(
                "warn",
                icon::WARN,
                head.into(),
                format!(
                    "<p>Chopmark read {db} to find out whether this change was written; what it read is below. Ask the agent to propose the change again only if it is still wanted.</p>{}<p class=\"b-sm\">{}</p>",
                    tell_box(&message),
                    prose_markup(view.status_reason.as_deref().unwrap_or(""))
                ),
            )
        }
        // Rulings A3 and B1 (Postgres): an approval that met a lost seal column wrote nothing, and
        // no row there proves whether the change was written before.
        Status::NotApplied if crate::engine::words::not_applied_seal_lost(view.engine.as_deref(), view.status, view.status_reason.as_deref()) => {
            let message = format!("Change {} was not applied: chopmark.applied has lost the column for Chopmark's seal. Whether the change was written before is not known. Ask the person before you propose it again.", view.change_id);
            banner(
                "warn",
                icon::WARN,
                "Not applied. chopmark.applied has lost the column for Chopmark's seal.".into(),
                format!(
                    "<p>This attempt wrote nothing to {db}. Chopmark cannot tell from chopmark.applied whether the change was written before. Run chopmark init --replace (with the same --dir) to add the column again, and look at the rows before you ask the agent to propose the change again.</p>{}<p class=\"b-sm\">{}</p>",
                    tell_box(&message),
                    prose_markup(view.status_reason.as_deref().unwrap_or(""))
                ),
            )
        }
        // Ruling E7: an apply that wrote nothing beside a row that is not its proof, of a record
        // read from disk: whether the change was written before is not known.
        Status::NotApplied if crate::engine::words::not_applied_this_attempt(view.engine.as_deref(), view.status, view.status_reason.as_deref()) => {
            let message = format!("Change {} was not applied: this attempt wrote nothing, and whether the change was written before is not known. Ask the person before you propose it again.", view.change_id);
            banner(
                "warn",
                icon::WARN,
                "Not applied. chopmark.applied holds a row for this change that is not Chopmark's proof.".into(),
                format!(
                    "<p>This attempt wrote nothing to {db}. Chopmark cannot tell from what it read whether the change was written before; what it read is below. Look at the rows before you ask the agent to propose the change again.</p>{}<p class=\"b-sm\">{}</p>",
                    tell_box(&message),
                    prose_markup(view.status_reason.as_deref().unwrap_or(""))
                ),
            )
        }
        Status::NotApplied => {
            // With text tokens for what cannot be seen, so the box shows what Copy copies.
            let cause = plain_tokens(&cause_of(view.status_reason.as_deref().unwrap_or("")));
            let message = format!("Change {} was not applied. {cause} Nothing was written. Propose it again once what stopped it is fixed, if it is still wanted.", view.change_id);
            banner(
                "warn",
                icon::WARN,
                format!("Not applied. {}", esc(&cause)),
                format!(
                    "<p>Nothing was written. The database {db} is unchanged. Fix what stopped it, then ask the agent to propose the change again.</p>{}<p class=\"b-sm\">{}</p>",
                    tell_box(&message),
                    prose_markup(view.status_reason.as_deref().unwrap_or(""))
                ),
            )
        }
        // Ruling E2 of the second Postgres round, and MySQL's recovery after several rounds: what
        // Chopmark read cannot decide it, and nothing here says that it will settle by itself.
        // Ruling U5 of the page states: a short banner (what is not known, not to ask the agent
        // again, what to look at), and what Chopmark found in the message box with Copy.
        // Ruling R1 of the owner's decisions: a person closed it. Chopmark's own status stays; the
        // page says both what Chopmark knows and what the person recorded, with the date. Ruling
        // R47: it leads with the act and its date, then what Chopmark knows, then what the agent's
        // status tells the agent (true to `view::closed_next_step`).
        Status::Unknown if cannot_decide_view(view) && view.closed.is_some() => {
            let found = found_text(view.status_reason.as_deref().unwrap_or(""));
            let closed = view.closed.as_ref().expect("closed");
            let when = esc(&crate::app::full_time(&closed.recorded_at));
            let twice = if closed.recorded == "not written" { "<p>If it was written after all and the agent proposes it again, it is written twice.</p>" } else { "" };
            banner(
                "warn",
                icon::WARN,
                format!("{} on {when}.", closed_lead(closed.recorded)),
                format!(
                    "<p data-closed=\"{}\">Chopmark could not decide this from the database, so it has no receipt and counts as neither applied nor not applied. {} It cannot be reopened in this build.</p>{twice}<p class=\"msg-l\">What Chopmark found, for you:</p><div class=\"msgbox\"><span>{}</span>{}</div>",
                    esc(closed.recorded),
                    closed_told(closed.recorded),
                    text_markup(&found),
                    text_copy_button(&found, "What Chopmark found", "Copy")
                ),
            )
        }
        Status::Unknown if cannot_decide_view(view) => {
            let found = found_text(view.status_reason.as_deref().unwrap_or(""));
            // Ruling R6 of the owner's decisions: the rows to look at, named outside the long box
            // and marked in the table, where Chopmark's reason names them.
            let look = look_rows(view);
            let look = if look.is_empty() {
                String::new()
            } else {
                format!("<p>{} to look at: {}.</p>", if look.len() == 1 { "Row" } else { "Rows" }, look_links(view, &look, cx))
            };
            banner(
                "warn",
                icon::WARN,
                format!("{}.", crate::engine::words::CANNOT_DECIDE),
                format!(
                    "<p>Not known whether {} written: what Chopmark read in {db} does not show it either way. A person must look at {} in {db} and compare {} with {} before and after this change, below.</p>{look}<p>Do not ask the agent to propose it again, or the change may be made twice.</p><p class=\"msg-l\">What Chopmark found, for you:</p><div class=\"msgbox\"><span>{}</span>{}</div>",
                    if view.counts.rows == 1 { "the row was".to_string() } else { format!("the {} were", plural(view.counts.rows, "row", "rows")) },
                    if view.counts.rows == 1 { "that row" } else { "those rows" },
                    if view.counts.rows == 1 { "it" } else { "them" },
                    if view.counts.rows == 1 { "its values" } else { "their values" },
                    text_markup(&found),
                    text_copy_button(&found, "What Chopmark found", "Copy")
                ),
            )
        }
        Status::Unknown if crate::engine::words::unknown_while_reading(view.engine.as_deref(), view.status, view.status_reason.as_deref()) => {
            let seconds = cx.recovery_interval_ms.div_ceil(1000).max(1) as usize;
            banner(
                "info",
                icon::CLOCK,
                "Checking whether this was written.".into(),
                format!(
                    "<p>Chopmark does not know yet whether {} written. It reads {db} again, every {} at first and less often while it keeps finding the same kind of answer. What stops it now is below.</p><p class=\"b-sm\">Do not ask the agent to propose it again yet, or the change may be made twice. Reload this page to see the latest. <a class=\"link\" href=\"{}\">Reload</a></p><p class=\"b-sm\">{}</p>",
                    if view.counts.rows == 1 { "the row was".to_string() } else { format!("the {} were", plural(view.counts.rows, "row", "rows")) },
                    plural(seconds, "second", "seconds"),
                    cx.href(&view.change_id, &[]),
                    prose_markup(view.status_reason.as_deref().unwrap_or(""))
                ),
            )
        }
        Status::Unknown => {
            let seconds = cx.recovery_interval_ms.div_ceil(1000).max(1) as usize;
            banner(
                "info",
                icon::CLOCK,
                "Checking whether this was written.".into(),
                format!(
                    "<p>The database did not answer after you approved, so Chopmark does not know yet whether {} written. It asks {db} again every {} and marks this change Applied or Not applied. There is nothing to do.</p><p class=\"b-sm\">Do not ask the agent to propose it again yet, or the change may be made twice. Reload this page to see the latest. <a class=\"link\" href=\"{}\">Reload</a></p><p class=\"b-sm\">{}</p>",
                    if view.counts.rows == 1 { "the row was".to_string() } else { format!("the {} were", plural(view.counts.rows, "row", "rows")) },
                    plural(seconds, "second", "seconds"),
                    cx.href(&view.change_id, &[]),
                    prose_markup(view.status_reason.as_deref().unwrap_or(""))
                ),
            )
        }
    }
}

/// The receipt's line where an undo would stand, for an insert on MySQL (ruling U6 of the page
/// states).
pub const MYSQL_INSERT_NO_UNDO: &str = "An insert on MySQL cannot be undone through Chopmark in this build: undoing it would delete rows, and Chopmark takes no deletes on MySQL.";

/// The message for the agent, in the box with Copy, with the line before it, as the stale and
/// locked pages give it.
fn tell_box(message: &str) -> String {
    format!(
        "<p class=\"msg-l\">The agent does not see this by itself. Paste this into its chat, or press Copy:</p><div class=\"msgbox\"><span id=\"tell\">{}</span>{}</div>",
        text_markup(message),
        text_copy_button(message, "Message for the agent", "Copy")
    )
}

/// The cause of a change not applied, from its reason, for the banner's heading (ruling U8 of the
/// page states): the words before the reason's first colon, or its first sentence, when that is
/// short; else a sentence of Chopmark's own. Ends with a full stop.
fn cause_of(reason: &str) -> String {
    let head = reason.split(": ").next().unwrap_or("");
    let head = head.split(". ").next().unwrap_or("").trim().trim_end_matches('.');
    let n = head.chars().count();
    if (10..=90).contains(&n) { format!("{head}.") } else { "Something stopped the write before it committed.".into() }
}

/// What Chopmark found, from the reason of a change it cannot decide, without the words the
/// banner's heading already says ("Unknown. Chopmark cannot decide this from the database: "), and
/// without what the reason says of recovery looking again (ruling R6 of the owner's decisions: a
/// person must look; nothing on that page says that Chopmark keeps looking).
fn found_text(reason: &str) -> String {
    let rest = reason.strip_prefix("Unknown. ").unwrap_or(reason);
    let rest = rest.strip_prefix(crate::engine::words::CANNOT_DECIDE).and_then(|r| r.strip_prefix(": ")).unwrap_or(rest);
    let rest = crate::engine::words::without_looking_again(rest);
    let mut chars = rest.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => String::new(),
    }
}

/// The rows of a change Chopmark cannot decide that its reason names by their primary key, as
/// recovery writes a key ("the row with primary key [\"1\"]"), in the change's order (ruling R6 of
/// the owner's decisions). None when the reason names no row (Postgres names none: what it reads
/// is chopmark.applied and the transaction's status, which point at no row).
fn look_rows(view: &ChangeView) -> Vec<usize> {
    if !cannot_decide_view(view) || view.primary_key.is_empty() {
        return Vec::new();
    }
    let reason = view.status_reason.as_deref().unwrap_or("");
    let words = words_for(view.engine.as_deref());
    // Ruling R12 of the owner's decisions: MySQL's sentence "Rows to look at in <table>, by primary
    // key: [..], [..]." names each row by its key after that start.
    let listed = (view.engine.as_deref() == Some(crate::engine::MYSQL))
        .then(|| reason.find(&crate::engine::words::mysql_rows_to_look_at_start(&view.table)).map(|at| &reason[at..]))
        .flatten();
    view.rows
        .iter()
        .enumerate()
        .filter(|(_, row)| {
            let cells: Vec<serde_json::Value> = view
                .primary_key
                .iter()
                .map(|k| row.key.get((words.shown_name)(k).as_str()).map(|v| serde_json::Value::String(v.clone())).unwrap_or(serde_json::Value::Null))
                .collect();
            let key = crate::canonical::canonical_json(&serde_json::Value::Array(cells));
            reason.contains(&format!("primary key {key}")) || listed.is_some_and(|l| l.contains(&key))
        })
        .map(|(r, _)| r)
        .collect()
}

/// "id 1", "id 1 and id 3": the rows to look at by their key, each a link to its row in the
/// table; at most five, then how many more.
fn look_links(view: &ChangeView, rows: &[usize], cx: &DetailContext) -> String {
    let words = words_for(view.engine.as_deref());
    let link = |r: usize| {
        let row = &view.rows[r];
        let key = view
            .primary_key
            .iter()
            .map(|k| format!("{} {}", text_markup(&plain_tokens(&(words.page_name)(k))), text_markup(&plain_tokens(row.key.get((words.shown_name)(k).as_str()).map(String::as_str).unwrap_or("")))))
            .collect::<Vec<_>>()
            .join(", ");
        let page = r / ROWS_PAGE + 1;
        let target = format!("#row-{r}");
        let href = if page == cx.asked.page.max(1) { target } else { format!("{}{target}", cx.here(&view.change_id, cx.asked.mode, page, cx.cols(view))) };
        format!("<a class=\"link\" href=\"{href}\">{key}</a>")
    };
    let mut links: Vec<String> = rows.iter().take(5).map(|r| link(*r)).collect();
    if rows.len() > 5 {
        links.push(plural(rows.len() - 5, "more row", "more rows"));
    }
    match links.as_slice() {
        [] => String::new(),
        [one] => one.clone(),
        [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
    }
}

/// What a Postgres history entry "unknown" says happened, read from its note (the apply's
/// outcome, or why the change became unknown).
#[derive(Clone, Copy, PartialEq, Eq)]
enum PgUnknown {
    /// What Chopmark read cannot decide the change (ruling E2).
    CannotDecide,
    /// The apply read chopmark.applied and sent no COMMIT: a marker table it could not read, or
    /// a row that went away.
    NoCommit,
    /// Chopmark stopped while it was applying the change.
    Stopped,
    /// COMMIT was sent and no reply came that Chopmark could trust.
    ReplyLost,
    /// Anything else: release 0.3.0's words.
    Other,
}

fn pg_unknown_entry(note: Option<&str>) -> PgUnknown {
    let Some(note) = note else { return PgUnknown::Other };
    if crate::engine::words::cannot_decide(None, Some(note)) {
        PgUnknown::CannotDecide
    } else if note.starts_with("Chopmark could not read chopmark.applied")
        || note.starts_with("The marker row for this change was there and then was not")
    {
        PgUnknown::NoCommit
    } else if note.starts_with("Chopmark stopped while applying this change") {
        PgUnknown::Stopped
    } else if note.starts_with("The reply to COMMIT was lost") {
        PgUnknown::ReplyLost
    } else {
        PgUnknown::Other
    }
}

/// "sha256:70078dd37f…1994b1": a digest short enough for one line, whole in its title.
fn short_digest(digest: &str) -> String {
    let chars: Vec<char> = digest.chars().collect();
    if chars.len() <= 24 {
        return esc(digest);
    }
    let head: String = chars[..17].iter().collect();
    let tail: String = chars[chars.len() - 6..].iter().collect();
    format!("{}…{}", esc(&head), esc(&tail))
}

/// The copy icon and the check that takes its place for a moment after a copy (craft S11):
/// the script only sets the class `copied`; the stylesheet shows one icon or the other.
const COPY_ICONS: &str = concat!(
    "<svg class=\"i c-to\" viewBox=\"0 0 24 24\" aria-hidden=\"true\" focusable=\"false\"><rect x=\"8.5\" y=\"8.5\" width=\"11\" height=\"11\" rx=\"2\"/><path d=\"M15.5 8.5v-2a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2\"/></svg>",
    "<svg class=\"i c-done\" viewBox=\"0 0 24 24\" aria-hidden=\"true\" focusable=\"false\"><path d=\"m5 12.5 4.5 4.5L19 7.5\"/></svg>"
);
const COPY_ICONS_SM: &str = concat!(
    "<svg class=\"i sm c-to\" viewBox=\"0 0 24 24\" aria-hidden=\"true\" focusable=\"false\"><rect x=\"8.5\" y=\"8.5\" width=\"11\" height=\"11\" rx=\"2\"/><path d=\"M15.5 8.5v-2a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2\"/></svg>",
    "<svg class=\"i sm c-done\" viewBox=\"0 0 24 24\" aria-hidden=\"true\" focusable=\"false\"><path d=\"m5 12.5 4.5 4.5L19 7.5\"/></svg>"
);

fn copy_button(value: &str, label: &str, aria: &str, small: bool) -> String {
    format!(
        "<button class=\"icon-btn{}\" type=\"button\" data-copy=\"{}\" data-copy-label=\"{}\" aria-label=\"{}\" hidden>{}</button>",
        if small { " sm" } else { "" },
        esc(value),
        esc(label),
        esc(aria),
        if small { COPY_ICONS_SM } else { COPY_ICONS }
    )
}

/// A small Copy button with its word: "Copy", then "Copied" for a moment (craft S11).
pub fn text_copy_button(value: &str, label: &str, word: &str) -> String {
    format!(
        "<button class=\"btn sm\" type=\"button\" data-copy=\"{}\" data-copy-label=\"{}\" hidden>{COPY_ICONS_SM}<span class=\"c-to\">{word}</span><span class=\"c-done\">Copied</span></button>",
        esc(value),
        esc(label)
    )
}

/// "UTC+05:30": this machine's offset from UTC at that moment, beside a local time.
fn utc_offset(ms: i64) -> String {
    let off = crate::util::local_offset_seconds(ms);
    let sign = if off < 0 { '−' } else { '+' };
    let off = off.abs();
    format!("UTC{sign}{:02}:{:02}", off / 3600, (off % 3600) / 60)
}

/// The receipt of an applied change: the stamp, what was written, where and when, the
/// fingerprint, and how to reverse it.
fn receipt(view: &ChangeView, cx: &DetailContext) -> String {
    let Some(e) = view.receipt.as_ref().and_then(|r| r.execution.as_ref()) else { return String::new() };
    // The time on this machine's clock, with its offset from UTC, so it reads the same as the
    // copied receipt, which keeps the database's own UTC text (walk-through F9).
    let committed = committed_ms(view).map(|ms| format!("{} <span class=\"tz\">{}</span>", esc(&crate::app::full_time_ms(ms)), utc_offset(ms))).unwrap_or_else(|| esc(&e.transaction_time));
    let n = view.counts.rows;
    let done = match view.action {
        Action::Update => "written",
        Action::Insert => "inserted",
        Action::Delete => "deleted",
    };
    let live = if cx.fresh { "live" } else { "static" };
    let undo = if view.action == Action::Delete && (view.undo_summary.is_some() || view.undo_note.is_some()) {
        String::new()
    } else if let Some(why) = view.undo_summary.as_ref().or(view.undo_note.as_ref()) {
        // An insert whose undo would name too many values (ruling R-UNDO-1); a delete says it above,
        // where it says how the rows come back.
        format!("<p class=\"rc-undo\">{}<span data-undo=\"none\">{}</span></p>", icon::DB_SM, esc(&crate::view::undo_sentence(view.action, why)))
    } else if view.action == Action::Insert && view.engine.as_deref() == Some(crate::engine::MYSQL) {
        // Ruling U6 of the page states: undoing an insert deletes rows, and Chopmark takes no
        // deletes on MySQL in this build, so no undo is offered that cannot be had. Ruling R4 of the
        // owner's decisions: without the undo arrow beside it.
        format!("<p class=\"rc-undo\">{}<span>{MYSQL_INSERT_NO_UNDO}</span></p>", icon::DB_SM)
    } else if view.undo_refused {
        // Ruling R7-RECEIPT-1: no undo is offered that propose_undo refuses for the record.
        let why = match &view.earlier_rules {
            Some(_) => "it was previewed by an earlier version of Chopmark under rules that are not supported in this release",
            None if view.record_changed.is_some() => "its record was changed after it was made",
            None => "its record does not hold the rows as it wrote them",
        };
        format!("<p class=\"rc-undo\">{}<span data-undo=\"none\">Chopmark does not undo this change: {why}.</span></p>", icon::DB_SM)
    } else {
        // A sentence the person can act on, with the whole request and a labelled Copy
        // (design section 26.14): the agent proposes the reverse, and the person approves it.
        let ask = format!("Undo Chopmark change {}.", view.change_id);
        format!(
            "<p class=\"rc-undo\">{}<span>To reverse this, paste this into your agent: <code class=\"ask\">{}</code> It proposes the reverse, and you approve it here.</span>{}</p>",
            icon::UNDO_SM,
            esc(&ask),
            text_copy_button(&ask, "Undo request", "Copy")
        )
    };
    // Ruling R12 of the owner's decisions: on MySQL the receipt says the change was committed in one
    // transaction only where Chopmark itself got the server's OK to COMMIT. A record an earlier
    // build marked applied from a marker row says what that rests on.
    let db = text_markup(&view.database_identity.database);
    let days = plural(cx.retention_days as usize, "day", "days");
    let sub = if view.engine.as_deref() == Some(crate::engine::MYSQL) && e.learned_from != "commit reply" {
        format!("An earlier build of Chopmark recorded this as applied from its marker row in chopmark.applied, not from the server's OK to COMMIT. On MySQL a marker row does not prove who wrote it. This receipt stays in History for {days}.")
    } else {
        format!("Committed to <span class=\"mono\"><span class=\"v\">{db}</span></span> in one transaction, exactly as shown below. This receipt is the record of what was written. It stays in History for {days}.")
    };
    let copy = format!(
        "Chopmark receipt\nchange {}: {}\ntransaction {}\ncommitted {} (database clock, UTC)\nfingerprint {}",
        view.change_id,
        title_text(view).to_lowercase(),
        e.transaction_id,
        e.transaction_time,
        view.digest
    );
    format!(
        "<section class=\"receipt {live}\" aria-labelledby=\"rcH\" data-status=\"applied\"><div class=\"seal\" aria-hidden=\"true\">{seal}<span class=\"ink-ring\"></span></div><div><div class=\"rc-h\"><h3 id=\"rcH\">Applied. {rows} {done}.</h3></div><p class=\"rc-sub\">{sub}</p><dl class=\"rc-grid\">{txcell}<div><dt>Committed</dt><dd>{committed}</dd></div><div><dt>Rows {done}</dt><dd class=\"tnum\">{n}</dd></div><div><dt>Fingerprint</dt><dd><span class=\"mono\" title=\"{digest}\">{short}</span>{fpcopy}</dd></div></dl><p class=\"rc-note\">The fingerprint is a short code made from exactly the change you reviewed. Chopmark wrote this change because its fingerprint was the one you approved.</p>{undo}<div class=\"rc-actions\"><button class=\"btn\" type=\"button\" data-copy=\"{copy}\" data-copy-label=\"Receipt\" hidden>{copy_icon}<span class=\"c-to\">Copy receipt</span><span class=\"c-done\">Copied</span></button></div></div></section>",
        seal = seal(&format!("seal-{}", short(&view.change_id))),
        rows = plural(n, "row", "rows"),
        sub = sub,
        txcell = match words_for(view.engine.as_deref()).receipt_id_label {
            Some(label) => format!(
                "<div><dt>{label}</dt><dd><span class=\"mono\">{}</span>{}</dd></div>",
                esc(&e.transaction_id),
                copy_button(&e.transaction_id, "Transaction id", "Copy transaction id", true)
            ),
            // Left out when the engine gives none (the owner's design, section 9, item 8).
            None => String::new(),
        },
        committed = committed,
        digest = esc(&view.digest),
        short = short_digest(&view.digest),
        fpcopy = copy_button(&view.digest, "Fingerprint", "Copy fingerprint", true),
        copy = esc(&copy),
        copy_icon = COPY_ICONS,
    )
}

/// The agent's reason: secondary, since nothing checks it against the change. Its flags are
/// said under it.
fn reason(view: &ChangeView, reason_flags: &[&Flag], rows_above: bool, agent: Option<&str>) -> String {
    let notes: String = reason_flags
        .iter()
        .map(|f| match &f.kind {
            Kind::Unseen(chars, side) => unseen_note(chars, *side),
            Kind::Mixed(chars, side) => mixed_note(&[view.reason.as_str()], chars, *side),
            _ => String::new(),
        })
        .collect();
    let notes = if notes.is_empty() { String::new() } else { format!("<p class=\"r-flag\">{}{notes}</p>", icon::WARN_SM) };
    format!(
        "<div class=\"reason\" id=\"reason\" tabindex=\"-1\"><div class=\"r-by\">{by}</div><p class=\"r-text\" id=\"rText\">{}</p><button class=\"link r-more\" type=\"button\" data-act=\"more\" hidden>Show all</button>{notes}<p class=\"r-note\">The agent wrote this. Chopmark does not check it against the change {}.</p></div>",
        prose_markup(&view.reason),
        if rows_above { "above" } else { "below" },
        // Chopmark's own words first, then the name the agent's client gave, from the record
        // (design section 26.14, C2); "the agent" when it gave none.
        by = format!("Reason from {}", agent_words(agent, false)),
    )
}

/// One quiet line under the change's facts (rulings H1, H3, H4): the expressions of the table's
/// owner that MySQL computes when it writes the table's rows, named, and the virtual generated
/// columns the rows do not show. Nothing for a table with neither (and nothing on Postgres).
/// Ruling U7 of the page states: an info banner with a heading, and sentences that start with a
/// capital letter.
fn computed_line(view: &ChangeView) -> String {
    let words = words_for(view.engine.as_deref());
    // Markup: the names in code type (ruling R57 of the owner's decisions).
    let mut said: Vec<String> = view.computed_note.iter().cloned().collect();
    if !view.not_read.is_empty() {
        let names: Vec<String> = view.not_read.iter().map(|n| code_name(&(words.page_name)(n))).collect();
        let them = if names.len() == 1 { "it" } else { "them" };
        said.push(format!(
            "MySQL computes {} from other columns whenever {} read. Chopmark never reads {them}, so the rows here do not show {them}.",
            listed(&names),
            if names.len() == 1 { "it is" } else { "they are" }
        ));
    }
    if said.is_empty() {
        return String::new();
    }
    let paragraphs: String = said.iter().map(|s| format!("<p>{s}</p>")).collect();
    format!("<section class=\"banner info\" aria-labelledby=\"cmpH\" data-computed=\"true\">{}<div><h3 id=\"cmpH\">MySQL computes some of this table's values itself.</h3>{paragraphs}</div></section>", icon::DB)
}

/// "a, b and c".
fn listed(items: &[String]) -> String {
    match items.split_last() {
        Some((last, rest)) if !rest.is_empty() => format!("{} and {last}", rest.join(", ")),
        _ => items.join(""),
    }
}

/// The four facts: how many rows, which columns (or what the database fills, or how to get
/// deleted rows back), what was checked, and the safety check.
fn facts(view: &ChangeView, flag_count: usize, undo_flag: Option<&Flag>, rows_estimate: Option<i64>, retention_days: u64) -> String {
    let n = view.counts.rows;
    let status = view.status;
    let applied = status == Status::Applied;
    let pending = status == Status::Pending;
    let rows_label = match (view.action, pending, applied) {
        (Action::Update, true, _) => "Rows that change",
        (Action::Update, _, true) => "Rows changed",
        (Action::Update, _, _) => "Rows it would have changed",
        (Action::Insert, true, _) => "New rows",
        (Action::Insert, _, true) => "Rows inserted",
        (Action::Insert, _, _) => "New rows it would have added",
        (Action::Delete, true, _) => "Rows to delete",
        (Action::Delete, _, true) => "Rows deleted",
        (Action::Delete, _, _) => "Rows it would have deleted",
    };
    let fact = |label: String, value: String| format!("<div class=\"fact\"><div class=\"fact-l\">{label}</div>{value}</div>");
    // What the estimate is, said plainly; left out for an insert, and whenever it is smaller
    // than the rows of the change, where it is plainly out of date (design section 26.14, D3).
    let estimate = match (rows_estimate, view.action) {
        (Some(t), Action::Update | Action::Delete) if t >= 0 && t as usize >= n => {
            format!(" <span class=\"dim\">of about {} in the table ({} when proposed)</span>", plural(t as usize, "row", "rows"), words_for(view.engine.as_deref()).estimate_source)
        }
        _ => String::new(),
    };
    let mut out = fact(rows_label.into(), format!("<div class=\"fact-v\"><span class=\"big\">{}</span>{estimate}</div>", thousands(n)));
    let second = match view.action {
        Action::Update => {
            // Ruling R3 of the owner's decisions: not a column MySQL sets itself.
            let changing = rows_changing(view, |c| !set_by_mysql(view, c));
            let cols: Vec<usize> = (0..view.columns.len()).filter(|c| changing.get(*c).is_some_and(|k| *k > 0)).collect();
            let label = match (pending, applied) {
                (true, _) => "Columns that change",
                (_, true) => "Columns changed",
                _ => "Columns it would have changed",
            };
            let chips: String = cols
                .iter()
                .map(|c| format!("<a class=\"chip col hit\" href=\"#h-{c}\" title=\"Show {} in the table\"><span class=\"ct\">{}</span></a>", column_text(view, *c), column_name(view, *c)))
                .collect();
            fact(label.into(), format!("<div class=\"fact-v chips\">{chips}</div>"))
        }
        Action::Insert => {
            // (column, how, the rows by their number in the table)
            let mut seen: Vec<(usize, &'static str, Vec<usize>)> = Vec::new();
            for (r, row) in view.rows.iter().enumerate() {
                for cell in &row.changed {
                    if let Some(w) = provenance(view, cell) {
                        match seen.iter_mut().find(|s| s.0 == cell.index && s.1 == w) {
                            Some(s) => s.2.push(r + 1),
                            None => seen.push((cell.index, w, vec![r + 1])),
                        }
                    }
                }
            }
            let value = if seen.is_empty() {
                "<div class=\"fact-v plain\">Nothing. The agent gave every value.</div>".to_string()
            } else {
                let chips: String = seen
                    .iter()
                    .map(|(c, w, rows)| {
                        // Which rows, as the mock says it: "column default, every row", "column
                        // default, rows 1 and 3" (walk-through, sentence 3); a sequence says only
                        // how many when not every row.
                        let k = rows.len();
                        let which = match (k == n, *w) {
                            (true, "from sequence") => String::new(),
                            (true, _) => ", every row".to_string(),
                            (false, "from sequence") => format!(", {}", plural(k, "row", "rows")),
                            (false, _) if k <= 5 => {
                                let numbers: Vec<String> = rows.iter().map(|r| r.to_string()).collect();
                                let listed = match numbers.as_slice() {
                                    [one] => one.clone(),
                                    [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
                                    [] => String::new(),
                                };
                                format!(", {} {listed}", if k == 1 { "row" } else { "rows" })
                            }
                            (false, _) => format!(", {}", plural(k, "row", "rows")),
                        };
                        format!("<span class=\"chip col still\"><span class=\"ct\">{}</span><span class=\"n\">{w}{which}</span></span>", column_name(view, *c))
                    })
                    .collect();
                format!("<div class=\"fact-v chips\">{chips}</div>")
            };
            fact("Filled in by the database".into(), value)
        }
        Action::Delete => {
            let value = match (undo_flag, pending || applied) {
                (Some(Flag { kind: Kind::Undo(why), .. }), _) => format!("<div class=\"fact-v plain warn\"><span data-undo=\"none\">{}</span></div>", esc(&crate::view::undo_sentence(view.action, why))),
                // How the rows come back, and when they cannot (design section 26.14).
                (_, true) => format!(
                    "<div class=\"fact-v plain\">Undo puts them back as shown: your agent proposes it from {} receipt, and you approve it. Not once their keys are used again, or after {}.</div>",
                    if applied { "this" } else { "the" },
                    plural(retention_days as usize, "day", "days")
                ),
                _ => "<div class=\"fact-v plain\">Nothing was deleted.</div>".into(),
            };
            if undo_flag.is_some() {
                format!("<div class=\"fact\"><div class=\"fact-l warn\">{}If you need them back</div>{value}</div>", icon::WARN_SM)
            } else {
                fact("If you need them back".into(), value)
            }
        }
    };
    out.push_str(&second);
    let values = match view.action {
        // Ruling R45 of the owner's decisions: the cells the agent changes; a column MySQL sets or
        // computes itself is not among them (R3).
        Action::Update => plural(view.rows.iter().map(|r| r.changed.iter().filter(|c| !set_by_mysql(view, c)).count()).sum(), "changed cell", "changed cells"),
        Action::Insert => format!("the {} the agent gave", plural(view.counts.asked_cells, "value", "values")),
        Action::Delete => {
            let cells: usize = view.rows.iter().map(|r| r.changed.len()).sum();
            let verb = match status {
                Status::Pending => "it deletes",
                Status::Applied => "it deleted",
                _ => "it would have deleted",
            };
            format!("the {} {verb}", plural(cells, "value", "values"))
        }
    };
    // The keys an insert writes only while they are unused, named (craft S15, walk-through 7).
    let keys = insert_keys(view);
    out.push_str(&if flag_count == 0 {
        fact("Checked".into(), format!("<div class=\"fact-v plain\">No hidden characters or look-alike letters in {values}</div>"))
    } else {
        format!(
            "<div class=\"fact\"><div class=\"fact-l warn\">{}Checked</div><div class=\"fact-v warn\"><a class=\"link\" href=\"#flH\">{}</a></div></div>",
            icon::WARN_SM,
            plural(flag_count, "flagged value", "flagged values")
        )
    });
    let safety: String = match (status, view.action) {
        (Status::Pending, Action::Insert) => return_keys(&keys, true),
        (Status::Pending, Action::Delete) => "Deletes only if these rows are unchanged since the agent proposed this".into(),
        (Status::Pending, _) => "Writes only if these rows are unchanged since the agent proposed this".into(),
        (Status::Applied, Action::Insert) => return_keys(&keys, false),
        (Status::Applied, Action::Delete) => "Deleted because the rows were unchanged".into(),
        (Status::Applied, _) => "Written because the rows were unchanged".into(),
        (Status::Rejected, _) => "Not run, because you rejected the change".into(),
        (Status::Stale, Action::Insert) => "Not written: the table had changed".into(),
        (Status::Stale, _) => "Not written: the rows had changed".into(),
        (Status::NotApplied, _) => "Not written".into(),
        // Ruling R6 of the owner's decisions: nothing on the page of a change Chopmark cannot
        // decide says that it is still finding out.
        (Status::Unknown, _) if crate::engine::words::cannot_decide(view.engine.as_deref(), view.status_reason.as_deref()) => "Run; the database does not show whether it was written".into(),
        (Status::Unknown, _) => "Run, but the outcome is not known yet".into(),
        (Status::Approved, _) => "Running now".into(),
    };
    out.push_str(&fact("Safety check".into(), format!("<div class=\"fact-v plain\">{safety}</div>")));
    format!("<div class=\"facts f4\">{out}</div>")
}

/// The keys an insert's rows take, as "id 2, 3 or 4" (the key column's name and the values), or
/// None when the key has more than one column or there are more than five rows.
fn insert_keys(view: &ChangeView) -> Option<String> {
    if view.action != Action::Insert || view.primary_key.len() != 1 || view.rows.is_empty() || view.rows.len() > 5 {
        return None;
    }
    let values: Vec<String> = view.rows.iter().filter_map(|r| r.key.0.first().map(|(_, v)| format!("<code>{}</code>", text_markup(v)))).collect();
    if values.len() != view.rows.len() {
        return None;
    }
    let listed = match values.as_slice() {
        [one] => one.clone(),
        [rest @ .., last] => format!("{} or {last}", rest.join(", ")),
        [] => return None,
    };
    Some(format!("{} {listed}", shown_markup(&(words_for(view.engine.as_deref()).page_name)(&view.primary_key[0]))))
}

/// "Writes only if no row has id 2, 3 or 4 yet", "Written because no row had id 2 yet"; without
/// named keys, as before.
fn return_keys(keys: &Option<String>, pending: bool) -> String {
    match (keys, pending) {
        (Some(k), true) => format!("Writes only if no row has {k} yet"),
        (Some(k), false) => format!("Written because no row had {k} yet"),
        (None, true) => "Writes only if these keys are still unused".into(),
        (None, false) => "Written because the keys were unused".into(),
    }
}

/// Where a flag is, as the flagged-values panel says it, and the link to it.
fn flag_place(view: &ChangeView, flag: &Flag, cx: &DetailContext) -> (String, Option<String>) {
    match &flag.place {
        Place::Undo => (format!("This {}", view.action.as_str()), None),
        Place::Table => ("Table name".into(), Some("#dTitle".into())),
        Place::Reason => ("The agent's reason".into(), Some("#reason".into())),
        Place::Column(i) => (format!("Column <b>{}</b>", column_name(view, *i)), Some(format!("#h-{i}"))),
        Place::Cell { row, col } => {
            let row_words = match view.action {
                Action::Update => format!("Row {}", row + 1),
                _ => view.rows.get(*row).map(|r| r.key.0.iter().map(|(k, v)| format!("{} {}", shown_markup(k), plain_value(&Some(v.clone()), ""))).collect::<Vec<_>>().join(", ")).unwrap_or_default(),
            };
            let page = row / ROWS_PAGE + 1;
            let target = format!("#c-{row}-{col}");
            let href = if page == cx.asked.page.max(1) { target } else { format!("{}{target}", cx.here(&view.change_id, cx.asked.mode, page, cx.cols(view))) };
            (format!("{row_words} · <b>{}</b>", column_name(view, *col)), Some(href))
        }
    }
}

/// The words of one flag after its lead.
fn flag_what(view: &ChangeView, flag: &Flag) -> String {
    match (&flag.place, &flag.kind) {
        (Place::Cell { row, col }, kind) => match view.rows.get(*row).and_then(|r| r.changed.iter().chain(r.untouched.iter()).find(|c| c.index == *col)) {
            Some(cell) => cell_note(view, cell, kind),
            None => String::new(),
        },
        (Place::Undo, Kind::Undo(why)) => format!("<span data-undo=\"none\">{}</span>", esc(&crate::view::undo_sentence(view.action, why))),
        (Place::Table, Kind::Unseen(chars, side)) | (Place::Column(_), Kind::Unseen(chars, side)) => {
            format!("<span class=\"note flag\" data-unseen=\"{}\">{}</span>", chars.iter().map(|c| crate::page::code_point(*c)).collect::<Vec<_>>().join(" "), unseen_words(chars, *side).replacen("This text holds", "This name holds", 1))
        }
        (Place::Table, Kind::Mixed(chars, side)) => {
            format!("<span class=\"note flag\" data-mixed=\"{}\">{}</span>", chars.iter().map(|c| crate::page::code_point(*c)).collect::<Vec<_>>().join(" "), mixed_words(&[view.table_parts.0.as_str(), view.table_parts.1.as_str()], chars, *side))
        }
        (Place::Column(i), Kind::Mixed(chars, side)) => {
            let name = view.columns.get(*i).map(|c| c.0.as_str()).unwrap_or("");
            format!("<span class=\"note flag\" data-mixed=\"{}\">{}</span>", chars.iter().map(|c| crate::page::code_point(*c)).collect::<Vec<_>>().join(" "), mixed_words(&[name], chars, *side))
        }
        (Place::Reason, Kind::Unseen(chars, side)) => unseen_note(chars, *side),
        (Place::Reason, Kind::Mixed(chars, side)) => mixed_note(&[view.reason.as_str()], chars, *side),
        _ => String::new(),
    }
}

/// The flagged values: one line each, with where it is and a link to it. A delete Chopmark
/// cannot undo is the first line (design section 26.14, C7).
fn flags_panel(view: &ChangeView, all: &[Flag], cx: &DetailContext) -> String {
    let mut shown: Vec<&Flag> = all.iter().filter(|f| f.place == Place::Undo).collect();
    let values = all.iter().filter(|f| f.place != Place::Undo).count();
    shown.extend(all.iter().filter(|f| f.place != Place::Undo));
    if shown.is_empty() {
        return String::new();
    }
    let rows: String = shown
        .iter()
        .map(|f| {
            let (where_, href) = flag_place(view, f, cx);
            let go = href.map(|h| format!("<a class=\"f-go link hit\" href=\"{h}\" data-act=\"show\">Show in table</a>")).unwrap_or_default();
            format!(
                "<div class=\"flag-row\" data-flag=\"{}\"><span class=\"f-where\">{where_}</span><span class=\"f-what\">{}{}</span>{go}</div>",
                f.kind.code(),
                match lead_of(view, f) {
                    "" => String::new(),
                    lead => format!("<b>{lead}.</b> "),
                },
                flag_what(view, f)
            )
        })
        .collect();
    let line = if view.status == Status::Pending { "They may be fine. Check each one before you approve." } else { "Flagged when this change was reviewed." };
    let heading = if values == 0 { "Cannot be undone".to_string() } else { plural(values, "flagged value", "flagged values") };
    format!("<section class=\"flags\" aria-labelledby=\"flH\"><div class=\"flags-h\">{}<h3 id=\"flH\" tabindex=\"-1\">{heading}</h3><span>{line}</span></div>{rows}</section>", icon::WARN)
}

/// The Timeline (design sections 24.13, M5, and 26.14): one plain sentence per event, in
/// Chopmark's own words, as the design has them. The record's own notes ("Approved; applying
/// now.", apply's and recovery's reasons, a key as JSON) are never shown: the banner above says
/// what happened, in its words. An approval followed at once by its outcome is one event, as the
/// design says it ("You approved. Written in transaction 928").
fn timeline(view: &ChangeView, cx: &DetailContext) -> String {
    let h = &view.history;
    // An engine that gives no transaction id (MySQL) names none (plan 3.1).
    let tx = view.receipt.as_ref().and_then(|r| r.execution.as_ref()).filter(|e| !e.transaction_id.is_empty()).map(|e| format!(" in transaction <span class=\"mono\">{}</span>", esc(&e.transaction_id))).unwrap_or_default();
    let db = format!("<span class=\"mono\"><span class=\"v\">{}</span></span>", text_markup(&view.database_identity.database));
    let locked = crate::store::was_locked(view.status, view.status_reason.as_deref());
    // (when, the dot's class, its icon, the sentence)
    let mut items: Vec<(Option<&str>, &str, &str, String)> = Vec::new();
    // A Postgres change that Chopmark cannot decide from the database (ruling E2).
    let now_cannot_decide = view.status == Status::Unknown && crate::engine::words::cannot_decide(view.engine.as_deref(), view.status_reason.as_deref());
    for (i, e) in h.iter().enumerate() {
        let prev = i.checked_sub(1).map(|j| h[j].status);
        let next = h.get(i + 1).map(|x| x.status);
        let at = Some(e.at.as_str());
        match e.status {
            Status::Pending if i == 0 => {
                // Chopmark's own word first (design section 26.14, C2).
                let who = match cx.agent_name.as_deref().filter(|n| !n.is_empty()) {
                    Some(n) => format!("<b>Agent</b> <span class=\"mono an\">{}</span>", crate::agent::name_markup(n)),
                    None => "<b>The agent</b>".into(),
                };
                let undo = match (&view.undo_of, view.kind == "undo") {
                    (Some(of), true) => format!(" to undo <span class=\"mono\">{}</span>", esc(&short(of))),
                    _ => String::new(),
                };
                items.push((at, "", icon::SEND_SM, format!("{who} proposed this change{undo}")));
            }
            Status::Pending => {}
            Status::Approved => match next {
                // Said with its outcome, as one event.
                Some(Status::Applied | Status::Stale | Status::NotApplied) => {}
                Some(Status::Unknown) if view.engine.as_deref() == Some(crate::engine::MYSQL) => items.push((at, "", icon::SEND_SM, "<b>You</b> approved. Chopmark began writing it".into())),
                // Postgres: "sent the commit" only where the apply's outcome does not say that it
                // sent none (ruling E2: the timeline records only what happened).
                Some(Status::Unknown) => match pg_unknown_entry(h.get(i + 1).and_then(|x| x.note.as_deref())) {
                    PgUnknown::NoCommit => items.push((at, "", icon::SEND_SM, "<b>You</b> approved. Chopmark read chopmark.applied first and sent no commit".into())),
                    // Ruling G5: a verdict from chopmark.applied, where nothing may have been written.
                    PgUnknown::CannotDecide => items.push((at, "", icon::SEND_SM, "<b>You</b> approved. Chopmark began the attempt".into())),
                    PgUnknown::Stopped => items.push((at, "", icon::SEND_SM, "<b>You</b> approved. Chopmark began writing it".into())),
                    PgUnknown::ReplyLost | PgUnknown::Other => items.push((at, "", icon::SEND_SM, "<b>You</b> approved. Chopmark sent the commit".into())),
                },
                _ => items.push((at, "", icon::SHIELD_SM, "<b>You</b> approved. Chopmark is writing it".into())),
            },
            Status::Applied => {
                let words = match prev {
                    Some(Status::Approved) => format!("<b>You</b> approved. Written{tx}"),
                    Some(Status::Unknown) => format!("Chopmark confirmed the commit. Written{tx}"),
                    _ => format!("Written{tx}"),
                };
                items.push((at, "ok", icon::CHECK_SM, words));
            }
            Status::Rejected => {
                let with = if view.person_message.is_some() { " with a message" } else { "" };
                items.push((at, "bad", icon::CROSS_SM, format!("<b>You</b> rejected it{with}")));
            }
            Status::Stale => {
                let words = if prev == Some(Status::Approved) { "<b>You</b> approved, but the rows had changed first" } else { "Not written: the rows had changed first" };
                items.push((at, "warn", icon::WARN_SM, words.into()));
            }
            Status::NotApplied => {
                let words = match (prev, locked) {
                    (Some(Status::Approved), true) => "<b>You</b> approved, but the rows were locked by another session".to_string(),
                    (Some(Status::Approved), false) if crate::engine::words::not_applied_as_seen(view.engine.as_deref(), Status::NotApplied, view.status_reason.as_deref()) => {
                        format!("<b>You</b> approved; Chopmark then read {db}: most likely not written")
                    }
                    (Some(Status::Approved), false) if crate::engine::words::not_applied_this_attempt(view.engine.as_deref(), Status::NotApplied, view.status_reason.as_deref()) => {
                        "<b>You</b> approved; this attempt wrote nothing".to_string()
                    }
                    (Some(Status::Approved), false) => "<b>You</b> approved, but it was not written".to_string(),
                    (Some(Status::Unknown), _) if crate::engine::words::not_applied_as_seen(view.engine.as_deref(), Status::NotApplied, view.status_reason.as_deref()) => {
                        format!("Chopmark read {db}: most likely not written")
                    }
                    (Some(Status::Unknown), _) => format!("Chopmark found the commit did not reach {db}. Nothing was written"),
                    _ => "Not written".to_string(),
                };
                items.push((at, "warn", icon::WARN_SM, words));
            }
            // Ruling R34 of the owner's decisions: on MySQL Chopmark does not read the database "to
            // find out"; the reason says what can happen.
            Status::Unknown if view.engine.as_deref() == Some(crate::engine::MYSQL) => items.push((at, "warn", icon::WARN_SM, "Chopmark did not learn whether it was written".to_string())),
            Status::Unknown => {
                let words = match pg_unknown_entry(e.note.as_deref()) {
                    PgUnknown::CannotDecide => format!("Chopmark cannot decide from what {db} holds whether it was written"),
                    PgUnknown::NoCommit => format!("Chopmark could not tell from chopmark.applied in {db} whether it was written"),
                    PgUnknown::Stopped => "Chopmark stopped while writing it".to_string(),
                    // Release 0.3.0's words, but not beside a state Chopmark cannot decide, where
                    // they would read as if recovery were still waiting for an answer (ruling E2).
                    PgUnknown::ReplyLost if now_cannot_decide => "Chopmark got no reply it could trust to the commit".to_string(),
                    PgUnknown::Other if now_cannot_decide => "Chopmark did not learn whether it was written".to_string(),
                    PgUnknown::ReplyLost | PgUnknown::Other => format!("{db} did not answer after the commit was sent"),
                };
                items.push((at, "warn", icon::WARN_SM, words))
            }
        }
    }
    // What holds now.
    match view.status {
        Status::Pending => items.push((None, "", icon::WAIT_SM, "Waiting for your decision".into())),
        // Ruling R1 of the owner's decisions: what the person recorded, when, and nothing after it.
        Status::Unknown if view.closed.is_some() => {
            let closed = view.closed.as_ref().expect("closed");
            // Ruling R47 of the owner's decisions: the banner's subject, as far as Chopmark knows.
            items.push((Some(closed.recorded_at.as_str()), "", icon::CHECK_SM, closed_lead(closed.recorded).into()));
        }
        // Ruling U5 of the page states: the chip's words, where Chopmark has stopped settling it.
        Status::Unknown if now_cannot_decide => items.push((None, "warn", icon::WARN_SM, "Chopmark cannot decide this from the database. A person must look".into())),
        Status::Unknown => items.push((None, "", icon::CLOCK_SM, "Checking whether the rows were written".into())),
        Status::Stale | Status::NotApplied => match cx.dismissed.as_deref() {
            Some(at) => items.push((Some(at), "", icon::CHECK_SM, "<b>You</b> dismissed it from the Inbox".into())),
            None => {
                let recent = decided_at(view, view.status).and_then(ms_from).is_some_and(|at| cx.now_ms - at <= 86_400_000);
                if recent {
                    items.push((None, "", icon::WAIT_SM, "In your Inbox under Needs a look until you dismiss it, or for a day".into()));
                }
            }
        },
        _ => {}
    }
    let items: String = items
        .iter()
        .map(|(at, class, svg, words)| {
            let (t, title) = match at.and_then(|a| ms_from(a)) {
                Some(ms) => {
                    let l = crate::util::local_time(ms);
                    (format!("{:02}:{:02}:{:02}", l.hour, l.minute, l.second), crate::app::full_time_ms(ms))
                }
                None => ("Now".to_string(), String::new()),
            };
            let title = if title.is_empty() { String::new() } else { format!(" title=\"{}\"", esc(&title)) };
            format!("<li class=\"tl\"><span class=\"tl-dot {class}\">{svg}</span><span class=\"tl-t\"{title}>{}</span><span class=\"tl-x\">{words}</span></li>", esc(&t))
        })
        .collect();
    format!("<section class=\"sec\" aria-labelledby=\"tlH\"><div class=\"sec-h\"><h3 id=\"tlH\">Timeline</h3></div><ol class=\"timeline\">{items}</ol></section>")
}

fn ms_from(iso: &str) -> Option<i64> {
    crate::util::ms_from_iso(iso)
}

/// Technical details, folded: the ids, the fingerprint, the database, the counts, and the
/// receipt's whole record for an applied change.
fn technical(view: &ChangeView, agent: Option<&str>) -> String {
    let id = &view.database_identity;
    let kv = |k: &str, v: String| format!("<dt>{k}</dt><dd>{v}</dd>");
    let mut rows = kv("Change id", format!("<span class=\"mono\">{}</span>{}", esc(&view.change_id), copy_button(&view.change_id, "Change id", "Copy change id", true)));
    rows.push_str(&format!(
        "<dt>Fingerprint</dt><dd class=\"fp\"><span class=\"fp-v\"><code class=\"digest\">{}</code>{}</span><span class=\"hint\">A short code made from exactly the rows shown. It is different if any value is different. The receipt carries the same code.</span></dd>",
        esc(&view.digest),
        copy_button(&view.digest, "Fingerprint", "Copy fingerprint", true)
    ));
    let by = format!(" by {}", agent_words(agent, false));
    rows.push_str(&kv("Proposed", format!("{}{by}", esc(&crate::app::full_time(&view.created_at)))));
    rows.push_str(&kv("Table", shown_markup(&view.table)));
    rows.push_str(&kv(
        "Database",
        format!(
            "<span class=\"mono\"><span class=\"v\">{}</span></span> on <span class=\"mono\">{}:{}</span>",
            text_markup(&id.database),
            esc(&view.database_host),
            esc(&view.database_port)
        ),
    ));
    rows.push_str(&kv(
        "Database identity",
        (words_for(view.engine.as_deref()).identity_markup)(id),
    ));
    rows.push_str(&kv("Cells asked", view.counts.asked_cells.to_string()));
    rows.push_str(&kv("Stored differently than asked", view.counts.stored_differently.to_string()));
    rows.push_str(&kv(if view.action == Action::Insert { "Filled by the database with a value" } else { "Changed by the database" }, view.counts.changed_by_database.to_string()));
    if view.status == Status::Stale
        && let Some(reason) = &view.status_reason
    {
        rows.push_str(&kv("What changed", prose_markup(reason)));
    }
    if view.rows.iter().any(|r| r.changed.iter().any(|c| c.filled == Some("sequence"))) {
        let until = if view.status == Status::Pending { " Nothing is written to the table until you approve." } else { "" };
        let words = words_for(view.engine.as_deref());
        rows.push_str(&format!("<dt>{}</dt><dd data-sequence=\"true\">{}{until}</dd>", words.numbers_title, words.numbers_fact));
    }
    if let Some(r) = &view.receipt {
        if let Some(e) = &r.execution {
            let place = words_for(view.engine.as_deref()).marker_place;
            let learned = match e.learned_from.as_str() {
                "commit reply" => "Applied. The database confirmed the commit.".to_string(),
                "recovery" => format!("Applied. Chopmark learned it afterwards, from its marker row in {place}."),
                _ => format!("Applied by an earlier attempt: Chopmark found its marker row in {place}."),
            };
            rows.push_str(&kv("Outcome", learned));
            rows.push_str(&kv("Committed, database clock (UTC)", format!("<span class=\"mono\">{}</span>", esc(&e.transaction_time))));
            let digests: String = e
                .row_digests
                .iter()
                .map(|d| {
                    // The key's text with text tokens: a direction-changing character cannot
                    // reorder the line or the digest beside it (design section 26.14, C5).
                    let key = d.key.0.iter().map(|(k, v)| format!("{} {}", plain_tokens(k), plain_tokens(v))).collect::<Vec<_>>().join(", ");
                    format!("<span class=\"rd\"><span>{}</span> <code class=\"digest\">{}</code></span>", esc(&key), esc(&d.digest))
                })
                .collect();
            rows.push_str(&kv(&format!("Row digests, {} as read back", plural(e.row_digests.len(), "row", "rows")), format!("<span class=\"rds\">{digests}</span>")));
        }
        if let Some(a) = &r.authorisation {
            let note = if a.method == "passphrase" {
                "Approved with the passphrase, not a key. This shows that someone who knew the passphrase approved this digest. It does not show who.".to_string()
            } else {
                prose_markup(&a.note)
            };
            rows.push_str(&kv("Approved", format!("By passphrase, as {}, at {}", esc(&a.approver), esc(&crate::app::full_time(&a.approved_at)))));
            rows.push_str(&kv("Approved digest", format!("<code class=\"digest\">{}</code>", esc(&a.digest))));
            rows.push_str(&kv("Note", note));
        }
    }
    format!(
        "<details class=\"tech\"><summary>{}Technical details<span class=\"sub\">change id, fingerprint, the database</span></summary><div class=\"tech-body\"><dl class=\"kv\">{rows}</dl></div></details>",
        icon::RIGHT.replace("class=\"i\"", "class=\"i chev\"")
    )
}

// ---- the decision bar -------------------------------------------------------------------------

/// "Approve 3 rows", "Delete 2 rows": the bar's main button, and the words while writing.
fn approve_words(view: &ChangeView) -> (String, String, String) {
    let rows = plural(view.counts.rows, "row", "rows");
    match view.action {
        Action::Delete => (format!("Delete {rows}"), format!("Delete {rows}"), format!("Deleting {rows}…")),
        _ => (format!("Approve {rows}"), format!("Write {rows}"), format!("Writing {rows}…")),
    }
}

fn kbd(key: &str) -> String {
    format!("<kbd class=\"k1\" aria-hidden=\"true\">{key}</kbd>")
}

/// The decision bar of a change in the Inbox (design section 26.7). The bar and its forms carry
/// the change's id, as the detail pane does: the script swaps a bar alone only into a pane of
/// the same change, and stops a form whose id is not the pane's (design section 26.14).
/// `cannot_undo`: a change Chopmark cannot undo, said again at decision time (C7).
fn bar(view: &ChangeView, cx: &DetailContext, flag_count: usize, cannot_undo: bool) -> String {
    let id = &view.change_id;
    let cols = cx.cols(view);
    let idle_href = cx.here(id, None, cx.asked.page, cols);
    let wrap = |inner: String| format!("<div id=\"decide\" class=\"decide-wrap\" role=\"region\" aria-label=\"Decision\" data-id=\"{}\">{inner}</div>", esc(id));
    let destroy = view.action == Action::Delete;
    let (approve, write, writing) = approve_words(view);
    // What cannot be had back once it is written, said before the passphrase: a change Chopmark
    // cannot undo (C7), and an insert on MySQL, whose undo would delete rows (ruling R4 of the
    // owner's decisions).
    let mysql_insert = view.engine.as_deref() == Some(crate::engine::MYSQL) && view.action == Action::Insert;
    let undo_lead = if cannot_undo {
        Some("Cannot be undone.")
    } else if mysql_insert {
        Some(MYSQL_INSERT_LEAD)
    } else {
        None
    };
    let (try_error, message_error) = match &cx.error {
        Some(BarError::Try(e)) => (Some(e), None),
        Some(BarError::Message(m)) => (None, Some(m.as_str())),
        _ => (None, None),
    };
    // The passphrase field: one place, one width, the error in the label's place.
    let field = |label: &str, autofocus: bool| {
        let (class, attrs, err) = match try_error {
            None => ("pass", String::new(), String::new()),
            Some(e @ TryError::Wrong { .. }) => (
                "pass err",
                " aria-invalid=\"true\" aria-describedby=\"decide-err\"".to_string(),
                format!("<span class=\"one perr\" id=\"decide-err\" tabindex=\"-1\">{}</span>", esc(&e.words())),
            ),
            Some(e @ TryError::Wait { seconds }) => (
                "pass err off",
                " aria-invalid=\"true\" aria-describedby=\"decide-err\" disabled".to_string(),
                format!("<span class=\"one perr\" id=\"decide-err\" tabindex=\"-1\" data-wait=\"{seconds}\">{}</span>", esc(&e.words())),
            ),
        };
        let label_class = if err.is_empty() { "one" } else { "one vh" };
        let focus = if autofocus || try_error.is_some() { " autofocus" } else { "" };
        (
            format!("<label class=\"{label_class}\" for=\"passphrase\">{label}</label>{err}"),
            format!("<span class=\"{class}\">{}<input id=\"passphrase\" name=\"passphrase\" type=\"password\" autocomplete=\"current-password\" required{focus}{attrs}></span>", icon::KEY_SM),
        )
    };
    let hidden = |name: &str, value: &str| format!("<input type=\"hidden\" name=\"{name}\" value=\"{}\">", esc(value));
    let off = if matches!(try_error, Some(TryError::Wait { .. })) { " disabled" } else { "" };
    let say_err = try_error.map(|e| format!(" data-say=\"{}\"", esc(&e.words()))).unwrap_or_default();
    if view.status == Status::Pending {
        // Ruling U2 of the page states: while deciding is off, ?decide=approve shows the off bar,
        // never the passphrase form. Ruling R2 of the owner's decisions: a rejection needs no
        // database, so ?decide=reject shows the rejection's form as at any other time.
        let inner = match cx.asked.mode {
            Some(Mode::Approve) if cx.reachable && view.record_changed.is_none() => {
                let words = if destroy { format!("delete {}", plural(view.counts.rows, "row", "rows")) } else { format!("write {}", plural(view.counts.rows, "row", "rows")) };
                // What to weigh comes first, as in the idle bar: what cannot be undone (C7, R4)
                // and the flagged values (walk-through F19), so a flagged change is not as quick
                // to approve as a clean one.
                let mut lead = String::new();
                if let Some(undo) = undo_lead {
                    lead.push_str(undo);
                    lead.push(' ');
                }
                if flag_count > 0 {
                    lead.push_str(&format!("{}. ", plural(flag_count, "flagged value", "flagged values")));
                }
                let words = format!("{lead}Passphrase to {words}");
                let (label, input) = field(&words, true);
                format!(
                    "<form class=\"decide enter\" data-mode=\"approve\" method=\"post\" action=\"{}changes/{}/approve\" data-writing=\"{}\" data-writing-info=\"Checking the rows are unchanged, then writing in one transaction.\" data-say-writing=\"{}\"{say_err} data-id=\"{}\">{}{}<div class=\"decide-in\"><div class=\"decide-info{}\"><span class=\"slot\">{}</span>{label}<a class=\"link ph-cancel hit\" href=\"{idle_href}\" data-act=\"cancel\">Cancel</a></div>{input}<div class=\"decide-actions\"><a class=\"btn lg ghost dk-cancel\" href=\"{idle_href}\" data-act=\"cancel\" data-keys=\"Escape\">Cancel {}</a><button type=\"submit\" class=\"btn lg {}\"{off}>{write} <kbd aria-hidden=\"true\">↵</kbd></button></div></div></form>",
                    esc(cx.root),
                    esc(id),
                    esc(&writing),
                    esc(&format!("{}.", writing.trim_end_matches('…'))),
                    esc(id),
                    hidden("csrf", cx.csrf),
                    hidden("digest", &view.digest),
                    if try_error.is_some() {
                        " err"
                    } else if flag_count > 0 || undo_lead.is_some() {
                        " warn"
                    } else if destroy {
                        " bad"
                    } else {
                        ""
                    },
                    // The warning sign after a wrong passphrase, as for flags (craft S3).
                    if flag_count > 0 || undo_lead.is_some() || try_error.is_some() { icon::WARN } else { icon::LOCK },
                    kbd("Esc"),
                    if destroy { "destroy" } else { "primary" },
                )
            }
            Some(Mode::Reject) => {
                let (label, input) = field("Passphrase to reject", false);
                let msg_err = message_error.map(|m| format!("<p class=\"perr\" id=\"message-err\">{}</p>", esc(m))).unwrap_or_default();
                let msg_attrs = if message_error.is_some() { " aria-invalid=\"true\" aria-describedby=\"rejNote message-err\"" } else { " aria-describedby=\"rejNote\"" };
                let focus = if try_error.is_none() { " autofocus" } else { "" };
                format!(
                    "<form class=\"decide reject\" data-mode=\"reject\" method=\"post\" action=\"{}changes/{}/reject\"{say_err} data-id=\"{}\">{}{}<div class=\"decide-in\"><div class=\"rej\"><label for=\"message\">Message for the agent <span>optional</span></label><textarea id=\"message\" name=\"message\" rows=\"3\" maxlength=\"500\" autocomplete=\"off\" placeholder=\"Tell the agent what to change, or leave empty\"{msg_attrs}{focus}>\n{}</textarea><p id=\"rejNote\">{who} sees this the next time it checks the change. The message waits with the change until then. Nothing is written. Up to 500 characters.</p>{msg_err}</div><div class=\"rej-pass\"><div class=\"decide-info{}\">{label}</div>{input}</div><div class=\"decide-actions\"><a class=\"btn lg ghost\" href=\"{idle_href}\" data-act=\"cancel\" data-keys=\"Escape\">Cancel {esc_key}</a><button type=\"submit\" class=\"btn lg danger\" data-keys=\"Meta+Enter Control+Enter\"{off}>{cross}Reject change {send_key}</button></div></div></form>",
                    esc(cx.root),
                    esc(id),
                    esc(id),
                    hidden("csrf", cx.csrf),
                    hidden("digest", &view.digest),
                    esc(&cx.message),
                    if try_error.is_some() { " err" } else { "" },
                    who = agent_words(cx.agent_name.as_deref(), true),
                    esc_key = kbd("Esc"),
                    // The mock's × and its keycap (craft S2). The keys work only with the script,
                    // which writes ⌘↵ on a Mac (`kbd.mod`).
                    cross = icon::CROSS,
                    send_key = "<kbd class=\"k1 mod\" aria-hidden=\"true\">Ctrl ↵</kbd>",
                )
            }
            // Ruling R6-DIGEST-1: Approve is shown off and says why; Reject closes the change.
            _ if view.record_changed.is_some() => format!(
                "<div class=\"decide\" data-mode=\"idle\"><div class=\"decide-in\"><div class=\"decide-info warn\">{}<span class=\"one\" id=\"offWhy\"><b>Cannot be approved.</b> Its record was changed after it was made.</span></div><div class=\"decide-actions\"><a class=\"btn lg\" href=\"{}\" data-act=\"reject\" data-keys=\"R\">Reject {}</a><button class=\"btn lg {}\" type=\"button\" aria-disabled=\"true\" aria-describedby=\"offWhy\" data-act=\"off\">{approve}</button></div></div></div>",
                icon::WARN,
                cx.here(id, Some(Mode::Reject), cx.asked.page, cols),
                kbd("R"),
                if destroy { "destroy" } else { "primary" },
            ),
            _ if !cx.reachable => {
                // Deciding is off (design section 26.12): Approve is shown off and says why;
                // Reject is live, since a rejection needs no database (ruling R2 of the owner's
                // decisions). The script's health poll brings Approve back.
                let db = text_markup(&view.database_identity.database);
                // Ruling F1 of round P3: serve refuses the database's sessions until it is started
                // again. Ruling U1 of the page states: a bold lead and one sentence, the twin of
                // "not reachable"; the whole explanation stands on the Database page. Pressing
                // Approve says the sentence (`aria-describedby`), in either state.
                let (why, act) = match &cx.refused {
                    Some(_) => (format!("<b><span class=\"v\">{db}</span>: {REFUSED_LEAD}</b> {REFUSED_DECIDE}"), "refused"),
                    None => (format!("<b><span class=\"v\">{db}</span> is not reachable.</b> {DOWN_DECIDE}"), "off"),
                };
                format!(
                    "<div class=\"decide\" data-mode=\"idle\" data-unreachable=\"true\"><div class=\"decide-in\"><div class=\"decide-info warn\">{}<span class=\"one\" id=\"offWhy\">{why}</span></div><div class=\"decide-actions\"><a class=\"btn lg\" href=\"{}\" data-act=\"reject\" data-keys=\"R\">Reject {}</a><button class=\"btn lg {}\" type=\"button\" aria-disabled=\"true\" aria-describedby=\"offWhy\" data-act=\"{act}\">{approve}</button></div></div></div>",
                    icon::WARN,
                    cx.here(id, Some(Mode::Reject), cx.asked.page, cols),
                    kbd("R"),
                    if destroy { "destroy" } else { "primary" },
                )
            }
            _ => {
                // One transaction; when the rows are paged, how many are not on this page (C4);
                // what cannot be undone first (C7, R4).
                let one = match off_page(view, cx) {
                    Some(off) => format!("One transaction. {off}"),
                    None => "One transaction, exactly as shown.".to_string(),
                };
                let lead = match (undo_lead, flag_count) {
                    (Some(undo), 0) => format!("<b>{undo}</b> "),
                    (Some(undo), n) => format!("<b>{undo} {}.</b> ", plural(n, "flagged value", "flagged values")),
                    (None, 0) => String::new(),
                    (None, n) => format!("<b>{}.</b> ", plural(n, "flagged value", "flagged values")),
                };
                let info = if lead.is_empty() && destroy {
                    format!("<div class=\"decide-info bad\">{}<span class=\"one\">{one} Asks for your passphrase.</span></div>", icon::TRASH)
                } else if lead.is_empty() {
                    format!("<div class=\"decide-info\">{}<span class=\"one\">{one} Asks for your passphrase.</span></div>", icon::SHIELD)
                } else {
                    format!("<div class=\"decide-info warn\">{}<span class=\"one\">{lead}{one}</span></div>", icon::WARN)
                };
                format!(
                    "<div class=\"decide\" data-mode=\"idle\"><div class=\"decide-in\">{info}<div class=\"decide-actions\"><a class=\"btn lg\" href=\"{}\" data-act=\"reject\" data-keys=\"R\">Reject {}</a><a class=\"btn lg {}\" href=\"{}\" data-act=\"approve\" data-keys=\"A\">{approve} {}</a></div></div></div>",
                    cx.here(id, Some(Mode::Reject), cx.asked.page, cols),
                    kbd("R"),
                    if destroy { "destroy" } else { "primary" },
                    cx.here(id, Some(Mode::Approve), cx.asked.page, cols),
                    kbd("A"),
                )
            }
        };
        return wrap(inner);
    }
    // Ruling R1 of the owner's decisions: a change Chopmark cannot decide, that no person has
    // closed, is closed by a person with one of three actions, each taken like a decision. Each
    // is a link that opens its passphrase step in the bar, as Approve does, so it works without
    // the page script. Never on a change Chopmark is still settling.
    let open_cannot = cannot_decide_view(view) && view.closed.is_none();
    if open_cannot && let Some(Mode::Close(recorded)) = cx.asked.mode {
        let (words, submit, weight) = close_words(recorded);
        let (label, input) = field(words, true);
        // Ruling R52 of the owner's decisions (Addendum 11): the same "working" feedback as the
        // other decisions. Ruling R54: each submit takes the weight of what it permits.
        return wrap(format!(
            "<form class=\"decide enter\" data-mode=\"close\" method=\"post\" action=\"{}changes/{}/close\" data-writing=\"Recording…\" data-say-writing=\"Recording.\"{say_err} data-id=\"{}\">{}{}{}<div class=\"decide-in\"><div class=\"decide-info{}\"><span class=\"slot\">{}</span>{label}<a class=\"link ph-cancel hit\" href=\"{idle_href}\" data-act=\"cancel\">Cancel</a></div>{input}<div class=\"decide-actions\"><a class=\"btn lg ghost dk-cancel\" href=\"{idle_href}\" data-act=\"cancel\" data-keys=\"Escape\">Cancel {}</a><button type=\"submit\" class=\"{weight}\"{off}>{submit} <kbd aria-hidden=\"true\">↵</kbd></button></div></div></form>",
            esc(cx.root),
            esc(id),
            esc(id),
            hidden("csrf", cx.csrf),
            hidden("digest", &view.digest),
            hidden("recorded", recorded.form_word()),
            if try_error.is_some() { " err" } else { " warn" },
            icon::WARN,
            kbd("Esc"),
        ));
    }
    // A decided change: what happened, and the way on.
    let next = cx.next_waiting.as_ref().map(|n| format!("{}changes/{}", esc(cx.root), esc(n)));
    let locked = crate::store::was_locked(view.status, view.status_reason.as_deref());
    let can_dismiss = matches!(view.status, Status::Stale | Status::NotApplied) && cx.dismissed.is_none();
    let then = if can_dismiss { ", then dismiss it from the Inbox. History keeps it." } else { "." };
    let stale_words = format!(" Copy the message for the agent{then}");
    let locked_words = format!(" The rows were locked. Copy the message for the agent{then}");
    let closed_words = view.closed.as_ref().map(|c| format!(" {}", closed_bar_words(&c.recorded)));
    let (class, words, extra, moves) = match view.status {
        Status::Applied if cx.asked.elsewhere && !cx.fresh => ("ok", "<b>Approved elsewhere.</b>", " Nothing more to do here.", false),
        Status::Rejected if cx.asked.elsewhere && !cx.fresh => ("bad", "<b>Rejected elsewhere.</b>", " Nothing more to do here.", false),
        Status::Applied => ("ok", "<b>Applied.</b>", "<span class=\"dk-only\"> The receipt stays in History.</span>", true),
        Status::Rejected => ("bad", "<b>Rejected.</b>", "<span class=\"dk-only\"> Nothing was written.</span>", true),
        Status::Stale => ("warn", "<b>Not applied.</b>", stale_words.as_str(), false),
        Status::NotApplied if locked => ("warn", "<b>Not applied.</b>", locked_words.as_str(), false),
        Status::NotApplied if crate::engine::words::not_applied_as_seen(view.engine.as_deref(), view.status, view.status_reason.as_deref()) => ("warn", "<b>Not applied.</b>", " Most likely not written.", false),
        Status::NotApplied if crate::engine::words::not_applied_this_attempt(view.engine.as_deref(), view.status, view.status_reason.as_deref()) => ("warn", "<b>Not applied.</b>", " This attempt wrote nothing.", false),
        Status::NotApplied => ("warn", "<b>Not applied.</b>", " Nothing was written.", false),
        // Ruling R1 of the owner's decisions: closed by a person; Chopmark's own status stays.
        Status::Unknown if closed_words.is_some() => ("warn", CLOSED_LEAD, closed_words.as_deref().unwrap_or(""), false),
        // Ruling E3: under "cannot decide" nothing promises that the change settles. Ruling R49 of
        // the owner's decisions: the instruction, on a phone too.
        Status::Unknown if crate::engine::words::cannot_decide(view.engine.as_deref(), view.status_reason.as_deref()) => ("warn", CANNOT_DECIDE_LEAD, " Look at the rows, then record what you found.", false),
        // Ruling R6 of the owner's decisions: a change Chopmark is still settling is not a warning.
        Status::Unknown => ("", "<b>Checking whether the rows were written.</b>", "<span class=\"dk-only\"> Approve and Reject are off until this settles.</span>", false),
        Status::Approved => ("warn", "<b>Writing.</b>", "<span class=\"dk-only\"> Approve and Reject are off until this settles.</span>", false),
        Status::Pending => unreachable!(),
    };
    let last = if next.is_none() && moves { "<span class=\"dk-only\"> That was the last change waiting.</span>" } else { extra };
    let fresh = cx.fresh && moves && next.is_some();
    let sw = if fresh { "<button class=\"mini-sw hit\" type=\"button\" data-act=\"automove\" aria-pressed=\"true\" hidden><span class=\"sw\"></span>Move on automatically</button>" } else { "" };
    let svg = match view.status {
        Status::Applied => icon::OK_CIRCLE,
        Status::Rejected => icon::X_CIRCLE,
        Status::Stale | Status::NotApplied => icon::WARN,
        // Ruling U5 of the page states: the warning sign, as the chip and the banner have it.
        Status::Unknown if cannot_decide_view(view) => icon::WARN,
        _ => icon::CLOCK,
    };
    let action = match &next {
        Some(href) => format!("<a class=\"btn lg primary\" href=\"{href}\" data-act=\"next\" data-keys=\"J\">Next change {}</a>", kbd("J")),
        None => format!("<a class=\"btn lg primary\" href=\"{}\" data-act=\"done\">Done</a>", esc(cx.root)),
    };
    let stay = if fresh { "<button class=\"btn lg ghost\" type=\"button\" data-act=\"stay\" data-keys=\"Escape\" hidden>Stay here <kbd aria-hidden=\"true\">Esc</kbd></button>" } else { "" };
    // Dismiss writes nothing to the database: a form of its own, with the session's
    // anti-forgery token and no passphrase (design section 26.12).
    let dismiss = if can_dismiss {
        format!(
            "<form class=\"dismiss\" method=\"post\" action=\"{}changes/{}/dismiss\" data-id=\"{}\"><input type=\"hidden\" name=\"csrf\" value=\"{}\"><button class=\"btn lg\" type=\"submit\" data-act=\"dismiss\">Dismiss</button></form>",
            esc(cx.root),
            esc(id),
            esc(id),
            esc(cx.csrf)
        )
    } else {
        String::new()
    };
    let stay = format!("{stay}{dismiss}");
    // Ruling R1: the three actions take the place of the way on; the list and the keys still move.
    let actions = if open_cannot {
        [crate::model::Recorded::Written, crate::model::Recorded::NotWritten, crate::model::Recorded::Dismissed]
            .into_iter()
            .map(|r| format!("<a class=\"btn lg\" href=\"{}\" data-act=\"close-{}\">{}</a>", cx.here(id, Some(Mode::Close(r)), cx.asked.page, cols), r.form_word(), close_action(r)))
            .collect::<String>()
    } else {
        format!("{stay}{action}")
    };
    let mode = match view.status {
        Status::Applied | Status::Rejected => "stay",
        Status::Stale | Status::NotApplied => "stale",
        Status::Unknown if view.closed.is_some() => "closed",
        Status::Unknown if open_cannot => "cannot",
        _ => "checking",
    };
    wrap(format!(
        "<div class=\"decide\" data-mode=\"{mode}\" data-status=\"{}\"{}><div class=\"decide-in\"><div class=\"decide-info {class}\">{svg}<span class=\"two\"><span class=\"one\" id=\"decInfo\">{words}{last}</span>{sw}</span></div><div class=\"decide-actions\">{actions}</div></div>{}</div>",
        esc(view.status.as_str()),
        if fresh { " data-fresh=\"true\"" } else { "" },
        if fresh { "<div class=\"cd\" hidden><i></i></div>" } else { "" }
    ))
}

/// The words of the three actions that close a change Chopmark cannot decide (ruling R1 of the
/// owner's decisions), as the ruling gives them.
fn close_action(recorded: crate::model::Recorded) -> &'static str {
    match recorded {
        crate::model::Recorded::Written => "It was written",
        crate::model::Recorded::NotWritten => "It was not written",
        crate::model::Recorded::Dismissed => "Dismiss",
    }
}

/// Ruling R1: what the bar says before the passphrase of each action (that it cannot be reopened;
/// before "It was not written", that a second proposal would write it twice if it was written after
/// all), its button, and the button's classes.
fn close_words(recorded: crate::model::Recorded) -> (&'static str, &'static str, &'static str) {
    match recorded {
        // Ruling R30 (audit A16-9): each recording button says what it records. Ruling R54 of the
        // owner's decisions: "it was written" keeps the primary weight; "it was not written", the
        // choice that permits a second write, takes Reject's.
        crate::model::Recorded::Written => ("This cannot be reopened in this build. Passphrase to record that it was written", "Record: it was written", "btn lg primary"),
        crate::model::Recorded::NotWritten => (
            "If it was written after all and the agent proposes it again, it is written twice. This cannot be reopened in this build. Passphrase to record that it was not written",
            "Record: it was not written",
            "btn lg danger",
        ),
        // Ruling R48: one verb, "Dismiss"; its step says what dismissing does and what the agent is
        // told. Ruling R54: neutral.
        crate::model::Recorded::Dismissed => (
            "Dismissing closes it without recording whether it was written. The agent is told not to propose it again and to ask you what you want. This cannot be reopened in this build. Passphrase to dismiss it",
            "Dismiss",
            "btn lg",
        ),
    }
}

/// The decision bar's lead for a change a person closed (ruling R1).
const CLOSED_LEAD: &str = "<b>Chopmark could not decide this.</b>";

/// The decision bar's words after CLOSED_LEAD (ruling R1).
fn closed_bar_words(recorded: &str) -> &'static str {
    match recorded {
        "written" => "A person recorded that it was written.",
        "not written" => "A person recorded that it was not written.",
        _ => "A person dismissed it without recording whether it was written.",
    }
}

/// A closed change's act, by whom as far as Chopmark knows (ruling R47 of the owner's decisions):
/// the lead of its banner and its Timeline's last entry. `recorded` as `ClosedView` names it.
pub fn closed_lead(recorded: &str) -> &'static str {
    match recorded {
        "written" => "A person recorded that it was written",
        "not written" => "A person recorded that it was not written",
        _ => "A person dismissed it without recording whether it was written",
    }
}

/// What a closed change's banner says the agent is told: one sentence, true to the `next_step` of
/// each act (`view::closed_next_step`; ruling R47 of the owner's decisions).
fn closed_told(recorded: &str) -> &'static str {
    match recorded {
        "written" => "The agent is told that it was written and not to propose it again.",
        "not written" => "The agent is told that it was not written, and to propose it again only if you ask.",
        _ => "The agent is told not to propose it again and to ask you what you want.",
    }
}

/// How a closed change's page title and the words said on load name its state (ruling R47 of the
/// owner's decisions); else the chip's words, in lower case.
pub fn state_words(view: &ChangeView) -> String {
    match view.closed.as_ref().map(|c| c.recorded) {
        Some("written") => "closed: recorded as written".into(),
        Some("not written") => "closed: recorded as not written".into(),
        Some(_) => "closed: dismissed".into(),
        None => crate::app::chip_of(view.status, cannot_decide_view(view)).2.to_lowercase(),
    }
}

/// What the live region says on the page after a close (ruling R1).
pub fn closed_say(recorded: crate::model::Recorded) -> &'static str {
    match recorded {
        crate::model::Recorded::Written => "Recorded that it was written. It has left Needs a look; History keeps it.",
        crate::model::Recorded::NotWritten => "Recorded that it was not written. It has left Needs a look; History keeps it.",
        crate::model::Recorded::Dismissed => "Dismissed. It has left Needs a look; History keeps it.",
    }
}

/// The lead a waiting insert on MySQL has before it is approved (ruling R4 of the owner's
/// decisions): undoing it would delete rows, which this build does not do on MySQL.
pub const MYSQL_INSERT_LEAD: &str = "Once written, it cannot be undone through Chopmark.";

/// The decision bar's words for a change Chopmark cannot decide from the database: a short bold
/// lead (ruling U5 of the page states), then the instruction (ruling R49 of the owner's decisions;
/// the banner keeps the title).
const CANNOT_DECIDE_LEAD: &str = "<b>Cannot decide.</b>";

/// The decision bar's bold lead after the database's name while serve refuses its sessions
/// (ruling U1 of the page states), and its one sentence: Reject works, approving waits (ruling R2
/// of the owner's decisions), short enough for one line at 1440 (ruling R6).
pub const REFUSED_LEAD: &str = "the server's version changed.";
pub const REFUSED_DECIDE: &str = "You can read and reject; approving waits until you restart serve.";
/// The same while the database does not answer the writer (ruling R2).
pub const DOWN_DECIDE: &str = "You can read and reject; approving waits until it is back.";

/// The heading of the answer to a decision posted while deciding is off (ruling U2 of the page
/// states).
pub const NOTHING_DECIDED: &str = "Nothing was decided.";

/// Why nothing was decided, after NOTHING_DECIDED, as markup: the state, that nothing was written
/// (ruling R6 of the owner's decisions), and that the change still waits. `refused`: serve refuses
/// the database's sessions, else the database does not answer. Only an approval gets this answer
/// (ruling R2).
pub fn off_words(view: &ChangeView, refused: bool) -> String {
    off_sentence(&format!("<span class=\"mono\"><span class=\"v\">{}</span></span>", text_markup(&view.database_identity.database)), refused)
}

/// The same words as text, after NOTHING_DECIDED: what the page script says on load (ruling R52 of
/// the owner's decisions, Addendum 11).
fn off_say(view: &ChangeView, refused: bool) -> String {
    format!("{NOTHING_DECIDED} {}", off_sentence(&plain_tokens(&view.database_identity.database), refused))
}

fn off_sentence(db: &str, refused: bool) -> String {
    if refused {
        format!("{db}: serve must be started again because the server's version changed. Nothing was written, and the change still waits for you.")
    } else {
        format!("{db} is not reachable. Nothing was written, and the change still waits for you; approve it when the database is back.")
    }
}

/// Whether a change is unknown and Chopmark cannot decide it from the database (ruling U5 of the
/// page states): it has stopped settling it by itself, and a person must look.
pub fn cannot_decide_view(view: &ChangeView) -> bool {
    view.status == Status::Unknown && crate::engine::words::cannot_decide(view.engine.as_deref(), view.status_reason.as_deref())
}

// ---- the pane -----------------------------------------------------------------------------------

/// A change's detail pane, and what the live region says when it is shown.
pub fn detail_pane(view: &ChangeView, cx: &DetailContext) -> (String, String) {
    let all = flags(view);
    let mut kinds: HashMap<(usize, usize), Vec<Kind>> = HashMap::new();
    for f in &all {
        if let Place::Cell { row, col } = f.place {
            kinds.entry((row, col)).or_default().push(f.kind.clone());
        }
    }
    let flag_count = all.iter().filter(|f| f.place != Place::Undo).count();
    let undo_flag = all.iter().find(|f| f.place == Place::Undo);
    let flagged_cols: Vec<usize> = all.iter().filter_map(|f| if let Place::Column(i) = f.place { Some(i) } else { None }).collect();
    let reason_flags: Vec<&Flag> = all.iter().filter(|f| f.place == Place::Reason).collect();
    let (chip_class, chip_svg, chip_word) = crate::app::chip_of(view.status, cannot_decide_view(view));
    // Ruling R55 of the owner's decisions: a closed change's chip is the neutral one; its words stay.
    let chip_class = if view.closed.is_some() { "" } else { chip_class };
    let back = if cx.in_history {
        format!("<a class=\"icon-btn back\" href=\"{}history\" aria-label=\"Back to History\">{}</a>", esc(cx.root), icon::BACK)
    } else {
        format!("<a class=\"icon-btn back\" href=\"{}\" aria-label=\"Back to Inbox\">{}</a>", esc(cx.root), icon::BACK)
    };
    let step = |to: &Option<String>, label: &str, key: &str, svg: &str| match to {
        Some(id) => format!("<a class=\"icon-btn\" href=\"{}\" data-act=\"{}\" aria-label=\"{label}\" data-keys=\"{key}\" title=\"{label}\">{svg}</a>", cx.href(id, &[]), key.to_lowercase()),
        None => format!("<span class=\"icon-btn off\" aria-hidden=\"true\">{svg}</span>"),
    };
    let pos = cx.position.map(|(i, n)| format!("<span class=\"dh-pos\">{i} of {n}</span>")).unwrap_or_default();
    let head = format!(
        "<header class=\"pane-head dh\"><div class=\"dh-in\">{back}<span class=\"mono dh-id\" title=\"{id}\">{short}</span>{copy}<span class=\"spacer\"></span>{pos}{prev}{next}</div></header>",
        id = esc(&view.change_id),
        short = esc(&short(&view.change_id)),
        copy = copy_button(&view.change_id, "Change id", "Copy change id", false),
        prev = step(&cx.prev, "Previous change", "K", icon::UP),
        next = step(&cx.next, "Next change", "J", icon::DOWN),
    );
    let top_error = match &cx.error {
        Some(BarError::Top(m)) => format!("<section class=\"banner bad\" aria-labelledby=\"errH\" role=\"alert\">{}<div><h3 id=\"errH\">{}</h3></div></section>", icon::X_CIRCLE, esc(m)),
        Some(BarError::Off(refused)) => {
            format!(
                "<section class=\"banner warn\" aria-labelledby=\"errH\" role=\"alert\" data-say=\"{}\">{}<div><h3 id=\"errH\">{NOTHING_DECIDED}</h3><p>{}</p></div></section>",
                esc(&off_say(view, *refused)),
                icon::WARN,
                off_words(view, *refused)
            )
        }
        _ => String::new(),
    };
    // "Proposed 2 min ago by agent `claude-code`" (design section 26.14, C2).
    let proposed = format!("Proposed {} by {}", esc(&crate::page::ago(&view.created_at, cx.now_ms)), agent_words(cx.agent_name.as_deref(), false));
    // The order of the design: a change that was not written (its rows had changed, or the
    // write did not happen) puts its rows, with the cells that moved, right under the banner,
    // then the reason, and has no facts; every other change has the reason and the facts
    // before its rows (design section 26.6).
    let rows = rows_section(view, cx, &kinds, &flagged_cols);
    let not_written = matches!(view.status, Status::Stale | Status::NotApplied);
    let reason = reason(view, &reason_flags, not_written, cx.agent_name.as_deref());
    let flags = flags_panel(view, &all, cx);
    let computed = computed_line(view);
    let middle = match view.status {
        Status::Stale | Status::NotApplied => format!("{rows}{reason}{computed}{flags}"),
        _ => format!("{reason}{}{computed}{flags}{rows}", facts(view, flag_count, undo_flag, cx.rows_estimate, cx.retention_days)),
    };
    let body = format!(
        "<div class=\"dbody\"><div class=\"d-meta\" data-status=\"{status}\"><span class=\"chip{chip_class}\">{chip_svg}{chip_word}</span><span title=\"{when}\">{proposed}</span><span class=\"vh\">, on {when}</span></div><h2 class=\"d-title\" id=\"dTitle\" tabindex=\"-1\" data-action=\"{action}\">{title}</h2>{sub}{top_error}{edited}{elsewhere}{outcome}{middle}{timeline}{tech}</div>",
        edited = record_changed(view),
        elsewhere = elsewhere(view, cx),
        status = esc(view.status.as_str()),
        when = esc(&crate::app::full_time(&view.created_at)),
        action = view.action.as_str(),
        title = title_markup(view),
        sub = summary(view, cx),
        outcome = outcome(view, cx),
        timeline = timeline(view, cx),
        tech = technical(view, cx.agent_name.as_deref()),
    );
    let bar = if cx.in_history { String::new() } else { bar(view, cx, flag_count, undo_flag.is_some()) };
    let label = if cx.in_history { "Record details" } else { "Change details" };
    // The address this pane is the page of (`data-here`): a page answered at a form's address
    // (.../approve after a wrong passphrase) is put back at it by the script, so that Back and
    // a reload ask for the change, never the form's address (design section 26.14, B8).
    let here = cx.here(&view.change_id, cx.asked.mode, cx.asked.page, cx.cols(view));
    let pane = format!(
        "<section class=\"detail-pane\" id=\"detail\" aria-labelledby=\"dTitle\" data-id=\"{}\" data-here=\"{here}\">{head}<div class=\"dscroll\" id=\"dscroll\" tabindex=\"0\" role=\"region\" aria-label=\"{label}\">{body}</div>{bar}</section>",
        esc(&view.change_id)
    );
    // What the live region says when this change is selected: "Update 4 rows in
    // public.notes, 2 of 9." In History, with its status.
    let mut say = title_text(view);
    if cx.in_history {
        say.push_str(&format!(", {}", state_words(view)));
    }
    if let Some((i, n)) = cx.position {
        say.push_str(&format!(", {i} of {n}"));
    }
    say.push('.');
    (pane, say)
}

/// What the live region says right after a decision, once (design section 26.8).
pub fn decided_words(view: &ChangeView) -> String {
    match view.status {
        Status::Applied => {
            let tx = view.receipt.as_ref().and_then(|r| r.execution.as_ref()).map(|e| e.transaction_id.clone()).unwrap_or_default();
            let done = match view.action {
                Action::Update => "written",
                Action::Insert => "inserted",
                Action::Delete => "deleted",
            };
            // An engine that gives no transaction id (MySQL) names none (plan 3.1).
            if tx.is_empty() {
                return format!("Applied. {} {done}.", plural(view.counts.rows, "row", "rows"));
            }
            format!("Applied. {} {done} in transaction {tx}.", plural(view.counts.rows, "row", "rows"))
        }
        Status::Rejected => "Rejected. Nothing was written.".into(),
        Status::Stale if crate::store::was_other_engine(view.status, view.status_reason.as_deref()) => {
            "Not applied. This change was reviewed on another kind of database, so Chopmark does not write it here. Nothing was written.".into()
        }
        Status::Stale => "Not applied. The rows changed after the agent proposed this. Nothing was written. The change stays in the Inbox under Needs a look.".into(),
        Status::NotApplied if crate::engine::words::not_applied_as_seen(view.engine.as_deref(), view.status, view.status_reason.as_deref()) => {
            "Not applied. Chopmark read the database: most likely not written.".into()
        }
        Status::NotApplied if crate::engine::words::not_applied_this_attempt(view.engine.as_deref(), view.status, view.status_reason.as_deref()) => {
            "Not applied. This attempt wrote nothing; whether the change was written before is not known.".into()
        }
        Status::NotApplied => "Not applied. Nothing was written.".into(),
        Status::Unknown if view.closed.is_some() => format!("Chopmark could not decide this. {}", closed_bar_words(view.closed.as_ref().map(|c| c.recorded).unwrap_or(""))),
        Status::Unknown if crate::engine::words::cannot_decide(view.engine.as_deref(), view.status_reason.as_deref()) => {
            format!("{}. A person must look.", crate::engine::words::CANNOT_DECIDE)
        }
        Status::Unknown if crate::engine::words::unknown_while_reading(view.engine.as_deref(), view.status, view.status_reason.as_deref()) => {
            // Ruling R34 of the owner's decisions: what can happen on MySQL, never that Chopmark finds out.
            format!("Chopmark does not know yet whether the rows were written. {} {}", crate::engine::words::MYSQL_IF_NO_MARKER, crate::engine::words::MYSQL_IF_MARKER)
        }
        Status::Unknown => "The database did not answer after the commit was sent. Chopmark is checking whether the rows were written. There is nothing to do.".into(),
        Status::Approved => "Approved. Chopmark is writing it now.".into(),
        Status::Pending => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{ChangeColumn, HistoryEntry, OrderedMap, RowImages};

    fn context(asked: Asked, error: Option<BarError>) -> DetailContext<'static> {
        DetailContext {
            root: "../",
            csrf: "tok\"en",
            now_ms: crate::util::now_ms(),
            retention_days: 30,
            recovery_interval_ms: 2000,
            asked,
            error,
            message: "kept <b>".into(),
            in_history: false,
            list_query: String::new(),
            position: Some((2, 9)),
            prev: Some("00000000-0000-4000-8000-0000000000a1".into()),
            next: None,
            fresh: false,
            next_waiting: None,
            reachable: true,
            refused: None,
            lock_timeout_ms: 3000,
            dismissed: None,
            rows_estimate: None,
            agent_name: None,
        }
    }

    fn render(change: &crate::model::Change, cx: &DetailContext) -> String {
        detail_pane(&crate::view::change_view(change, "u".into()), cx).0
    }

    fn update_change(rows: usize) -> crate::model::Change {
        let mut change = crate::store::tests::sample("00000000-0000-4000-8000-000000000012", Status::Pending, "2026-12-12T00:00:00.000Z");
        change.columns = ["id", "v", "w"].iter().map(|n| ChangeColumn { name: n.to_string(), type_name: "text".into() }).collect();
        change.primary_key = vec!["id".into()];
        let s = |v: &str| Some(v.to_string());
        change.rows = (0..rows)
            .map(|i| RowImages {
                key: OrderedMap(vec![("id".into(), i.to_string())]),
                after_key: OrderedMap(vec![("id".into(), i.to_string())]),
                asked: OrderedMap(vec![("v".into(), s("yy"))]),
                before: vec![s(&i.to_string()), s("x"), s("kept")],
                after: vec![s(&i.to_string()), s("yy"), s("kept")],
                filled: OrderedMap::default(),
            })
            .collect();
        change.history = vec![HistoryEntry { at: change.created_at.clone(), status: Status::Pending, note: Some("proposed".into()) }];
        change
    }

    /// Whether markup holds an attribute named `on<letters>`, an event handler.
    fn has_handler(html: &str) -> bool {
        html.split(" on").skip(1).any(|rest| {
            let n = rest.chars().take_while(|c| c.is_ascii_lowercase()).count();
            n > 0 && rest[n..].starts_with("=\"")
        })
    }

    /// Markup as text: tags removed, the entities the pages write decoded.
    fn text_of(markup: &str) -> String {
        let mut out = String::new();
        let mut tag = false;
        for c in markup.chars() {
            match c {
                '<' => tag = true,
                '>' => tag = false,
                _ if !tag => out.push(c),
                _ => {}
            }
        }
        out.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&#39;", "'").replace("&amp;", "&")
    }

    /// The words a pane itself writes (design section 24.13, M6; the old sheet's helper): its
    /// text without the values it shows (code elements, the agent's and the person's words in
    /// `.v`, names, the agent's name, the database's own message, the delete's undo sentence,
    /// the fields' text), and without the two places that keep a semicolon by design (the
    /// summary under the title, and the note on a cell that becomes empty text).
    fn own_words(html: &str) -> String {
        let mut text = html.to_string();
        let values: [(&str, &str); 9] = [
            ("<p class=\"d-sub", "p"),
            ("<span class=\"note flag\" data-becomes=\"empty\"", "span"),
            ("<code", "code"),
            ("<span class=\"v\"", "span"),
            ("<span class=\"name\"", "span"),
            ("<span class=\"mono an\"", "span"),
            ("<pre", "pre"),
            ("<span data-undo", "span"),
            ("<textarea", "textarea"),
        ];
        for (open, tag) in values {
            while let Some(start) = text.find(open) {
                // The end of the element, counting elements of the same tag inside it.
                let (mut depth, mut at) = (0usize, start);
                loop {
                    let next_open = text[at + 1..].find(&format!("<{tag}")).map(|i| i + at + 1);
                    let next_close = text[at + 1..].find(&format!("</{tag}>")).map(|i| i + at + 1).expect("closed");
                    match next_open {
                        Some(o) if o < next_close => {
                            depth += 1;
                            at = o;
                        }
                        _ => {
                            at = next_close;
                            if depth == 0 {
                                break;
                            }
                            depth -= 1;
                        }
                    }
                }
                text.replace_range(start..at + tag.len() + 3, " ");
            }
        }
        text_of(&text)
    }

    #[test]
    fn the_structure_checks_find_what_they_are_for() {
        // Audit E8: a check that cannot fail proves nothing. Each of these must be caught.
        assert!(has_handler("<a href=\"#\" onclick=\"x()\">") && has_handler("<div onmouseover=\"x\">"));
        assert!(!has_handler("<p>Not once their keys are used again.</p><span class=\"on\">") && !has_handler("<p>Run once.</p>"));
        assert_eq!(text_of("<th scope=\"col\"><span class=\"vh\">Row</span></th>"), "Row");
        assert_eq!(own_words("<p>Rows <code>a;b</code> stay<span class=\"v\">x;y</span>.</p>"), "Rows   stay .");
        for bad in ["<h2>t</h2><a onclick=\"x\">", "<h2>t</h2><div style=\"color:red\">", "<h2>t</h2><table aria-label=\"t\"><tr><th scope=\"col\"></th></tr></table>"] {
            assert!(std::panic::catch_unwind(|| assert_structure(bad, "bad")).is_err(), "not caught: {bad}");
        }
    }

    /// The structural rules a pane keeps in every status and mode.
    fn assert_structure(html: &str, what: &str) {
        assert_eq!(html.matches("<h1").count(), 0, "{what}: the page's one h1 is the list's");
        assert_eq!(html.matches("<h2").count(), 1, "{what}: the change's title is the pane's one h2");
        assert!(html.matches("type=\"password\"").count() <= 1, "{what}: at most one passphrase field");
        assert!(!html.to_ascii_lowercase().contains("<script"), "{what}: no script");
        // Fix round 1 (audit E8): the assertion here was always true (`&&` binds before `||`).
        assert!(!html.contains(" style=\""), "{what}: no style attribute");
        assert!(!has_handler(html), "{what}: no event handler attribute");
        assert!(!html.contains("formaction"), "{what}: no second action in a form");
        for form in html.split("<form").skip(1) {
            let form = &form[..form.find("</form>").expect("closed form")];
            assert_eq!(form.matches("<button").count(), 1, "{what}: one button in a form");
        }
        for table in html.split("<table").skip(1) {
            let open = &table[..table.find('>').unwrap()];
            assert!(open.contains("aria-label="), "{what}: a table without a name: {open}");
            let table = &table[..table.find("</table>").unwrap()];
            for th in table.split("<th").skip(1).filter(|th| th.starts_with(' ') || th.starts_with('>')) {
                assert!(th.starts_with(" class=\"g\" scope=") || th.starts_with(" scope="), "{what}: a header without scope: <th{}", &th[..th.len().min(60)]);
                // No empty header (the old sheet's structure test; audit E, section 4).
                let inner = &th[th.find('>').unwrap() + 1..th.find("</th>").expect("closed header")];
                assert!(!text_of(inner).trim().is_empty(), "{what}: an empty header: <th{}", &th[..th.len().min(80)]);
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

    #[test]
    fn every_status_and_mode_keeps_the_structure_and_its_chip() {
        for status in [Status::Pending, Status::Approved, Status::Applied, Status::Rejected, Status::Stale, Status::NotApplied, Status::Unknown] {
            let mut change = update_change(3);
            change.status = status;
            change.status_reason = Some("The database said no.".into());
            if status != Status::Pending {
                change.history.push(HistoryEntry { at: change.created_at.clone(), status, note: None });
            }
            for mode in [None, Some(Mode::Approve), Some(Mode::Reject)] {
                for history in [false, true] {
                    let mut cx = context(Asked { mode, page: 1, only_changed: false, ..Asked::default() }, None);
                    cx.in_history = history;
                    let html = render(&change, &cx);
                    let what = format!("{status:?} {mode:?} history={history}");
                    assert_structure(&html, &what);
                    let (_, _, word) = crate::app::chip_parts(status);
                    assert!(html.contains(&format!("data-status=\"{}\"><span class=\"chip", status.as_str())) && html.contains(&format!("{word}</span>")), "{what}");
                    // A decision form only on a pending change in the Inbox, in the mode asked for.
                    let pending = status == Status::Pending && !history;
                    assert_eq!(html.contains("name=\"digest\""), pending && mode.is_some(), "{what}");
                    assert_eq!(html.contains("name=\"message\""), pending && mode == Some(Mode::Reject), "{what}");
                    assert_eq!(html.contains("id=\"decide\""), !history, "{what}: History has no bar");
                    if pending && mode.is_none() {
                        let reject = html.find("data-act=\"reject\"").unwrap();
                        let approve = html.find("data-act=\"approve\"").unwrap();
                        assert!(reject < approve, "{what}: Reject, then Approve");
                        assert!(html.contains("href=\"../changes/00000000-0000-4000-8000-000000000012?decide=approve\""), "{what}: Approve is a link");
                    }
                    if status != Status::Pending {
                        for said in ["Approving", "to delete", "will be"] {
                            assert!(!html.contains(said), "{what}: a decided change says {said}");
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn the_forms_post_as_before_and_say_what_they_do() {
        let change = update_change(3);
        let approve = render(&change, &context(Asked { mode: Some(Mode::Approve), page: 1, only_changed: false, ..Asked::default() }, None));
        assert!(approve.contains("<form class=\"decide enter\" data-mode=\"approve\" method=\"post\" action=\"../changes/00000000-0000-4000-8000-000000000012/approve\""));
        assert!(approve.contains("<input type=\"hidden\" name=\"csrf\" value=\"tok&quot;en\">"));
        assert!(approve.contains("<label class=\"one\" for=\"passphrase\">Passphrase to write 3 rows</label>"));
        assert!(approve.contains("<input id=\"passphrase\" name=\"passphrase\" type=\"password\" autocomplete=\"current-password\" required autofocus>"));
        assert!(approve.contains(">Write 3 rows <kbd aria-hidden=\"true\">↵</kbd></button>"));
        assert!(!approve.contains("name=\"message\""), "an approval carries no message");
        let reject = render(&change, &context(Asked { mode: Some(Mode::Reject), page: 1, only_changed: false, ..Asked::default() }, None));
        assert!(reject.contains("action=\"../changes/00000000-0000-4000-8000-000000000012/reject\""));
        assert!(reject.contains("<label for=\"message\">Message for the agent <span>optional</span></label><textarea id=\"message\" name=\"message\" rows=\"3\" maxlength=\"500\" autocomplete=\"off\""));
        assert!(reject.contains(">\nkept &lt;b&gt;</textarea>"), "the kept message, escaped, after the line feed the parser drops");
        assert!(reject.contains("Passphrase to reject") && reject.contains(&format!(">{}Reject change <kbd class=\"k1 mod\" aria-hidden=\"true\">Ctrl ↵</kbd></button>", icon::CROSS)), "the mock's × and keycap (craft S2)");
        // The Esc hints need the script: they hide without it (accessibility review, at risk 6).
        assert!(reject.contains("data-act=\"cancel\" data-keys=\"Escape\">Cancel <kbd class=\"k1\" aria-hidden=\"true\">Esc</kbd></a>"));
        assert!(approve.contains("data-act=\"cancel\" data-keys=\"Escape\">Cancel <kbd class=\"k1\" aria-hidden=\"true\">Esc</kbd></a>"));
        assert!(!reject.contains("<kbd aria-hidden=\"true\">Esc</kbd>") && !approve.contains("<kbd aria-hidden=\"true\">Esc</kbd>"));
        // A wrong passphrase takes the label's place; the field says so.
        let wrong = render(&change, &context(Asked { mode: Some(Mode::Approve), page: 1, only_changed: false, ..Asked::default() }, Some(BarError::Try(TryError::Wrong { left: 4 }))));
        assert!(wrong.contains("<label class=\"one vh\" for=\"passphrase\">Passphrase to write 3 rows</label><span class=\"one perr\" id=\"decide-err\" tabindex=\"-1\">Wrong passphrase. 4 tries left.</span>"));
        assert!(wrong.contains("aria-invalid=\"true\" aria-describedby=\"decide-err\""));
        let wait = render(&change, &context(Asked { mode: Some(Mode::Approve), page: 1, only_changed: false, ..Asked::default() }, Some(BarError::Try(TryError::Wait { seconds: 587 }))));
        assert!(wait.contains("data-wait=\"587\">Too many tries. Wait 9 min 47 s.</span>"));
        assert!(wait.contains(" disabled>") && wait.contains("<span class=\"pass err off\">"));
        // A delete is the red variant.
        let mut delete = update_change(2);
        delete.action = Some(Action::Delete);
        for r in &mut delete.rows {
            r.after = vec![];
            r.asked = OrderedMap::default();
        }
        let idle = render(&delete, &context(Asked::default(), None));
        assert!(idle.contains("<a class=\"btn lg destroy\"") && idle.contains(">Delete 2 rows <kbd"));
        let pass = render(&delete, &context(Asked { mode: Some(Mode::Approve), page: 1, only_changed: false, ..Asked::default() }, None));
        assert!(pass.contains("Passphrase to delete 2 rows") && pass.contains("class=\"btn lg destroy\""));
    }

    #[test]
    fn a_value_keeps_its_exact_text_and_its_tokens_in_every_cell() {
        let mut change = update_change(1);
        change.rows[0].before[1] = Some("<b>\"x\"</b>".into());
        change.rows[0].after[1] = Some("zero\u{200b}width".into());
        change.rows[0].asked = OrderedMap(vec![("v".into(), Some("zero\u{200b}width".into()))]);
        let html = render(&change, &context(Asked::default(), None));
        assert!(html.contains("<code data-text=\"\" class=\"b\">&lt;b&gt;&quot;x&quot;&lt;/b&gt;</code>"), "{html}");
        assert!(html.contains("<code data-text=\"\" class=\"a\">zero<span class=\"tok\" data-u=\"U+200B\" title=\"a character that does not show\"><span class=\"vh\">\u{200b}</span></span>width</code>"));
        // The cell says "v: was ..., now ..." to a screen reader, and is flagged.
        assert!(html.contains("<span class=\"vh\">v: was </span>") && html.contains("<span class=\"vh\">, now </span>"));
        assert!(html.contains("<td class=\"c-chg flag\" data-col=\"v\" data-kind=\"asked\" id=\"c-0-1\" tabindex=\"-1\">"));
        // The flag is listed once, with its note, and leads to its cell.
        assert!(html.contains("<h3 id=\"flH\" tabindex=\"-1\">1 flagged value</h3>"));
        assert!(html.contains("<span class=\"note flag\" data-unseen=\"U+200B\">"));
        assert!(html.contains("href=\"#c-0-1\" data-act=\"show\">Show in table</a>"));
        // The bar says the count.
        assert!(html.contains("<b>1 flagged value.</b> One transaction, exactly as shown."));
    }

    #[test]
    fn the_rows_table_shows_unchanged_cells_grey_and_can_show_changed_columns_only() {
        let change = update_change(2);
        let html = render(&change, &context(Asked::default(), None));
        assert!(html.contains("<td class=\"u lbl qc\" data-col=\"w\" data-kind=\"unchanged\">"), "the cell the change leaves, the phone's label, in a quiet column");
        assert!(html.contains("<th scope=\"col\" class=\"u qc\" id=\"h-2\" tabindex=\"-1\" data-col=\"w\""), "a column's header can take the focus a flag's link gives it");
        assert!(html.contains("aria-pressed=\"false\" data-on=\"../changes/00000000-0000-4000-8000-000000000012?cols=changed\" data-off=\"../changes/00000000-0000-4000-8000-000000000012\"><span class=\"sw\"></span>Changed columns only</a>"));
        assert!(html.contains("href=\"../changes/00000000-0000-4000-8000-000000000012?cols=changed#rowsH\""), "it works without the script");
        assert!(html.contains("<p class=\"colnote cols\" id=\"colsLine\" hidden>"), "the line, hidden while every column shows");
        let only = render(&change, &context(Asked { mode: None, page: 1, only_changed: true, ..Asked::default() }, None));
        assert!(only.contains("<div class=\"tw only\"") && only.contains("aria-pressed=\"true\""));
        assert!(only.contains("<p class=\"colnote cols\" id=\"colsLine\"><svg") && only.contains("<span>Showing the changed column and the key. 1 unchanged column hidden <span class=\"sep\" aria-hidden=\"true\">·</span> <a class=\"link hit\" href=\"../changes/00000000-0000-4000-8000-000000000012#rowsH\" data-act=\"only\" data-to=\"all\">Show all</a></span></p>"));
        assert!(html.contains("<p class=\"d-sub\">Changes <b class=\"mono\"><span class=\"name\">v</span></b> on both rows. Nothing else changes.</p>"));
        assert!(html.contains("<b>All 2 rows make the same change.</b>"));
    }

    /// Every cell and header of a column, by its data-col, with its classes.
    fn column_classes(html: &str, col: &str) -> Vec<String> {
        html.split("<t").skip(1).filter(|c| c.starts_with('d') || c.starts_with('h')).filter_map(|c| {
            let open = &c[..c.find('>')?];
            open.contains(&format!("data-col=\"{col}\"")).then(|| open.split("class=\"").nth(1).map(|x| x[..x.find('"').unwrap()].to_string()).unwrap_or_default())
        }).collect()
    }

    #[test]
    fn changed_columns_only_hides_only_quiet_columns_and_is_on_by_default_for_a_wide_change() {
        // Design section 26.14: the switch really hides the unchanged columns, with the script
        // (the class it toggles) and without it (`cols=changed`), and never hides a key, a
        // changed cell or a flagged cell. Over 8 columns it is on unless `cols=all` is asked.
        let mut change = update_change(2);
        let names = ["id", "v", "w", "c3", "c4", "c5", "c6", "c7", "na\u{200b}me"];
        change.columns = names.iter().map(|n| ChangeColumn { name: n.to_string(), type_name: "text".into() }).collect();
        let s = |v: &str| Some(v.to_string());
        for (i, r) in change.rows.iter_mut().enumerate() {
            r.before = vec![s(&i.to_string()), s("x"), s("kept"), s("a"), s("b"), s("c"), s("d"), s("e"), s("f")];
            r.after = vec![s(&i.to_string()), s("yy"), s("kept"), s("a"), s("b"), s("c"), s("d"), s("e"), s("f")];
        }
        let html = render(&change, &context(Asked::default(), None));
        assert!(html.contains("<div class=\"tw only\""), "on by default: 9 columns");
        assert!(html.contains("<span>Showing the changed column and the key. 6 unchanged columns hidden"));
        for quiet in ["w", "c3", "c7"] {
            let classes = column_classes(&html, quiet);
            assert!(!classes.is_empty() && classes.iter().all(|c| c.split(' ').any(|x| x == "qc")), "{quiet}: {classes:?}");
        }
        for kept in ["id", "v", "na&#8203;me"] {
            let col = if kept.starts_with("na") { "na\u{200b}me" } else { kept };
            let classes = column_classes(&html, col);
            assert!(!classes.is_empty() && classes.iter().all(|c| !c.split(' ').any(|x| x == "qc")), "{kept} is never hidden: {classes:?}");
        }
        // The switch and the line lead to every column, and back.
        assert!(html.contains("href=\"../changes/00000000-0000-4000-8000-000000000012?cols=all#rowsH\" role=\"button\" data-act=\"only\" aria-pressed=\"true\""));
        let all = render(&change, &context(Asked::from_query(&HashMap::from([("cols".to_string(), "all".to_string())])), None));
        assert!(all.contains("<div class=\"tw\"") && all.contains("aria-pressed=\"false\"") && all.contains("id=\"colsLine\" hidden>"));
        assert!(all.contains("href=\"../changes/00000000-0000-4000-8000-000000000012?decide=approve&amp;cols=all\""), "the bar keeps every column");
        assert!(html.contains("href=\"../changes/00000000-0000-4000-8000-000000000012?decide=approve\""), "the default needs nothing in the address");
        // The stylesheet hides what the class marks, on a screen wide enough for the table.
        assert!(crate::style::CSS.contains(".tw.only .qc{display:none}"));
    }

    #[test]
    fn a_changed_key_shows_before_and_after_and_counts_as_a_changed_cell() {
        // Design section 26.14, C1: the old pages showed a changed key as a changed cell.
        let mut change = update_change(1);
        change.rows[0].after[0] = Some("100".into());
        change.rows[0].after_key = OrderedMap(vec![("id".into(), "100".into())]);
        change.rows[0].asked = OrderedMap(vec![("id".into(), Some("100".into()))]);
        change.rows[0].after[1] = Some("x".into());
        let html = render(&change, &context(Asked::default(), None));
        let row = &html[html.find("<tr class=\"\" id=\"row-0\">").unwrap()..];
        let row = &row[..row.find("</tr>").unwrap()];
        assert!(row.contains("<th scope=\"row\" class=\"k c-chg\" data-col=\"id\" data-kind=\"asked\" id=\"c-0-0\" tabindex=\"-1\">"), "{row}");
        assert!(row.contains("<span class=\"vh\">id: was </span><span class=\"del\"><code data-text=\"\" class=\"b\">0</code></span>"), "{row}");
        assert!(row.contains("<span class=\"ins\"><code data-text=\"\" class=\"a\">100</code></span>"), "the new key is in the row: {row}");
        assert!(html.contains("No hidden characters or look-alike letters in 1 changed cell"));
        // With a hidden character in the new key: flagged, its link leads to the key's cell.
        change.rows[0].after[0] = Some("10\u{200b}0".into());
        change.rows[0].asked = OrderedMap(vec![("id".into(), Some("10\u{200b}0".into()))]);
        let html = render(&change, &context(Asked::default(), None));
        assert!(html.contains("<th scope=\"row\" class=\"k c-chg flag\""));
        assert!(html.contains("href=\"#c-0-0\" data-act=\"show\">Show in table</a>"));
        assert!(html.contains("data-u=\"U+200B\""), "the token in the key's cell");
        // A composite key whose first column changes shows it too; the other key column stays.
        let mut ck = update_change(1);
        ck.columns = ["a", "b", "v"].iter().map(|n| ChangeColumn { name: n.to_string(), type_name: "integer".into() }).collect();
        ck.primary_key = vec!["a".into(), "b".into()];
        let s = |v: &str| Some(v.to_string());
        ck.rows[0].key = OrderedMap(vec![("a".into(), "1".into()), ("b".into(), "1".into())]);
        ck.rows[0].after_key = OrderedMap(vec![("a".into(), "9".into()), ("b".into(), "1".into())]);
        ck.rows[0].asked = OrderedMap(vec![("a".into(), s("9")), ("v".into(), s("moved"))]);
        ck.rows[0].before = vec![s("1"), s("1"), s("x")];
        ck.rows[0].after = vec![s("9"), s("1"), s("moved")];
        let html = render(&ck, &context(Asked::default(), None));
        assert!(html.contains("<code data-text=\"\" class=\"a\">9</code>"), "the new first key column");
        assert!(html.contains("in 2 changed cells"));
    }

    #[test]
    fn a_hidden_character_in_an_updates_key_is_flagged_and_the_page_never_says_there_is_none() {
        // Design section 26.14, C6.
        let mut change = update_change(1);
        change.rows[0].before[0] = Some("a\u{202e}b".into());
        change.rows[0].after[0] = Some("a\u{202e}b".into());
        change.rows[0].key = OrderedMap(vec![("id".into(), "a\u{202e}b".into())]);
        change.rows[0].after_key = change.rows[0].key.clone();
        let html = render(&change, &context(Asked::default(), None));
        assert!(!html.contains("No hidden characters"), "the all-clear is not said");
        assert!(html.contains("<th scope=\"row\" class=\"k flag\" data-col=\"id\" id=\"c-0-0\" tabindex=\"-1\">"), "the key is a flag's target");
        assert!(html.contains("<b>Hidden characters.</b>") && html.contains("href=\"#c-0-0\" data-act=\"show\""));
        assert!(html.contains("<b>1 flagged value.</b>"), "the bar counts it");
    }

    #[test]
    fn a_delete_chopmark_cannot_undo_is_named_in_the_panel_and_at_decision_time() {
        // Design section 26.14, C7 (and E10).
        let mut delete = update_change(1);
        delete.action = Some(Action::Delete);
        delete.rows[0].after = vec![];
        delete.rows[0].asked = OrderedMap::default();
        delete.undo_summary = Some("column id of public.cu takes numbers from a sequence that cannot give them back".into());
        let idle = render(&delete, &context(Asked::default(), None));
        let panel = &idle[idle.find("<section class=\"flags\"").expect("a panel")..];
        assert!(panel.contains("<h3 id=\"flH\" tabindex=\"-1\">Cannot be undone</h3>"));
        let first = &panel[panel.find("<div class=\"flag-row\"").unwrap()..];
        assert!(first.starts_with("<div class=\"flag-row\" data-flag=\"undo\"><span class=\"f-where\">This delete</span><span class=\"f-what\"><b>Cannot be undone.</b> "), "first: {}", &first[..200]);
        assert!(idle.contains("<div class=\"decide-info warn\">") && idle.contains("<b>Cannot be undone.</b> One transaction, exactly as shown."), "the bar says it");
        assert!(idle.contains("<div class=\"fact-l warn\">") && idle.contains("<div class=\"fact-v plain warn\"><span data-undo=\"none\">"), "the fact in the warning style");
        let approve = render(&delete, &context(Asked { mode: Some(Mode::Approve), ..Asked::default() }, None));
        assert!(approve.contains(">Cannot be undone. Passphrase to delete 1 row</label>"), "said again where the passphrase is typed");
        // A delete that can be undone says none of it.
        delete.undo_summary = None;
        let fine = render(&delete, &context(Asked { mode: Some(Mode::Approve), ..Asked::default() }, None));
        assert!(!fine.contains("Cannot be undone"));
    }

    #[test]
    fn paged_rows_say_how_many_are_not_on_this_page_in_the_bar_and_the_rows() {
        // Design section 26.14, C4: the old Decide section's sentence.
        let change = update_change(130);
        let first = render(&change, &context(Asked::default(), None));
        assert!(first.contains("<p class=\"off-page\">80 of the 130 rows are not on this page.</p>"));
        assert!(first.contains("One transaction. 80 of the 130 rows are not on this page. Asks for your passphrase."));
        assert!(!first.contains("exactly as shown"));
        let last = render(&change, &context(Asked { page: 3, ..Asked::default() }, None));
        assert!(last.contains("100 of the 130 rows are not on this page."));
        let one_off = render(&update_change(51), &context(Asked::default(), None));
        assert!(one_off.contains("1 of the 51 rows is not on this page."));
        assert!(!render(&update_change(50), &context(Asked::default(), None)).contains("not on this page"));
    }

    #[test]
    fn two_long_values_alike_for_their_first_120_characters_say_where_they_differ() {
        // Design section 26.14, C8: folded alone they would look the same.
        let mut change = update_change(1);
        change.rows[0].before[1] = Some(format!("{}Y", "A".repeat(130)));
        change.rows[0].after[1] = Some(format!("{}X", "A".repeat(130)));
        change.rows[0].asked = OrderedMap(vec![("v".into(), change.rows[0].after[1].clone())]);
        let html = render(&change, &context(Asked::default(), None));
        assert_eq!(html.matches("<div class=\"lv-diff\">Differs from character 131: <code>").count(), 2);
        assert!(html.contains(&format!("{}Y</code></div>", "A".repeat(16))) && html.contains(&format!("{}X</code></div>", "A".repeat(16))));
        // Both whole values stay in the page, in disclosures that work without the script.
        assert!(html.contains(&format!("{}Y</code></div></details>", "A".repeat(130))) || html.contains(&format!(">{}Y</code>", "A".repeat(130))));
        assert_eq!(html.matches("<details class=\"more\">").count(), 2);
        // Values that differ early need no such line.
        change.rows[0].after[1] = Some(format!("B{}", "A".repeat(130)));
        assert!(!render(&change, &context(Asked::default(), None)).contains("lv-diff"));
    }

    #[test]
    fn many_rows_are_paged_and_a_flag_on_another_page_links_there() {
        let mut change = update_change(120);
        change.rows[75].after[1] = Some(String::new());
        let html = render(&change, &context(Asked::default(), None));
        assert!(html.contains("<span>Rows 1 to 50 of 120</span>"));
        assert_eq!(html.matches("<tr class=\"\" id=\"row-").count(), 50);
        assert!(html.contains("href=\"../changes/00000000-0000-4000-8000-000000000012?page=2#c-75-1\" data-act=\"show\""), "{}", &html[html.find("flag-row").unwrap()..][..600]);
        let page2 = render(&change, &context(Asked { mode: None, page: 2, only_changed: false, ..Asked::default() }, None));
        assert!(page2.contains("id=\"c-75-1\"") && page2.contains("aria-current=\"page\">2</a>"));
    }

    #[test]
    fn a_new_row_and_a_row_to_delete_show_one_side_and_how_the_database_filled_it() {
        let mut change = update_change(1);
        change.action = Some(Action::Insert);
        change.columns.push(ChangeColumn { name: "made".into(), type_name: "timestamp".into() });
        change.rows[0].before = vec![];
        change.rows[0].after = vec![Some("7".into()), Some("<b>".into()), None, Some("2026-12-15 10:00:00".into())];
        change.rows[0].filled = OrderedMap(vec![("id".into(), "sequence".into()), ("w".into(), "null".into()), ("made".into(), "time".into())]);
        let html = render(&change, &context(Asked::default(), None));
        assert!(html.contains("Insert 1 row into <span class=\"mono\">"), "{html}");
        assert!(html.contains("<tr class=\"r-ins\" id=\"row-0\"><td class=\"g\"><span aria-hidden=\"true\">+</span><span class=\"vh\">new row 1</span></td>"));
        assert!(html.contains("<code data-text=\"\">7</code> <span class=\"pv\">from sequence</span></th>"), "{html}");
        assert!(html.contains("<code data-text=\"\">&lt;b&gt;</code></td>"));
        assert!(html.contains("<div class=\"fact-l\">Filled in by the database</div>"));
        assert!(html.contains("data-filled=\"time\">Not asked: the database set it when the change was proposed. Approving stores this same text, not the time of approval.</span>"));
        assert!(html.contains("<dd data-sequence=\"true\">Previewing this insert took numbers"));
        assert!(!html.contains("class=\"del\""), "a new row has no before side");
        // Which rows the database filled, as the mock says it (walk-through, sentence 3): a
        // sequence on every row says nothing more; a default names its rows.
        assert!(html.contains("<span class=\"ct\"><span class=\"name\">id</span></span><span class=\"n\">from sequence</span>"));
        assert!(html.contains("<span class=\"ct\"><span class=\"name\">w</span></span><span class=\"n\">no default, null, every row</span>"), "{html}");
        let mut two = change.clone();
        two.rows.push(two.rows[0].clone());
        two.rows[1].filled = OrderedMap(vec![("id".into(), "sequence".into())]);
        let html2 = render(&two, &context(Asked::default(), None));
        // The second row's time is left to the database without a time default: that row alone.
        assert!(html2.contains("<span class=\"name\">made</span></span><span class=\"n\">no default, null, row 2</span>") && html2.contains("<span class=\"n\">from sequence</span>"), "{html2}");
        change.status = Status::Applied;
        let applied = render(&change, &context(Asked::default(), None));
        assert!(applied.contains("Rows inserted") && applied.contains("Chopmark stored this same text"));
        change.status = Status::Pending;
        change.action = Some(Action::Delete);
        change.rows[0].before = change.rows[0].after.clone();
        change.rows[0].after = vec![];
        change.rows[0].filled = OrderedMap::default();
        change.rows[0].asked = OrderedMap::default();
        let html = render(&change, &context(Asked::default(), None));
        assert!(html.contains("<tr class=\"r-del\" id=\"row-0\">") && html.contains("<span class=\"vh\">row to delete 1</span>"));
        assert!(html.contains("<td class=\"\" data-col=\"v\" data-kind=\"deleted\" id=\"c-0-1\" tabindex=\"-1\">"));
        // How the rows come back, and when they cannot (design section 26.14).
        assert!(html.contains("<div class=\"fact-v plain\">Undo puts them back as shown: your agent proposes it from the receipt, and you approve it. Not once their keys are used again, or after 30 days.</div>"), "{html}");
        change.status = Status::Rejected;
        let rejected = render(&change, &context(Asked::default(), None));
        assert!(rejected.contains("Rows it would have deleted") && rejected.contains("row it would have deleted 1"));
    }

    #[test]
    fn the_agents_name_is_said_where_the_design_says_it_escaped_with_tokens_and_cut() {
        // Design sections 26.13 and 26.14 (C2): "Proposed ... by agent <name>", "Reason from
        // agent <name>", the Timeline, the Technical details, the reject form and the rejected
        // banner, Chopmark's own word always first. The name is the agent's own text: escaped,
        // its controls as tokens, at most 40 characters shown.
        let name = format!("<i>x</i>\u{7}{}", "n".repeat(60));
        let mut change = update_change(2);
        let mut cx = context(Asked { mode: Some(Mode::Reject), page: 1, only_changed: false, ..Asked::default() }, None);
        cx.agent_name = Some(name.clone());
        let html = render(&change, &cx);
        let shown = "<span class=\"mono an\">&lt;i&gt;x&lt;/i&gt;<span class=\"tok\" data-u=\"U+0007\" title=\"a character that does not show\"><span class=\"vh\">\u{7}</span></span>";
        assert!(html.contains(&format!(" ago by agent {shown}")), "the meta line");
        assert!(html.contains(&format!("<div class=\"r-by\">Reason from agent {shown}")), "the reason");
        assert!(html.contains(&format!("<b>Agent</b> {shown}")), "the Timeline");
        assert!(html.contains(" proposed this change</span>"));
        assert!(html.contains(&format!("<p id=\"rejNote\">Agent {shown}")) && html.contains("sees this the next time it checks the change. The message waits with the change until then. Nothing is written."), "the reject form");
        assert!(html.contains("<dt>Proposed</dt><dd>") && html.matches(&format!(" by agent {shown}")).count() == 2, "the meta line and the Technical details");
        // 9 characters, then 31 of the 60 n's: 40 shown.
        assert!(!html.contains("<i>x</i>") && !html.contains(&"n".repeat(32)), "escaped, and cut at 40 characters");
        assert!(html.contains(&format!("</span></span>{}<span class=\"ell\" aria-hidden=\"true\">…</span>", "n".repeat(31))));
        change.status = Status::Rejected;
        change.history.push(HistoryEntry { at: change.created_at.clone(), status: Status::Rejected, note: None });
        cx.asked = Asked::default();
        cx.in_history = true;
        let rejected = render(&change, &cx);
        assert!(rejected.contains(&format!("<p class=\"b-sm\">Agent {shown}")), "the rejected banner");
        // A client that names itself as Chopmark or as the person still reads as an agent.
        for spoof in ["Chopmark", "You"] {
            let mut cx = context(Asked { mode: Some(Mode::Reject), page: 1, only_changed: false, ..Asked::default() }, None);
            cx.agent_name = Some(spoof.into());
            let html = render(&update_change(1), &cx);
            assert!(html.contains(&format!("<div class=\"r-by\">Reason from agent <span class=\"mono an\">{spoof}</span></div>")), "{spoof}");
            assert!(html.contains(&format!("<b>Agent</b> <span class=\"mono an\">{spoof}</span> proposed this change")), "{spoof}");
            assert!(html.contains(&format!("<p id=\"rejNote\">Agent <span class=\"mono an\">{spoof}</span> sees this")), "{spoof}");
            assert!(!html.contains(&format!("<b>{spoof}</b>")) && !html.contains(&format!("{spoof}</span>’s reason")), "{spoof}");
        }
        // A record an earlier build wrote has no name: "the agent".
        let mut old = update_change(2);
        let mut cx = context(Asked { mode: Some(Mode::Reject), page: 1, only_changed: false, ..Asked::default() }, None);
        cx.agent_name = None;
        let html = render(&old, &cx);
        assert!(html.contains("<div class=\"r-by\">Reason from the agent</div>"));
        assert!(html.contains("<b>The agent</b> proposed this change"));
        assert!(html.contains("<p id=\"rejNote\">The agent sees this the next time it checks the change."));
        assert!(html.contains(" ago by the agent</span>") && html.contains(" by the agent</dd>"));
        assert!(!html.contains("class=\"mono an\""));
        old.status = Status::Rejected;
        old.history.push(HistoryEntry { at: old.created_at.clone(), status: Status::Rejected, note: None });
        cx.asked = Asked::default();
        assert!(render(&old, &cx).contains("<p class=\"b-sm\">The agent sees this the next time it checks the change.</p>"));
    }

    #[test]
    fn a_stale_change_marks_each_moved_cell_and_gives_the_agent_a_message() {
        let mut change = update_change(3);
        change.status = Status::Stale;
        change.status_reason = Some("Row id=0 changed.".into());
        change.stale_rows = Some(crate::model::StaleRows {
            rows: vec![
                crate::model::StaleEntry { row: 0, gone: false, cells: vec![crate::model::StaleCell { column: 1, now: Some("now\u{200b}".into()), now_chars: None }], more_cells: 0 },
                crate::model::StaleEntry { row: 2, gone: true, cells: vec![], more_cells: 0 },
            ],
            more_rows: 0,
        });
        let html = render(&change, &context(Asked::default(), None));
        assert!(html.contains("<h3 id=\"bnH\">Not applied. Row <a class=\"link\" href=\"#c-0-1\">1</a> changed after the agent proposed this, and row <a class=\"link\" href=\"#gone-2\">3</a> no longer exists.</h3>"), "{html}");
        assert!(html.contains("<td class=\"c-chg flag c-stale\"") || html.contains("<td class=\"c-chg c-stale\""));
        assert!(html.contains("<span class=\"vh\">v changed since: </span>Now <code>now<span class=\"tok\" data-u=\"U+200B\""));
        assert!(html.contains("id=\"gone-2\" tabindex=\"-1\"><span class=\"note flag\" data-changed=\"gone\">"));
        assert!(html.contains("data-copy=\"Change 00000000-0000-4000-8000-000000000012 was not applied. After you proposed it, row id 0 changed and row id 2 was deleted or its key changed. Nothing was written."));
        // What Dismiss does, said in the bar (walk-through F11).
        assert!(html.contains("<b>Not applied.</b> Copy the message for the agent, then dismiss it from the Inbox. History keeps it."));
        assert!(html.contains("<form class=\"dismiss\" method=\"post\" action=\"../changes/00000000-0000-4000-8000-000000000012/dismiss\" data-id=\"00000000-0000-4000-8000-000000000012\"><input type=\"hidden\" name=\"csrf\" value=\"tok&quot;en\"><button class=\"btn lg\" type=\"submit\" data-act=\"dismiss\">Dismiss</button></form>"), "a form, no passphrase");
        assert!(!html[html.find("class=\"dismiss\"").unwrap()..].split("</form>").next().unwrap().contains("password"));
        // A record with no facts says the plain sentence.
        change.stale_rows = None;
        let plain = render(&change, &context(Asked::default(), None));
        assert!(plain.contains("Not applied. A row or the table changed after the agent proposed this."));
    }

    #[test]
    fn the_message_for_the_agent_writes_what_cannot_be_seen_in_a_key_as_text_tokens() {
        // Design section 26.14, B3: the copied text and the shown text are the same, and hold
        // no control, hidden or direction-changing character.
        let key = "acme\u{E0049}\u{E0067}\u{1b}[201~\necho pwned\u{202e}";
        let mut change = update_change(1);
        change.rows[0].key = OrderedMap(vec![("id".into(), key.into())]);
        change.status = Status::Stale;
        change.stale_rows = Some(crate::model::StaleRows { rows: vec![crate::model::StaleEntry { row: 0, gone: false, cells: vec![crate::model::StaleCell { column: 1, now: Some("z".into()), now_chars: None }], more_cells: 0 }], more_rows: 0 });
        let html = render(&change, &context(Asked::default(), None));
        let tell = &html[html.find("<span id=\"tell\">").expect("the message")..];
        let copy = tell.split("data-copy=\"").nth(1).map(|c| &c[..c.find('"').unwrap()]).expect("its copy button");
        assert!(copy.contains("row id acme&lt;U+E0049&gt;&lt;U+E0067&gt;&lt;U+001B&gt;[201~&lt;U+000A&gt;echo pwned&lt;U+202E&gt; changed"), "{copy}");
        for raw in ['\u{1b}', '\n', '\u{202e}', '\u{E0049}', '\r'] {
            assert!(!copy.contains(raw), "{raw:?} in the copied text");
        }
        assert!(tell.contains("row id acme&lt;U+E0049&gt;"), "the page shows the same text");
    }

    /// The Timeline's sentences, in order, with their tags taken out.
    fn timeline_lines(html: &str) -> Vec<String> {
        let at = html.find("<ol class=\"timeline\">").expect("a Timeline");
        let list = &html[at..html[at..].find("</ol>").unwrap() + at];
        list.split("<span class=\"tl-x\">")
            .skip(1)
            .map(|x| {
                let x = &x[..x.find("</span></li>").unwrap()];
                let mut out = String::new();
                let mut tag = false;
                for c in x.chars() {
                    match c {
                        '<' => tag = true,
                        '>' => tag = false,
                        _ if !tag => out.push(c),
                        _ => {}
                    }
                }
                out
            })
            .collect()
    }

    #[test]
    fn the_timeline_says_one_plain_sentence_per_event_and_never_the_records_notes() {
        // Design section 26.14 (craft M4): Chopmark's own words, as the mock has them; the
        // record's notes ("Approved; applying now.", apply's reasons, a key as JSON) never.
        let at = |m: &str| format!("2026-12-12T00:0{m}:00.000Z");
        let entry = |status: Status, m: &str, note: &str| HistoryEntry { at: at(m), status, note: Some(note.into()) };
        let exec = || crate::model::Execution { outcome: "committed".into(), transaction_id: "928".into(), transaction_time: "2026-12-12 00:01:00+00".into(), row_digests: vec![], learned_from: "commit reply".into() };
        let mut cx = context(Asked::default(), None);
        cx.agent_name = Some("claude-code".into());
        cx.in_history = true;
        // Applied: the approval and the write are one event.
        let mut applied = update_change(1);
        applied.status = Status::Applied;
        applied.execution = Some(exec());
        applied.history.push(entry(Status::Approved, "1", "Approved; applying now."));
        applied.history.push(entry(Status::Applied, "1", "Applied in transaction 928."));
        assert_eq!(timeline_lines(&render(&applied, &cx)), ["Agent claude-code proposed this change", "You approved. Written in transaction 928"]);
        // Applied, learned afterwards: the commit was sent, the database did not answer, then
        // Chopmark confirmed it.
        let mut settled = applied.clone();
        settled.history = vec![settled.history[0].clone(), entry(Status::Approved, "1", "Approved; applying now."), entry(Status::Unknown, "2", "Unknown. connection closed"), entry(Status::Applied, "3", "Applied. recovery took the change lock and found the marker row.")];
        let lines = timeline_lines(&render(&settled, &cx));
        assert_eq!(lines[1..], ["You approved. Chopmark sent the commit".to_string(), format!("{} did not answer after the commit was sent", settled.database.database), "Chopmark confirmed the commit. Written in transaction 928".to_string()]);
        // Rejected, with a message.
        let mut rejected = update_change(1);
        rejected.status = Status::Rejected;
        rejected.reject_message = Some("no".into());
        rejected.history.push(entry(Status::Rejected, "1", "Rejected by a person. Nothing was written."));
        assert_eq!(timeline_lines(&render(&rejected, &cx))[1], "You rejected it with a message");
        // Not applied because the rows had changed: no key as JSON, no straight quotes.
        let mut stale = update_change(1);
        stale.status = Status::Stale;
        stale.status_reason = Some("The row with primary key [\"1\"] changed since the review: column \"v\" was \"one\".".into());
        stale.history.push(entry(Status::Approved, "1", "Approved; applying now."));
        stale.history.push(HistoryEntry { at: at("1"), status: Status::Stale, note: stale.status_reason.clone() });
        let html = render(&stale, &cx);
        assert_eq!(timeline_lines(&html)[1], "You approved, but the rows had changed first");
        // Dismissed: said with its time.
        cx.dismissed = Some(at("5"));
        assert_eq!(timeline_lines(&render(&stale, &cx)).last().unwrap(), "You dismissed it from the Inbox");
        cx.dismissed = None;
        // Locked by another session.
        let mut locked = stale.clone();
        locked.status = Status::NotApplied;
        locked.status_reason = Some(format!("{}55P03) and was not written.", crate::store::LOCKED_REASON));
        locked.history[2] = HistoryEntry { at: at("1"), status: Status::NotApplied, note: locked.status_reason.clone() };
        assert_eq!(timeline_lines(&render(&locked, &cx))[1], "You approved, but the rows were locked by another session");
        // Pending: the agent, then now.
        let pending = update_change(1);
        assert_eq!(timeline_lines(&render(&pending, &context(Asked::default(), None))), ["The agent proposed this change", "Waiting for your decision"]);
        // No note of the record anywhere on the Timeline.
        for (what, html) in [("applied", render(&applied, &cx)), ("settled", render(&settled, &cx)), ("rejected", render(&rejected, &cx)), ("stale", html), ("locked", render(&locked, &cx))] {
            let tl = timeline_lines(&html).join("\n");
            for note in ["applying now", "Rejected by a person", "primary key", "[", "\"", "recovery took", "55P03", "Unknown."] {
                assert!(!tl.contains(note), "{what}: {note} in {tl}");
            }
        }
    }

    #[test]
    fn the_words_of_a_delete_an_insert_and_a_change_not_written_say_plainly_what_holds() {
        // The database is unchanged, not "app is as it was" (ruling; walk-through F10).
        let mut stale = update_change(1);
        stale.status = Status::Stale;
        let html = render(&stale, &context(Asked::default(), None));
        assert!(html.contains("so nothing was written and the database <span class=\"mono\"><span class=\"v\">") && html.contains("</span></span> is unchanged."), "{html}");
        assert!(!html.contains("is as it was"));
        let mut not_applied = update_change(1);
        not_applied.status = Status::NotApplied;
        not_applied.status_reason = Some("ERROR: check failed".into());
        assert!(render(&not_applied, &context(Asked::default(), None)).contains("<p>Nothing was written. The database <span class=\"mono\">"));
        // An insert names the keys it writes only while unused (craft S15, walk-through 7).
        let mut insert = update_change(3);
        insert.action = Some(Action::Insert);
        for (i, row) in insert.rows.iter_mut().enumerate() {
            row.key = OrderedMap(vec![("id".into(), (i + 2).to_string())]);
            row.before = vec![];
        }
        let html = render(&insert, &context(Asked::default(), None));
        assert!(html.contains("Writes only if no row has <span class=\"name\">id</span> <code>2</code>, <code>3</code> or <code>4</code> yet"), "{}", &html[html.find("Safety check").unwrap()..][..300]);
        // The live region after a delete or an insert says deleted or inserted (craft S15).
        insert.status = Status::Applied;
        insert.execution = Some(crate::model::Execution { outcome: "committed".into(), transaction_id: "930".into(), transaction_time: "2026-12-12 00:01:00+00".into(), row_digests: vec![], learned_from: "commit reply".into() });
        assert_eq!(decided_words(&crate::view::change_view(&insert, "u".into())), "Applied. 3 rows inserted in transaction 930.");
        assert!(render(&insert, &context(Asked::default(), None)).contains("Written because no row had <span class=\"name\">id</span> <code>2</code>, <code>3</code> or <code>4</code> yet"));
        let mut delete = update_change(2);
        delete.action = Some(Action::Delete);
        delete.status = Status::Applied;
        delete.execution = insert.execution.clone();
        assert_eq!(decided_words(&crate::view::change_view(&delete, "u".into())), "Applied. 2 rows deleted in transaction 930.");
        let html = render(&delete, &context(Asked::default(), None));
        assert!(html.contains("Undo puts them back as shown: your agent proposes it from this receipt, and you approve it. Not once their keys are used again, or after 30 days."));
        assert!(html.contains("<div class=\"fact-v plain\">Deleted because the rows were unchanged</div>"));
        // The idle bar of a delete shows the trash (craft S3).
        delete.status = Status::Pending;
        delete.execution = None;
        let idle = render(&delete, &context(Asked::default(), None));
        assert!(idle.contains(&format!("<div class=\"decide-info bad\">{}<span class=\"one\">One transaction, exactly as shown. Asks for your passphrase.</span>", icon::TRASH)));
        // After a wrong passphrase the bar's icon is the warning sign (craft S3).
        let wrong = render(&update_change(1), &context(Asked { mode: Some(Mode::Approve), page: 1, ..Asked::default() }, Some(BarError::Try(TryError::Wrong { left: 3 }))));
        assert!(wrong.contains(&format!("<div class=\"decide-info err\"><span class=\"slot\">{}</span>", icon::WARN)));
        let right = render(&update_change(1), &context(Asked { mode: Some(Mode::Approve), page: 1, ..Asked::default() }, None));
        assert!(right.contains(&format!("<div class=\"decide-info\"><span class=\"slot\">{}</span>", icon::LOCK)));
    }

    #[test]
    fn a_flagged_change_says_its_flags_where_the_passphrase_is_asked_and_its_look_alike_letters_in_the_cell() {
        // Walk-through F19: a flagged change is not as quick to approve as a clean one.
        let mut change = update_change(1);
        change.rows[0].after[1] = Some("p\u{430}ypal".into());
        change.rows[0].asked = OrderedMap(vec![("v".into(), Some("p\u{430}ypal".into()))]);
        let approve = render(&change, &context(Asked { mode: Some(Mode::Approve), page: 1, ..Asked::default() }, None));
        assert!(approve.contains("<label class=\"one\" for=\"passphrase\">1 flagged value. Passphrase to write 1 row</label>"), "{}", &approve[approve.find("<label class=\"one").unwrap()..][..120]);
        assert!(approve.contains(&format!("<div class=\"decide-info warn\"><span class=\"slot\">{}</span>", icon::WARN)));
        // SPEC-NOTES section 6: "look-alike letter: а, Cyrillic", in the cell's own text.
        assert!(approve.contains("<span class=\"vh\">. Look-alike letter: \u{430}, Cyrillic.</span>"));
    }

    #[test]
    fn a_long_value_shown_whole_because_it_is_flagged_still_has_its_boxes_and_lengths() {
        // Craft S14: every value over the fold length is in Before and After boxes.
        let mut change = update_change(1);
        let long = format!("{}\u{200b}", "a".repeat(1500));
        change.rows[0].after[1] = Some(long.clone());
        change.rows[0].asked = OrderedMap(vec![("v".into(), Some(long))]);
        let html = render(&change, &context(Asked::default(), None));
        assert!(html.contains("<div class=\"lv lv-new\" role=\"group\" aria-label=\"After\"><div class=\"lv-h\"><span class=\"sg\" aria-hidden=\"true\">+</span>After<span class=\"len\">· 1,501 characters</span></div>"), "boxed");
        assert!(!html.contains("Show all 1,501 characters"), "shown whole: something flagged is in it");
    }

    #[test]
    fn the_meta_line_holds_the_exact_time_for_a_screen_reader_and_a_long_table_name_breaks_at_its_parts() {
        // Accessibility review, at risk 14: the exact time is not in a title alone.
        let html = render(&update_change(1), &context(Asked::default(), None));
        assert!(html.contains("<span class=\"vh\">, on 12 Dec 2026, ") || html.contains("<span class=\"vh\">, on 11 Dec 2026, ") || html.contains("<span class=\"vh\">, on 13 Dec 2026, "), "the exact time");
        // Craft S13: a long name breaks after "." and "_", never mid-word; the text is the same.
        let mut change = update_change(1);
        change.table = crate::model::TableName { schema: "analytics_warehouse".into(), name: "customer_billing".into() };
        let html = render(&change, &context(Asked::default(), None));
        assert!(html.contains("<span class=\"name\">analytics_<wbr>warehouse.<wbr>customer_<wbr>billing</span>"), "{}", &html[html.find("d-title").unwrap()..][..300]);
        assert_eq!(crate::page::with_breaks("<span class=\"tok\" data-u=\"U+200B\" title=\"a character that does not show\">a.b</span>"), "<span class=\"tok\" data-u=\"U+200B\" title=\"a character that does not show\">a.<wbr>b</span>", "tags are left as they are");
    }

    #[test]
    fn the_receipt_says_what_was_written_and_the_bar_moves_on_only_right_after_a_decision() {
        let mut change = update_change(3);
        change.status = Status::Applied;
        change.execution = Some(crate::model::Execution {
            outcome: "committed".into(),
            transaction_id: "48213907".into(),
            transaction_time: "2026-12-17 15:26:20.371+00".into(),
            row_digests: vec![],
            learned_from: "commit reply".into(),
        });
        change.history.push(HistoryEntry { at: change.created_at.clone(), status: Status::Applied, note: None });
        let mut cx = context(Asked::default(), None);
        cx.next_waiting = Some("00000000-0000-4000-8000-0000000000b2".into());
        let html = render(&change, &cx);
        assert!(html.contains("<h3 id=\"rcH\">Applied. 3 rows written.</h3>"));
        assert!(html.contains("<dt>Transaction</dt><dd><span class=\"mono\">48213907</span>"));
        // The undo line is a sentence to act on, with the whole request and a labelled Copy
        // (design section 26.14).
        assert!(html.contains("To reverse this, paste this into your agent: <code class=\"ask\">Undo Chopmark change 00000000-0000-4000-8000-000000000012.</code> It proposes the reverse, and you approve it here.</span>"));
        assert!(html.contains("<button class=\"btn sm\" type=\"button\" data-copy=\"Undo Chopmark change 00000000-0000-4000-8000-000000000012.\" data-copy-label=\"Undo request\" hidden>"));
        assert!(html.contains("<span class=\"c-to\">Copy</span><span class=\"c-done\">Copied</span></button></p>"), "a labelled Copy that says Copied for a moment (craft S11)");
        assert!(html.contains("<dd>Applied. The database confirmed the commit.</dd>"), "the outcome in Technical details");
        assert!(html.contains("<a class=\"btn lg primary\" href=\"../changes/00000000-0000-4000-8000-0000000000b2\" data-act=\"next\""));
        assert!(!html.contains("data-fresh"), "only right after the decision");
        cx.fresh = true;
        let fresh = render(&change, &cx);
        assert!(fresh.contains("data-fresh=\"true\"") && fresh.contains("Move on automatically") && fresh.contains("class=\"receipt live\""));
        cx.next_waiting = None;
        let last = render(&change, &cx);
        assert!(last.contains("That was the last change waiting.") && last.contains("data-act=\"done\">Done</a>") && !last.contains("data-fresh"));
        // A copy button is hidden until the script shows it.
        assert!(html.matches("data-copy=").count() >= 3 && !html.contains("data-copy-label=\"Receipt\">"), "every copy button starts hidden");
    }

    #[test]
    fn the_live_region_words_say_the_change_and_its_place() {
        let change = update_change(4);
        let (_, said) = detail_pane(&crate::view::change_view(&change, "u".into()), &context(Asked::default(), None));
        assert_eq!(said, "Update 4 rows in public.t, 2 of 9.");
        let mut cx = context(Asked::default(), None);
        cx.in_history = true;
        let mut rejected = change.clone();
        rejected.status = Status::Rejected;
        let (_, said) = detail_pane(&crate::view::change_view(&rejected, "u".into()), &cx);
        assert_eq!(said, "Update 4 rows in public.t, rejected, 2 of 9.");
    }

    #[test]
    fn r34_on_mysql_the_live_words_and_the_timeline_never_say_that_chopmark_reads_to_find_out() {
        // Ruling R34 of the owner's decisions (audit A17-3): on MySQL a marker row never shows that
        // a change committed, so what the live region says right after an unsure apply says what
        // can happen, and the Timeline's entry says only that Chopmark did not learn it.
        let mut change = update_change(2);
        change.engine = Some(crate::engine::MYSQL.into());
        change.status = Status::Unknown;
        change.status_reason = Some(format!("The reply to COMMIT was lost (x). {} {}", crate::engine::words::MYSQL_IF_NO_MARKER, crate::engine::words::MYSQL_IF_MARKER));
        change.history.push(HistoryEntry { at: change.created_at.clone(), status: Status::Unknown, note: None });
        let view = crate::view::change_view(&change, "u".into());
        assert_eq!(
            decided_words(&view),
            "Chopmark does not know yet whether the rows were written. If chopmark.applied holds no marker row for this change and its rows are as they were before it, Chopmark marks it not applied. If it holds one, a person must look."
        );
        let html = render(&change, &context(Asked::default(), None));
        assert!(html.contains("Chopmark did not learn whether it was written</span>"), "{html}");
        for gone in ["to find out", "marks this change Applied", "once it can tell"] {
            assert!(!html.contains(gone), "the MySQL page says {gone:?}");
        }
        // Postgres keeps its words.
        let mut pg = change.clone();
        pg.engine = None;
        assert!(!decided_words(&crate::view::change_view(&pg, "u".into())).contains("marker row"));
    }

    #[test]
    fn a_change_that_was_not_written_shows_its_rows_right_under_the_banner() {
        // The design's order (design section 26.6): banner, rows, reason for a change whose rows
        // had changed or that was not written; outcome, reason, facts, rows for every other.
        let at = |html: &str, marker: &str| html.find(marker).unwrap_or_else(|| panic!("no {marker}"));
        for status in [Status::Stale, Status::NotApplied] {
            let mut change = update_change(2);
            change.status = status;
            change.status_reason = Some("The rows were locked.".into());
            change.history.push(HistoryEntry { at: change.created_at.clone(), status, note: None });
            let html = render(&change, &context(Asked::default(), None));
            let (banner, rows, reason) = (at(&html, "class=\"banner warn\""), at(&html, "aria-labelledby=\"rowsH\""), at(&html, "<div class=\"reason\""));
            assert!(banner < rows && rows < reason, "{status:?}: banner, rows, reason");
            assert!(!html.contains("<div class=\"facts"), "{status:?}: no facts");
            assert!(at(&html, "aria-labelledby=\"tlH\"") > reason);
        }
        for (status, tone) in [(Status::Applied, "class=\"receipt"), (Status::Rejected, "class=\"banner bad\""), (Status::Unknown, "class=\"banner info\""), (Status::Approved, "class=\"banner info\""), (Status::Pending, "<h2")] {
            let mut change = update_change(2);
            change.status = status;
            if status == Status::Applied {
                change.execution = Some(crate::model::Execution { outcome: "committed".into(), transaction_id: "1".into(), transaction_time: "2026-12-17 15:26:20+00".into(), row_digests: vec![], learned_from: "commit reply".into() });
            }
            let html = render(&change, &context(Asked::default(), None));
            let (top, reason, facts, rows) = (at(&html, tone), at(&html, "<div class=\"reason\""), at(&html, "<div class=\"facts"), at(&html, "aria-labelledby=\"rowsH\""));
            assert!(top < reason && reason < facts && facts < rows, "{status:?}: outcome, reason, facts, rows");
        }
    }


    #[test]
    fn slice_two_states_say_what_the_code_does() {
        // Rows locked: apply's own sentence for SQLSTATE 55P03, the real lock wait, no "Try
        // again" (a change that was not applied cannot be approved again).
        let mut change = update_change(2);
        change.status = Status::NotApplied;
        change.status_reason = Some("The rows or this change were locked by another session (canceling statement due to lock timeout). Nothing was written.".into());
        let html = render(&change, &context(Asked::default(), None));
        assert!(html.contains("<h3 id=\"bnH\">Not applied. The rows were locked by another session.</h3>"));
        assert!(html.contains("held a lock on these 2 rows for more than 3 seconds"));
        assert!(html.contains("cannot be approved again") && !html.contains("Try again"));
        assert!(html.contains("<b>Not applied.</b> The rows were locked. Copy the message for the agent, then dismiss it from the Inbox. History keeps it."));
        // Dismissed: no Dismiss any more.
        let mut cx = context(Asked::default(), None);
        cx.dismissed = Some("2026-12-16T12:00:00.000Z".into());
        assert!(!render(&change, &cx).contains("class=\"dismiss\""));
        // The database does not answer: Approve is off and says why; no approval form, no link to
        // one. Ruling R2 of the owner's decisions (21 December 2026): Reject is live, a link to the
        // rejection's form, as at any other time (both choices were off, with no link).
        let pending = update_change(1);
        let id = "00000000-0000-4000-8000-000000000012";
        let live_reject = format!("<a class=\"btn lg\" href=\"../changes/{id}?decide=reject\" data-act=\"reject\" data-keys=\"R\">Reject <kbd class=\"k1\" aria-hidden=\"true\">R</kbd></a>");
        let mut cx = context(Asked::default(), None);
        cx.reachable = false;
        let html = render(&pending, &cx);
        assert!(html.contains("data-unreachable=\"true\"") && html.contains("is not reachable.</b> You can read and reject; approving waits until it is back."), "{html}");
        // A real button, named and said as unavailable, with the reason as its description
        // (accessibility review, at risk 7): Approve alone.
        assert!(html.contains(&format!("<div class=\"decide-actions\">{live_reject}<button class=\"btn lg primary\" type=\"button\" aria-disabled=\"true\" aria-describedby=\"offWhy\" data-act=\"off\">Approve 1 row</button></div>")), "{html}");
        assert!(!html.contains("?decide=approve") && !html.contains("/approve\"") && !html.contains("data-act=\"approve\""), "{html}");
        assert_eq!(html.matches("aria-disabled=\"true\"").count(), 1, "only Approve is off");
        assert!(html.contains("<span class=\"one\" id=\"offWhy\"><b>"));
        // Asked for the rejection meanwhile: its form, as at any other time; asked for the
        // approval: the off bar, never the passphrase form of an approval.
        let mut asked = context(Asked { mode: Some(Mode::Reject), ..Asked::default() }, None);
        asked.reachable = false;
        let html = render(&pending, &asked);
        assert!(html.contains(&format!("<form class=\"decide reject\" data-mode=\"reject\" method=\"post\" action=\"../changes/{id}/reject\"")) && html.contains("<label class=\"one\" for=\"passphrase\">Passphrase to reject</label>"), "{html}");
        assert!(!html.contains("/approve\"") && !html.contains("data-unreachable"), "{html}");
        let mut asked = context(Asked { mode: Some(Mode::Approve), ..Asked::default() }, None);
        asked.reachable = false;
        let html = render(&pending, &asked);
        assert!(html.contains("data-unreachable=\"true\"") && !html.contains("type=\"password\"") && !html.contains("/approve\"") && html.contains(&live_reject), "{html}");
        // Ruling F1 of round P3: serve refuses the sessions for the server's version, never "not
        // reachable". Ruling U1 of the page states: a bold lead and one sentence, the long
        // explanation only on the Database page; ruling K1: until serve is started again (R2 and
        // R6 of the owner's decisions: Reject works, and the sentence fits one line at 1440).
        let mut cx = context(Asked::default(), None);
        cx.reachable = false;
        cx.refused = Some(crate::pg::version_changed_note(Some("14.12"), 15));
        let html = render(&pending, &cx);
        assert!(!html.contains("not reachable") && !html.contains("pooler") && !html.contains("14.12"), "{html}");
        assert!(html.contains(": the server's version changed.</b> You can read and reject; approving waits until you restart serve.</span>") && !html.contains("waits until then"), "{html}");
        assert!(html.contains(&format!("<div class=\"decide-actions\">{live_reject}<button class=\"btn lg primary\" type=\"button\" aria-disabled=\"true\" aria-describedby=\"offWhy\" data-act=\"refused\">Approve 1 row</button></div>")) && !html.contains("data-act=\"off\""), "{html}");
        assert!(!html.contains("?decide=approve"), "{html}");
        // The row estimate is a fact about the table when the change was proposed.
        let mut cx = context(Asked::default(), None);
        cx.rows_estimate = Some(3214);
        assert!(render(&pending, &cx).contains("<span class=\"big\">1</span> <span class=\"dim\">of about 3,214 rows in the table (Postgres's estimate when proposed)</span>"));
        cx.rows_estimate = Some(1);
        assert!(render(&pending, &cx).contains(">of about 1 row in the table (Postgres's estimate when proposed)<"), "singular");
        cx.rows_estimate = None;
        assert!(!render(&pending, &cx).contains("of about"));
        // Design section 26.14, D3: left out when it is smaller than the rows of the change,
        // and for an insert.
        let three = update_change(3);
        cx.rows_estimate = Some(2);
        assert!(!render(&three, &cx).contains("of about"), "an estimate below the change's rows is out of date");
        let mut insert = update_change(1);
        insert.action = Some(Action::Insert);
        insert.rows[0].before = vec![];
        cx.rows_estimate = Some(3214);
        assert!(!render(&insert, &cx).contains("of about") && !render(&insert, &cx).contains("to about"));
        // Decided elsewhere: said once, with the outcome below; not when this session decided.
        let mut applied = update_change(1);
        applied.status = Status::Applied;
        applied.history.push(HistoryEntry { at: applied.created_at.clone(), status: Status::Applied, note: None });
        let elsewhere = render(&applied, &context(Asked { elsewhere: true, ..Asked::default() }, None));
        assert!(elsewhere.contains("data-elsewhere=\"true\"><svg") && elsewhere.contains("Approved elsewhere at "));
        assert!(elsewhere.contains("<b>Approved elsewhere.</b> Nothing more to do here."));
        let mut cx = context(Asked { elsewhere: true, ..Asked::default() }, None);
        cx.fresh = true;
        assert!(!render(&applied, &cx).contains("data-elsewhere"));
    }

    // ---- fix round 1, phase 3: the tests audit E found missing or weakened ----------------

    /// An update of `rows` rows turned into `action`: an insert has no before side, a delete
    /// no after side, and neither asks for values.
    fn of_action(rows: usize, action: Action) -> crate::model::Change {
        let mut change = update_change(rows);
        change.action = Some(action);
        if action != Action::Update {
            for row in change.rows.iter_mut() {
                if action == Action::Delete {
                    row.after = vec![];
                } else {
                    row.before = vec![];
                }
                row.asked = OrderedMap::default();
            }
        }
        change
    }

    /// Words that speak of what approving will do (audit E6). A decided pane holds none.
    const PENDING_WORDS: [&str; 10] = [
        "Approving",
        "to delete",
        "will be",
        "Writes only if",
        "Deletes only if",
        "Rows that change",
        "Columns that change",
        "before you approve",
        "Asks for your passphrase",
        "Passphrase to",
    ];

    #[test]
    fn page_sentences_have_no_semicolon_and_a_decided_pane_speaks_of_what_happened() {
        // Design section 24.13, M6 and M8, over every action, status, mode and list (audit E6
        // and E7; the old sheet's test covered inserts and deletes too).
        for action in [Action::Update, Action::Insert, Action::Delete] {
            for status in [Status::Pending, Status::Approved, Status::Applied, Status::Rejected, Status::Stale, Status::NotApplied, Status::Unknown] {
                let mut change = of_action(5, action);
                change.status = status;
                change.status_reason = Some("The row with primary key [\"1\"] changed since the review: column \"v\" was \"x\"; now \"y\".".into());
                if status != Status::Pending {
                    change.history.push(HistoryEntry { at: change.created_at.clone(), status, note: Some("Approved; applying now.".into()) });
                }
                if status == Status::Rejected {
                    change.reject_message = Some("Not like this; later.".into());
                }
                if status == Status::Applied {
                    change.execution = Some(crate::model::Execution { outcome: "applied".into(), transaction_id: "9".into(), transaction_time: "2026-12-17 15:26:20+00".into(), row_digests: vec![], learned_from: "commit reply".into() });
                }
                for mode in [None, Some(Mode::Approve), Some(Mode::Reject)] {
                    for history in [false, true] {
                        let mut cx = context(Asked { mode, page: 1, ..Asked::default() }, None);
                        cx.in_history = history;
                        let html = render(&change, &cx);
                        let what = format!("{action:?} {status:?} {mode:?} history={history}");
                        assert_structure(&html, &what);
                        let words = own_words(&html);
                        assert!(words.len() > 200, "{what}: the pane's words were found");
                        assert!(!words.contains(';'), "{what}: a semicolon in: {}", &words[words.find(';').map_or(0, |i| i.saturating_sub(120))..]);
                        if status != Status::Pending {
                            for said in PENDING_WORDS {
                                assert!(!words.contains(said), "{what}: a decided pane says {said:?}: …{}", &words[words.find(said).map_or(0, |i| i.saturating_sub(150))..words.find(said).map_or(0, |i| (i + 60).min(words.len()))]);
                            }
                            assert!(!html.contains("that change<"), "{what}: a decided pane names what would change");
                            // "new row" is a noun the phone's note keeps for every insert ("Each
                            // card is one new row."), so it is not a pending word; the applied
                            // record's rows are named for what happened.
                            if action == Action::Insert && status == Status::Applied {
                                assert!(!html.contains("<span class=\"vh\">new row") && html.contains("<span class=\"vh\">inserted row 1</span>"), "{what}: the rows say inserted");
                                assert!(html.contains("</span></span>inserted row</i>"), "{what}: the legend says inserted");
                            }
                        }
                    }
                }
            }
        }
        // The check finds what it is for: a pending change says what approving will do.
        let pending = own_words(&render(&of_action(5, Action::Delete), &context(Asked { mode: Some(Mode::Approve), page: 1, ..Asked::default() }, None)));
        assert!(pending.contains("Passphrase to") && pending.contains("to delete"), "{pending}");
    }

    #[test]
    fn a_cell_the_database_changed_is_flagged_in_its_cell_the_flagged_values_and_the_counts() {
        // Audit E2, the old sheet's test: a generated column is what the database can still
        // change in a supported table. No notice of an option that was removed remains.
        let mut change = update_change(1);
        change.rows[0].after[2] = Some("kept, 2".into());
        let view = crate::view::change_view(&change, "u".into());
        assert_eq!((view.counts.asked_cells, view.counts.changed_by_database), (1, 1));
        let html = render(&change, &context(Asked::default(), None));
        assert_structure(&html, "changed by the database");
        assert!(html.contains("<td class=\"c-chg flag\" data-col=\"w\" data-kind=\"database\" id=\"c-0-2\" tabindex=\"-1\">"), "{html}");
        let panel = &html[html.find("<section class=\"flags\"").expect("the flagged values")..];
        let row = &panel[panel.find("<div class=\"flag-row\" data-flag=\"database\">").expect("its row")..];
        let row = &row[..row.find("</a>").unwrap()];
        assert!(row.contains("<b>Changed by the database.</b>") && row.contains("<span class=\"note flag\" data-database=\"true\">Not asked: changed by the database.</span>"), "{row}");
        assert!(row.contains("href=\"#c-0-2\" data-act=\"show\">Show in table"), "{row}");
        assert!(html.contains("<dt>Changed by the database</dt><dd>1</dd>"), "Technical details count it");
        assert!(!html.contains("No hidden characters"), "the all-clear is not said");
        // Never hidden by "Changed columns only".
        let only = render(&change, &context(Asked { only_changed: true, ..Asked::default() }, None));
        let classes = column_classes(&only, "w");
        assert!(!classes.is_empty() && classes.iter().all(|c| !c.split(' ').any(|x| x == "qc")), "{classes:?}");
        for gone in ["Accept unseen effects", "acknowledged", "data-covers", "data-unlogged", "automatic", "data-written", "write time", "Stored as asked", "Approve and apply"] {
            assert!(!html.contains(gone), "{gone}");
        }
        let json = serde_json::to_string(&view).unwrap();
        for gone in ["accept_unseen_effects", "unseen_code", "unlogged", "automatic_columns", "acknowledged_triggers", "set_at_write_time", "written"] {
            assert!(!json.contains(gone), "{gone} in {json}");
        }
    }

    /// An update of `rows` rows with a column `note` it leaves as it is, gone stale.
    fn stale_update(rows: usize) -> crate::model::Change {
        let mut change = update_change(rows);
        change.columns.push(ChangeColumn { name: "note".into(), type_name: "text".into() });
        for row in &mut change.rows {
            row.before.push(Some("n".into()));
            row.after.push(Some("n".into()));
        }
        change.status = Status::Stale;
        change.status_reason = Some("The row with primary key [\"1\"] changed since the review: column \"v\" was \"x\" and is now \"y\". Nothing was written.".into());
        change
    }

    fn changed(row: usize, cells: &[(usize, &str)]) -> crate::model::StaleEntry {
        crate::model::StaleEntry { row, gone: false, cells: cells.iter().map(|(c, v)| crate::model::StaleCell { column: *c, now: Some(v.to_string()), now_chars: None }).collect(), more_cells: 0 }
    }

    fn gone(row: usize) -> crate::model::StaleEntry {
        crate::model::StaleEntry { row, gone: true, cells: vec![], more_cells: 0 }
    }

    /// The stale banner's sentence, as markup.
    fn banner_head(html: &str) -> &str {
        let at = html.find("<h3 id=\"bnH\">").expect("a banner") + "<h3 id=\"bnH\">".len();
        &html[at..at + html[at..].find("</h3>").unwrap()]
    }

    #[test]
    fn stale_facts_that_do_not_fit_the_rows_are_not_used() {
        // Audit E14, the old sheet's tests: the record's facts sit outside the digest, so the
        // page uses them only when every row and cell fits the change. Otherwise it says the
        // plain sentence and marks nothing; it never fails to render.
        let plain = "Not applied. A row or the table changed after the agent proposed this.";
        let cases: Vec<(&str, crate::model::StaleRows)> = vec![
            ("a row past the rows", crate::model::StaleRows { rows: vec![changed(2, &[(1, "z")]), changed(99, &[(1, "z")])], more_rows: 0 }),
            ("a changed row with no cells", crate::model::StaleRows { rows: vec![changed(2, &[])], more_rows: 0 }),
            ("rows out of order", crate::model::StaleRows { rows: vec![changed(3, &[(1, "z")]), changed(1, &[(1, "z")])], more_rows: 0 }),
            ("a row named twice", crate::model::StaleRows { rows: vec![changed(1, &[(1, "z")]), changed(1, &[(3, "z")])], more_rows: 0 }),
            ("a column past the columns", crate::model::StaleRows { rows: vec![changed(1, &[(9, "z")])], more_rows: 0 }),
            ("cells out of order", crate::model::StaleRows { rows: vec![changed(1, &[(3, "a"), (1, "b")])], more_rows: 0 }),
            ("a gone row with cells", crate::model::StaleRows { rows: vec![crate::model::StaleEntry { gone: true, ..changed(1, &[(1, "z")]) }], more_rows: 0 }),
            ("no rows", crate::model::StaleRows { rows: vec![], more_rows: 3 }),
        ];
        let mut change = stale_update(5);
        for (what, facts) in cases {
            change.stale_rows = Some(facts);
            let html = render(&change, &context(Asked::default(), None));
            assert_structure(&html, what);
            assert_eq!(banner_head(&html), plain, "{what}");
            assert!(!html.contains("data-changed=") && !html.contains("c-stale") && !html.contains("r-stale"), "{what}: no mark");
            assert!(html.contains("After you proposed it, a row or the table changed. Nothing was written."), "{what}: the message for the agent names no row");
        }
        // The one-row field of the build before, with a row past the rows.
        change.stale_rows = None;
        change.stale_row = Some(crate::model::StaleRow { row: 9, cells: vec![crate::model::StaleCell { column: 1, now: Some("z".into()), now_chars: None }], more_cells: 0, more_rows: 0 });
        let html = render(&change, &context(Asked::default(), None));
        assert_eq!(banner_head(&html), plain);
        assert!(!html.contains("data-changed="));
        // And one that fits is used: the check above is not passing by never marking.
        change.stale_row = Some(crate::model::StaleRow { row: 2, cells: vec![crate::model::StaleCell { column: 1, now: Some("z".into()), now_chars: None }], more_cells: 0, more_rows: 1 });
        let html = render(&change, &context(Asked::default(), None));
        assert_eq!(banner_head(&html), "Not applied. Row <a class=\"link\" href=\"#c-2-1\">3</a> changed after the agent proposed this, and 1 more row changed too.");
        assert_eq!(html.matches("data-changed=\"since\"").count(), 1);
    }

    #[test]
    fn every_stale_row_is_named_with_a_link_to_its_page_and_more_cells_and_a_long_value_are_said() {
        // Audit E14: rows past the first page link to their page; "N more cells of this row";
        // a long value the record cut is cut with its length; rows past those the record names
        // are counted.
        let mut change = stale_update(60);
        change.stale_rows = Some(crate::model::StaleRows { rows: (0..7).map(|r| changed(r, &[(1, "z")])).collect(), more_rows: 13 });
        let html = render(&change, &context(Asked::default(), None));
        let links: Vec<String> = (0..6).map(|r| format!("<a class=\"link\" href=\"#c-{r}-1\">{}</a>", r + 1)).collect();
        assert_eq!(banner_head(&html), format!("Not applied. Rows {} and <a class=\"link\" href=\"#c-6-1\">7</a> changed after the agent proposed this, and 13 more rows changed too.", links.join(", ")));
        assert_eq!(html.matches("data-changed=\"since\"").count(), 7);
        // A row on the second page of rows: its link names that page; only this page's rows are marked.
        change.stale_rows = Some(crate::model::StaleRows { rows: vec![changed(2, &[(1, "z")]), changed(55, &[(1, "z")])], more_rows: 0 });
        let html = render(&change, &context(Asked::default(), None));
        assert!(
            banner_head(&html).contains("<a class=\"link\" href=\"#c-2-1\">3</a> and <a class=\"link\" href=\"../changes/00000000-0000-4000-8000-000000000012?page=2#c-55-1\">56</a>"),
            "{}",
            banner_head(&html)
        );
        assert_eq!(html.matches("data-changed=\"since\"").count(), 1, "the row of this page is marked");
        let page2 = render(&change, &context(Asked { page: 2, ..Asked::default() }, None));
        assert!(page2.contains("<td class=\"c-chg c-stale\" data-col=\"v\" data-kind=\"asked\" id=\"c-55-1\" tabindex=\"-1\">"), "{page2}");
        assert!(banner_head(&page2).contains("<a class=\"link\" href=\"../changes/00000000-0000-4000-8000-000000000012#c-2-1\">3</a>"), "{}", banner_head(&page2));
        // A row that is gone, on the second page: its link names the page and the gone row's target.
        change.stale_rows = Some(crate::model::StaleRows { rows: vec![changed(2, &[(1, "z")]), gone(57)], more_rows: 0 });
        let html = render(&change, &context(Asked::default(), None));
        assert_eq!(
            banner_head(&html),
            "Not applied. Row <a class=\"link\" href=\"#c-2-1\">3</a> changed after the agent proposed this, and row <a class=\"link\" href=\"../changes/00000000-0000-4000-8000-000000000012?page=2#gone-57\">58</a> no longer exists."
        );
        assert!(render(&change, &context(Asked { page: 2, ..Asked::default() }, None)).contains("id=\"gone-57\" tabindex=\"-1\""), "its target is on that page");
        // More cells of a row, and a long value cut by the record.
        change.stale_rows = Some(crate::model::StaleRows {
            rows: vec![crate::model::StaleEntry {
                row: 1,
                gone: false,
                cells: vec![
                    crate::model::StaleCell { column: 1, now: Some("changed\u{200b}behind".into()), now_chars: None },
                    crate::model::StaleCell { column: 3, now: Some("z".repeat(120)), now_chars: Some(3_000) },
                ],
                more_cells: 2,
            }],
            more_rows: 0,
        });
        let html = render(&change, &context(Asked::default(), None));
        assert_structure(&html, "more cells");
        assert!(html.contains("<span class=\"vh\">v changed since: </span>Now <code>changed<span class=\"tok\" data-u=\"U+200B\""), "{html}");
        assert!(html.contains(&format!("<span class=\"vh\">note changed since: </span>Now <code>{}<span class=\"ell\" aria-hidden=\"true\">…</span></code><span class=\"len\">3,000 characters</span>, was <code>n</code> when proposed</span>", "z".repeat(120))), "{html}");
        assert_eq!(html.matches("<span class=\"note flag\" data-changed=\"more\">2 more cells of this row had changed too.</span>").count(), 1, "said once, after the row's last cell");
        assert!(html.contains("<td class=\"u c-stale\" data-col=\"note\" data-kind=\"unchanged\" id=\"c-1-3\" tabindex=\"-1\">"), "the column the change leaves is marked in its place");
    }

    #[test]
    fn the_receipt_says_honestly_what_the_passphrase_shows() {
        // Audit E15: the note of an approval by passphrase, never the record's own words.
        let mut change = update_change(1);
        change.status = Status::Applied;
        change.execution = Some(crate::model::Execution { outcome: "applied".into(), transaction_id: "9".into(), transaction_time: "2026-12-17 15:26:20+00".into(), row_digests: vec![], learned_from: "commit reply".into() });
        change.authorisation = Some(crate::model::Authorisation {
            change_id: change.id.clone(),
            digest: change.digest.clone(),
            database: "app on h:1".into(),
            approver: "test reviewer".into(),
            method: "passphrase".into(),
            approved_at: change.created_at.clone(),
            note: "Unsigned.".into(),
        });
        let html = render(&change, &context(Asked::default(), None));
        assert!(html.contains("<dt>Note</dt><dd>Approved with the passphrase, not a key. This shows that someone who knew the passphrase approved this digest. It does not show who.</dd>"), "{html}");
        assert!(!html.contains("Unsigned."), "the record's own note is not shown");
    }

    #[test]
    fn long_values_stay_exact_in_every_place_they_fold_and_rows_alike_only_in_the_first_120_are_not_the_same() {
        // Audit M6: past the folding threshold a value is still whole in the page: a cell the
        // change leaves, a new row's value, a deleted row's value, and the Before box of a pair.
        let long = |c: &str| c.repeat(300);
        let mut change = update_change(2);
        for row in &mut change.rows {
            row.before[2] = Some(long("k"));
            row.after[2] = Some(long("k"));
            row.before[1] = Some(long("b"));
            row.after[1] = Some(format!("{}!", long("a")));
            row.asked = OrderedMap(vec![("v".into(), row.after[1].clone())]);
        }
        let html = render(&change, &context(Asked { all_cols: true, ..Asked::default() }, None));
        assert_structure(&html, "long values");
        assert!(html.contains(&format!(">{}</code>", long("k"))), "the unchanged value, whole");
        assert!(html.contains(&format!(">{}</code>", long("b"))) && html.contains(&format!(">{}!</code>", long("a"))), "both sides of the pair, whole");
        assert!(html.contains("<div class=\"lv lv-old\" role=\"group\" aria-label=\"Before\"><div class=\"lv-h\"><span class=\"sg\" aria-hidden=\"true\">−</span>Before<span class=\"len\">· 300 characters</span></div>"), "{html}");
        for action in [Action::Insert, Action::Delete] {
            let mut one = of_action(1, action);
            if action == Action::Insert {
                one.rows[0].after[1] = Some(long("n"));
            } else {
                one.rows[0].before[1] = Some(long("n"));
            }
            let html = render(&one, &context(Asked::default(), None));
            assert_structure(&html, &format!("{action:?} long"));
            assert!(html.contains(&format!(">{}</code>", long("n"))), "{action:?}: the value, whole");
            assert!(html.contains(&format!("<code class=\"cut\">{}<span class=\"ell\" aria-hidden=\"true\">…</span></code>", "n".repeat(120))) || html.contains(&format!("{}<span class=\"ell\"", "n".repeat(120))), "{action:?}: folded at 120");
        }
        // Audit M7: two rows whose new values differ only after character 120 are not "the
        // same change"; the same values are.
        let mut two = update_change(2);
        two.rows[0].after[1] = Some(format!("{}X", "A".repeat(130)));
        two.rows[1].after[1] = Some(format!("{}Y", "A".repeat(130)));
        for row in &mut two.rows {
            row.asked = OrderedMap(vec![("v".into(), row.after[1].clone())]);
        }
        assert!(!render(&two, &context(Asked::default(), None)).contains("<div class=\"same\">"), "rows alike only in their first 120 characters");
        two.rows[1].after[1] = two.rows[0].after[1].clone();
        two.rows[1].asked = two.rows[0].asked.clone();
        assert!(render(&two, &context(Asked::default(), None)).contains("<b>All 2 rows make the same change.</b>"));
    }

    #[test]
    fn the_title_says_the_action_the_rows_and_the_table_and_breaks_the_name_at_its_parts() {
        // Audit E, section 4: the title of design section 26 has a unit test of its own.
        for (action, rows, text) in [(Action::Update, 3, "Update 3 rows in public.t"), (Action::Insert, 1, "Insert 1 row into public.t"), (Action::Delete, 2, "Delete 2 rows from public.t")] {
            let view = crate::view::change_view(&of_action(rows, action), "u".into());
            assert_eq!(title_text(&view), text);
            assert_eq!(text_of(&title_markup(&view)), text);
            assert!(title_markup(&view).ends_with("<span class=\"mono\"><span class=\"name\">public.<wbr>t</span></span>"), "{}", title_markup(&view));
        }
        // A name with a character that cannot be seen: a token in the markup, a text token in the text.
        let mut odd = update_change(1);
        odd.table.name = "t\u{202e}x".into();
        let view = crate::view::change_view(&odd, "u".into());
        assert_eq!(title_text(&view), "Update 1 row in public.\"t<U+202E>x\"");
        assert!(title_markup(&view).contains("data-u=\"U+202E\""), "{}", title_markup(&view));
    }

    #[test]
    fn technical_details_give_each_row_digest_with_its_key() {
        // Audit E, section 4: the row digests of an applied change, each with its key.
        let mut change = update_change(2);
        change.status = Status::Applied;
        change.execution = Some(crate::model::Execution {
            outcome: "applied".into(),
            transaction_id: "9".into(),
            transaction_time: "2026-12-17 15:26:20+00".into(),
            row_digests: vec![
                crate::model::RowDigest { key: OrderedMap(vec![("id".into(), "0".into())]), digest: "a".repeat(64) },
                crate::model::RowDigest { key: OrderedMap(vec![("id".into(), "1\u{202e}".into())]), digest: "b".repeat(64) },
            ],
            learned_from: "commit reply".into(),
        });
        let html = render(&change, &context(Asked::default(), None));
        assert!(html.contains("<dt>Row digests, 2 rows as read back</dt>"), "{html}");
        assert!(html.contains(&format!("<span class=\"rd\"><span>id 0</span> <code class=\"digest\">{}</code></span>", "a".repeat(64))));
        assert!(html.contains(&format!("<span class=\"rd\"><span>id 1&lt;U+202E&gt;</span> <code class=\"digest\">{}</code></span>", "b".repeat(64))), "a key's hidden character as a text token");
    }


    #[test]
    fn r1_13_a_change_of_another_engine_is_drawn_as_it_is() {
        // Audit R1-13: the head, the banner and the toast say why it was not written, not that
        // the rows changed.
        let mut change = update_change(1);
        change.status = Status::Stale;
        change.status_reason = Some("This change was reviewed on a MySQL database; this install is set up for PostgreSQL. Nothing was written.".into());
        let view = crate::view::change_view(&change, "u".into());
        let words = decided_words(&view);
        assert!(!words.contains("rows changed"), "{words}");
        assert!(words.contains("another kind of database"), "{words}");
        let (html, _) = detail_pane(&view, &context(Asked::default(), None));
        assert!(!html.contains("A row or the table changed"), "{html}");
        assert!(!html.contains("They no longer held the values you reviewed"), "{html}");
        assert!(html.contains("another kind of database"), "{html}");
    }

    #[test]
    fn r12_the_cannot_decide_page_names_the_rows_of_a_sealed_marker_row_and_no_receipt_says_one_transaction_but_the_commit_replys() {
        // Ruling R12 of the owner's decisions (B19's own test).
        use crate::engine::words::{MYSQL_NO_PROOF, MYSQL_SEALED, mysql_rows_to_look_at};
        let mut change = update_change(3);
        change.engine = Some(crate::engine::MYSQL.into());
        change.table = crate::model::TableName { schema: "app".into(), name: "t".into() };
        change.status = Status::Unknown;
        let rows = mysql_rows_to_look_at("app.t", &["[\"0\"]".to_string(), "[\"2\"]".to_string()]);
        change.status_reason = Some(format!(
            "Unknown. Chopmark cannot decide this from the database: the reply to COMMIT was lost, so Chopmark did not get the server's OK to COMMIT itself. {MYSQL_SEALED} {MYSQL_NO_PROOF} The cells this change writes hold its values. {rows} A person must look: rows that hold the after values do not prove that this change wrote them, and rows that hold other values do not prove that it did not; MySQL's binary log, where it is kept, shows which transactions wrote them."
        ));
        let html = render(&change, &context(Asked::default(), None));
        let text = text_of(&html);
        assert!(text.contains("Rows to look at: id 0 and id 2."), "the short list outside the box: {text}");
        assert!(html.contains("href=\"#row-0\"") && html.contains("href=\"#row-2\"") && !html.contains("href=\"#row-1\""), "{html}");
        assert!(text.contains(MYSQL_SEALED) && text.contains(MYSQL_NO_PROOF) && text.contains(&rows), "the box: {text}");
        for gone in ["Checking", "not known yet", "less and less often", "in one transaction"] {
            assert!(!text.contains(gone), "{gone}: {text}");
        }
        // The receipt's sentence about one transaction: only on a change applied from the commit reply.
        change.status = Status::Applied;
        change.status_reason = Some("Applied.".into());
        for (learned, one) in [("commit reply", true), ("recovery", false), ("marker from an earlier attempt", false)] {
            change.execution = Some(crate::model::Execution { outcome: "applied".into(), transaction_id: String::new(), transaction_time: "2026-12-20 00:00:01.000000".into(), row_digests: vec![], learned_from: learned.into() });
            let text = text_of(&render(&change, &context(Asked::default(), None)));
            assert_eq!(text.contains("in one transaction, exactly as shown below"), one, "{learned}: {text}");
            assert_eq!(text.contains("not from the server's OK to COMMIT"), !one, "{learned}: {text}");
        }
        // Postgres keeps its receipt whatever its source.
        change.engine = None;
        let text = text_of(&render(&change, &context(Asked::default(), None)));
        assert!(text.contains("in one transaction, exactly as shown below"), "{text}");
    }
}
