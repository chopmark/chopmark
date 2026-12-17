// The change sheet (design section 24.4): one change on one raised panel. In order: the
// sentence, which is the page's h1, with the way to the decision or the stamp at its right
// (the facts row is gone, design section 24.14, D1); the status, with an explanation and a
// next step for every status but Pending and Applied (an applied change has the stamp); the
// agent's reason, checked like a cell; then, on a change that waits for a decision, three
// numbered sections: 1 Look at these first, 2 Rows (opening with the patterns on a change
// of more than 3 rows when they summarise), 3 Decide. Technical details, with the Timeline,
// sit folded before Decide.
//
// The Decide block shows one form at a time, chosen by a link (?decide=approve or
// ?decide=reject): so the page never has more than one passphrase field or more than one
// submit button in a form, and Enter does what the visible button says.

use crate::flags::{Flag, Kind, Place, flags};
use crate::model::{Action, Status};
use crate::page::{
    Shell, badge, cell_markup, clock, clock_ms, code_markup, cut_value, database_words, document, esc, mixed_note, mixed_words, name_markup, name_notes,
    plain_value, prose_markup, shown_markup, status_word, text_markup, thousands, unseen_note, unseen_words, value_markup, value_notes,
};
use crate::pg::Cell;
use crate::view::{CellView, ChangeView, RowView, StaleCellView, StaleRowView};
use std::collections::HashMap;

/// Rows on one page of the Rows section.
pub const ROWS_PAGE: usize = 50;
/// More distinct patterns than this are not listed; they are grouped per column.
pub const MAX_PATTERNS: usize = 20;
/// The Rows section opens in the table view, except for a change of at most this many rows
/// whose table would show more than CARDS_COLUMNS value columns: then in the cards view
/// (design section 24.14, D5).
pub const CARDS_ROWS: usize = 3;
pub const CARDS_COLUMNS: usize = 6;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Mode {
    Approve,
    Reject,
}

impl Mode {
    pub fn as_str(self) -> &'static str {
        match self {
            Mode::Approve => "approve",
            Mode::Reject => "reject",
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum View {
    Cards,
    Table,
}

impl View {
    fn as_str(self) -> &'static str {
        match self {
            View::Cards => "cards",
            View::Table => "table",
        }
    }
}

/// What the address asked for: the Decide mode, the rows' view, the page of rows, a
/// pattern to show the rows of. Anything else in the query is ignored.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Asked {
    pub mode: Option<Mode>,
    pub view: Option<View>,
    pub page: usize,
    pub pattern: Option<String>,
}

impl Asked {
    pub fn from_query(query: &std::collections::HashMap<String, String>) -> Asked {
        Asked {
            mode: match query.get("decide").map(String::as_str) {
                Some("approve") => Some(Mode::Approve),
                Some("reject") => Some(Mode::Reject),
                _ => None,
            },
            view: match query.get("view").map(String::as_str) {
                Some("cards") => Some(View::Cards),
                Some("table") => Some(View::Table),
                _ => None,
            },
            page: query.get("page").and_then(|p| p.parse::<usize>().ok()).filter(|p| *p >= 1 && *p <= 100_000).unwrap_or(1),
            pattern: query.get("pattern").filter(|p| p.len() <= 32 && p.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')).cloned(),
        }
    }
}

/// Where an error on the page belongs: by the Decide form, or at the top of the sheet.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum ErrorAt {
    Form,
    Top,
}

/// What a change page needs besides the change.
pub struct Context<'a> {
    pub shell: &'a Shell<'a>,
    pub asked: Asked,
    pub error: Option<(String, ErrorAt)>,
    /// The message to the agent, kept when a reject comes back with an error.
    pub message: String,
    pub now_ms: i64,
    pub recovery_interval_ms: u64,
    pub retention_days: u64,
    /// The changes waiting for review, newest first, for "Waiting 2 of 3".
    pub waiting: Vec<String>,
}

fn plural(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

fn is_number(type_name: &str) -> bool {
    ["smallint", "integer", "bigint", "numeric", "real", "double precision", "money", "oid"].iter().any(|t| type_name.starts_with(t))
}

/// Values longer than this wrap at word boundaries inside a column of 40 characters; shorter
/// ones, and column names, stay on one line (design section 24.15, M1).
pub const ONE_LINE: usize = 32;

/// Whether a value in the rows table is longer than ONE_LINE characters, or holds a line break.
fn long_value(value: &Cell) -> bool {
    value.as_deref().is_some_and(|t| t.contains('\n') || t.chars().count() > ONE_LINE)
}

fn short(id: &str) -> String {
    id.chars().take(8).collect()
}

/// A key's values as one line: "42", "42, eu".
fn key_values(row: &RowView) -> String {
    row.key.0.iter().map(|(_, v)| plain_value(&Some(v.clone()), "")).collect::<Vec<_>>().join(", ")
}

/// A key's values in the line's own font, not as code, each still escaped, with its white
/// space kept and the token in place (design section 24.15, S9): "42", "42, eu". The line is
/// one span, so the summary's gap does not open before the number.
fn key_line(row: &RowView) -> String {
    row.key.0.iter().map(|(_, v)| prose_markup(v)).collect::<Vec<_>>().join(", ")
}

/// A key's values as plain text, for names of tables.
fn key_text(row: &RowView) -> String {
    row.key.0.iter().map(|(_, v)| v.as_str()).collect::<Vec<_>>().join(", ")
}

/// "id = 42", as cards head their rows.
fn key_markup(row: &RowView) -> String {
    row.key
        .0
        .iter()
        .enumerate()
        .map(|(i, (column, value))| format!("{}{} = {}", if i > 0 { ", " } else { "" }, shown_markup(column), cell_markup(&Some(value.clone()))))
        .collect()
}

fn value(cell: &Option<Cell>) -> Cell {
    cell.clone().flatten()
}

/// The places of the key's columns.
fn key_columns(view: &ChangeView) -> Vec<usize> {
    view.primary_key.iter().filter_map(|k| view.columns.iter().position(|c| &c.0 == k)).collect()
}

/// The value columns the rows table shows across for the rows `rows`: for an update, those
/// changed in them, with any column of those rows that had changed since (design sections
/// 24.13, M3, and 24.15, M2); for an insert or a delete, every column but the key, which
/// heads each row.
fn table_columns(view: &ChangeView, rows: &[usize]) -> Vec<usize> {
    match view.action {
        Action::Update => {
            let mut cols: Vec<usize> = rows.iter().flat_map(|r| view.rows[*r].changed.iter().map(|c| c.index)).collect();
            cols.extend(rows.iter().flat_map(|r| stale_cells(view, *r).iter().map(|s| s.index)));
            cols.sort_unstable();
            cols.dedup();
            cols
        }
        _ => {
            let key = key_columns(view);
            (0..view.columns.len()).filter(|i| !key.contains(i)).collect()
        }
    }
}

/// The view the Rows section opens in when the address does not choose one (design section
/// 24.14, D5): the table, for any number of rows and any action, except when the change has
/// at most 3 rows and its table would show more than 6 value columns, where a wide table
/// would scroll sideways for a few rows. Under 720 pixels either view is drawn as blocks.
fn default_view(view: &ChangeView) -> View {
    let all: Vec<usize> = (0..view.rows.len()).collect();
    if view.rows.len() <= CARDS_ROWS && table_columns(view, &all).len() > CARDS_COLUMNS { View::Cards } else { View::Table }
}

/// The links of this page: its own address with a query, and a fragment.
struct Here<'a> {
    base: String,
    asked: &'a Asked,
}

impl Here<'_> {
    fn href(&self, mode: Option<Mode>, view: Option<View>, page: usize, pattern: Option<&str>, fragment: &str) -> String {
        let mut q = Vec::new();
        if let Some(m) = mode {
            q.push(format!("decide={}", m.as_str()));
        }
        if let Some(v) = view {
            q.push(format!("view={}", v.as_str()));
        }
        if page > 1 {
            q.push(format!("page={page}"));
        }
        if let Some(p) = pattern {
            q.push(format!("pattern={}", esc(p)));
        }
        let query = if q.is_empty() { String::new() } else { format!("?{}", q.join("&amp;")) };
        format!("{}{query}{fragment}", self.base)
    }

    /// The same page in another Decide mode, landing on the Decide heading.
    fn mode(&self, mode: Mode) -> String {
        self.href(Some(mode), self.asked.view, self.asked.page, self.asked.pattern.as_deref(), "#decide-h")
    }
}

// ---- patterns ----------------------------------------------------------------

/// A group of rows with the same transitions (design section 24.4): across every changed
/// column, or, when there are too many, in one column.
struct Pattern {
    id: String,
    rows: Vec<usize>,
    flags: usize,
    /// (column index, before, after)
    cells: Vec<(usize, Cell, Cell)>,
    column: Option<usize>,
}

/// Orders groups: flagged first, then the rarest, then by their first row; and names them.
fn order(mut groups: Vec<(Vec<(usize, Cell, Cell)>, Vec<usize>, usize)>, prefix: &str, column: Option<usize>) -> Vec<Pattern> {
    groups.sort_by(|a, b| (a.2 == 0).cmp(&(b.2 == 0)).then(a.1.len().cmp(&b.1.len())).then(a.1[0].cmp(&b.1[0])));
    groups.into_iter().enumerate().map(|(n, (cells, rows, flags))| Pattern { id: format!("{prefix}{n}"), rows, flags, cells, column }).collect()
}

/// The patterns of an update, and, when there are more than MAX_PATTERNS, how many
/// different ones there are (then the patterns are per column).
fn patterns(view: &ChangeView, row_flags: &[usize], cell_flag: &dyn Fn(usize, usize) -> bool) -> (Vec<Pattern>, Option<usize>) {
    // Grouped through a map from each signature to its group (design section 24.12).
    let mut groups: Vec<(Vec<(usize, Cell, Cell)>, Vec<usize>, usize)> = Vec::new();
    let mut found: HashMap<Vec<(usize, Cell, Cell)>, usize> = HashMap::new();
    for (r, row) in view.rows.iter().enumerate() {
        let signature: Vec<(usize, Cell, Cell)> = row.changed.iter().map(|c| (c.index, value(&c.before), value(&c.after))).collect();
        match found.get(&signature) {
            Some(&g) => {
                groups[g].1.push(r);
                groups[g].2 += row_flags[r];
            }
            None => {
                found.insert(signature.clone(), groups.len());
                groups.push((signature, vec![r], row_flags[r]));
            }
        }
    }
    if groups.len() <= MAX_PATTERNS {
        return (order(groups, "r", None), None);
    }
    let distinct = groups.len();
    let mut columns: Vec<usize> = view.rows.iter().flat_map(|r| r.changed.iter().map(|c| c.index)).collect();
    columns.sort_unstable();
    columns.dedup();
    let mut out = Vec::new();
    for col in columns {
        let mut per: Vec<(Vec<(usize, Cell, Cell)>, Vec<usize>, usize)> = Vec::new();
        let mut found: HashMap<Vec<(usize, Cell, Cell)>, usize> = HashMap::new();
        for (r, row) in view.rows.iter().enumerate() {
            let Some(c) = row.changed.iter().find(|c| c.index == col) else { continue };
            let cell = vec![(col, value(&c.before), value(&c.after))];
            let flagged = usize::from(cell_flag(r, col));
            match found.get(&cell) {
                Some(&g) => {
                    per[g].1.push(r);
                    per[g].2 += flagged;
                }
                None => {
                    found.insert(cell.clone(), per.len());
                    per.push((cell, vec![r], flagged));
                }
            }
        }
        out.extend(order(per, &format!("c{col}-"), Some(col)));
    }
    (out, Some(distinct))
}

/// "`free` → `pro`, `19.00` → `20.00`", with the column named for screen readers. A long
/// value is cut after 120 characters unless a row of the pattern has a flag in its column
/// (`flagged`), or something marked sits past the cut (design section 24.13, M2).
fn transition(view: &ChangeView, cells: &[(usize, Cell, Cell)], show_names: bool, flagged: &std::collections::HashSet<usize>) -> String {
    cells
        .iter()
        .map(|(col, b, a)| {
            let whole = flagged.contains(col);
            let name = view.columns.get(*col).map(|c| c.0.as_str()).unwrap_or("");
            let named = if show_names {
                format!("{} ", shown_markup(&crate::sql::shown_name(name)))
            } else {
                format!("<span class=\"vh\">{}: </span>", esc(&crate::sql::shown_name(name)))
            };
            format!(
                "{named}<span class=\"side\">Before</span>{}<span class=\"arr\" aria-hidden=\"true\">→</span><span class=\"side\">After</span>{}",
                cut_value(b, "b", whole),
                cut_value(a, "a", whole)
            )
        })
        .collect::<Vec<_>>()
        .join("<span class=\"sep\">,</span> ")
}

// ---- notes on a cell ---------------------------------------------------------------

/// The values of a cell that a note about them is about: after, then before.
fn texts_of(cell: &CellView) -> Vec<&str> {
    [&cell.after, &cell.before].into_iter().filter_map(|v| v.as_ref().and_then(|c| c.as_deref())).collect()
}

/// The sentence on a time the database filled, in the tense of the status (design
/// section 24.13, M8).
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

/// What the page says under a value: its flags, which come from the cell's flags (`kinds`,
/// from `flags::cell_flags`), the same ones Look at these first lists (design section
/// 24.12). How the database filled a new row's cell is a word in the cell (`provenance`).
fn cell_notes(status: Status, cell: &CellView, kinds: &[Kind]) -> String {
    let mut out = String::new();
    for kind in kinds {
        out.push_str(&match kind {
            Kind::Unseen(chars, side) => unseen_note(chars, *side),
            Kind::Mixed(chars, side) => mixed_note(&texts_of(cell), chars, *side),
            Kind::Asked { asked, stored } => format!(
                "<span class=\"note flag\" data-asked=\"true\">Asked for {}. The database stores {}.</span>",
                code_markup(asked, ""),
                code_markup(stored, "")
            ),
            Kind::ByDatabase => "<span class=\"note flag\" data-database=\"true\">Not asked: changed by the database.</span>".into(),
            Kind::Becomes("null") => "<span class=\"note flag\" data-becomes=\"null\">Becomes null.</span>".into(),
            Kind::Becomes(_) => "<span class=\"note flag\" data-becomes=\"empty\">Becomes empty text.</span>".into(),
            Kind::EdgeSpace(where_) => crate::page::edge_space_note(where_),
            Kind::Time => {
                let mut note = format!("<span class=\"note flag\" data-filled=\"time\">{}</span>", time_words(status));
                // A date or time without a zone, filled in UTC (design section 23.16, S7).
                if cell.utc.is_some() {
                    note.push_str("<span class=\"note\" data-utc=\"true\">The time is in UTC: the column has no time zone.</span>");
                }
                note
            }
            Kind::Zone(zone) => format!("<span class=\"note flag\" data-zone=\"warning\">{}</span>", zone_words(zone)),
            Kind::Undo(_) => String::new(),
        });
    }
    out
}

/// How the database filled a new row's cell, as one small word after the value (design
/// section 24.13, M7): None for a value the agent gave, and for a time, which is a flag.
fn provenance(cell: &CellView) -> Option<&'static str> {
    match (cell.kind, cell.filled) {
        ("database", Some("time")) | (_, None) => None,
        ("database", Some("sequence")) => Some("sequence"),
        ("database", Some("default")) => Some("default"),
        ("database", Some("uuid")) => Some("random"),
        ("database", Some("generated")) => Some("generated"),
        ("database", Some(_)) => Some("no default"),
        _ => None,
    }
}

/// The word in the cell, as markup.
fn provenance_word(cell: &CellView) -> String {
    provenance(cell).map(|w| format!(" <span class=\"type pv\">{w}</span>")).unwrap_or_default()
}

/// One sentence under the rows for each word `provenance` put in a cell, in the tense of
/// the status (design section 24.13, M7 and M8).
fn provenance_lines(view: &ChangeView) -> String {
    let mut words: Vec<&str> = view.rows.iter().flat_map(|r| r.changed.iter().filter_map(provenance)).collect();
    words.sort_unstable();
    words.dedup();
    let pending = view.status == Status::Pending;
    let applied = view.status == Status::Applied;
    words
        .iter()
        .map(|w| {
            let said = match *w {
                "sequence" if pending => "means Chopmark took the next number of the column's sequence when the agent proposed. Approving stores the same number.",
                "sequence" if applied => "means Chopmark took the next number of the column's sequence when the agent proposed, and stored that number.",
                "sequence" => "means Chopmark took the next number of the column's sequence when the agent proposed.",
                "default" => "means the agent gave no value, so the column's default fills it.",
                "random" if pending => "means a random uuid the database made when the agent proposed. Approving stores the same value.",
                "random" if applied => "means a random uuid the database made when the agent proposed. Chopmark stored the same value.",
                "random" => "means a random uuid the database made when the agent proposed.",
                "generated" => "means the database computes it from the row (a generated column).",
                _ => "means the agent gave no value and the column has no default, so it is null.",
            };
            let code = match *w {
                "random" => "uuid",
                "no default" => "null",
                other => other,
            };
            format!("<p class=\"help after-rows\" data-filled=\"{code}\"><span class=\"type\">{w}</span> {said}</p>")
        })
        .collect()
}

// ---- the rows that had changed (design sections 24.13, M3, and 24.15, M2) ----------

/// Row `r` among the rows of a stale change that had changed or were gone, if it is one.
fn stale_entry(view: &ChangeView, r: usize) -> Option<&StaleRowView> {
    view.stale.as_ref().and_then(|s| s.rows.iter().find(|e| e.row == r))
}

/// The kept cells of row `r` of a stale change, when it had changed.
fn stale_cells(view: &ChangeView, r: usize) -> &[StaleCellView] {
    stale_entry(view, r).map(|e| e.cells.as_slice()).unwrap_or(&[])
}

/// A value in the sentence on a changed cell, cut when long as Patterns cut it (never in a
/// part drawn marked). A text at approval that the record kept only in part ends the same
/// way, with the whole text's length.
fn since_value(value: &Cell, chars: Option<usize>) -> String {
    match (value, chars) {
        (Some(t), Some(n)) => {
            format!("<code>{}<span class=\"ell\" aria-hidden=\"true\">…</span></code><span class=\"len\">{} characters</span>", text_markup(t), thousands(n))
        }
        _ => cut_value(value, "", false),
    }
}

/// "Changed since", then "`v` was `one` when proposed and `changed behind back` when you
/// approved.", and after the last kept cell of the row, how many more cells of it had changed.
fn since_note(view: &ChangeView, entry: &StaleRowView, cell: &StaleCellView) -> String {
    let mut out = format!(
        "<span class=\"fw\">Changed since</span><span class=\"note flag\" data-changed=\"since\">{} was {} when proposed and {} when you approved.</span>",
        shown_markup(&crate::sql::shown_name(&view.columns[cell.index].0)),
        since_value(&cell.was, None),
        since_value(&cell.now, cell.now_chars)
    );
    if entry.more_cells > 0 && entry.cells.last().is_some_and(|last| last.index == cell.index) {
        out.push_str(&format!(
            "<span class=\"note flag\" data-changed=\"more\">{} of this row had changed too.</span>",
            plural(entry.more_cells, "more cell", "more cells")
        ));
    }
    out
}

/// What a row that is gone says, in the table's sub-row and at the top of its card (design
/// section 24.15, M2).
const GONE_NOTE: &str = "<span class=\"fw\">Changed since</span><span class=\"note flag\" data-changed=\"gone\">This row no longer exists, or its key changed.</span>";

// ---- rows -------------------------------------------------------------------------

struct Rows<'a> {
    view: &'a ChangeView,
    /// The rows of this page, by their index in the change.
    shown: Vec<usize>,
    /// The flags of each cell, by (row, column), computed once for the page.
    kinds: &'a HashMap<(usize, usize), Vec<Kind>>,
    /// Each column's place, by its exact name.
    column_index: HashMap<&'a str, usize>,
    /// The table's name, "Rows 1 to 50 of 120" (design section 24.13, AR9).
    label: String,
}

impl Rows<'_> {
    fn kinds_of(&self, row: usize, column: usize) -> &[Kind] {
        self.kinds.get(&(row, column)).map(Vec::as_slice).unwrap_or(&[])
    }

    // The tables of rows become blocks under 720 pixels, so they say their roles in the
    // markup too (design section 24.13, AR7): a browser may drop a table's roles when it
    // is not drawn as a table.
    //
    // A card's columns are 224, 320 and 320 pixels wide, set by classes, and its top rule is
    // on its heading. The header row "Column, Before, After" is seen on the first card of
    // the page only; on the others it is kept for screen readers (design section 24.14, S3).
    fn cards(&self) -> String {
        let action = self.view.action;
        let status = self.view.status;
        let cols = match action {
            Action::Update => "<colgroup><col class=\"cw-n\"><col class=\"cw-v\"><col class=\"cw-v\"></colgroup>",
            _ => "<colgroup><col class=\"cw-n\"><col class=\"cw-v\"></colgroup>",
        };
        let mut out = String::new();
        for (n, &r) in self.shown.iter().enumerate() {
            let head_row = if n == 0 { "<tr role=\"row\">" } else { "<tr class=\"vh\" role=\"row\">" };
            let row = &self.view.rows[r];
            let class = match action {
                Action::Update => "upd",
                Action::Insert => "ins",
                Action::Delete => "del",
            };
            let heading = match action {
                Action::Update => format!("Row {}", key_markup(row)),
                _ => format!("{}: {}", row_word(action, status), key_markup(row)),
            };
            let head = match action {
                Action::Update => "<th scope=\"col\" class=\"c1\" role=\"columnheader\">Column</th><th scope=\"col\" role=\"columnheader\">Before</th><th scope=\"col\" role=\"columnheader\">After</th>",
                Action::Insert => "<th scope=\"col\" class=\"c1\" role=\"columnheader\">Column</th><th scope=\"col\" role=\"columnheader\">After</th>",
                Action::Delete => "<th scope=\"col\" class=\"c1\" role=\"columnheader\">Column</th><th scope=\"col\" role=\"columnheader\">Before</th>",
            };
            let mut body = String::new();
            // A row that is gone says so first, flagged (design section 24.15, M2).
            let entry = stale_entry(self.view, r);
            if entry.is_some_and(|e| e.gone) {
                body.push_str(&format!(
                    "<tr class=\"since\" role=\"row\"><th scope=\"row\" class=\"c1\" role=\"rowheader\"><span class=\"vh\">Row {}, changed since</span></th><td class=\"flag\" colspan=\"{}\" id=\"gone-{r}\" tabindex=\"-1\" role=\"cell\">{GONE_NOTE}</td></tr>",
                    esc(&key_text(row)),
                    if action == Action::Update { 2 } else { 1 }
                ));
            }
            // A cell the change leaves as it is but that had changed since is shown too, in
            // its place, flagged (design section 24.13, M3).
            let stale = stale_cells(self.view, r);
            let mut cells: Vec<&CellView> = row.changed.iter().chain(row.untouched.iter().filter(|c| stale.iter().any(|s| s.index == c.index))).collect();
            cells.sort_by_key(|c| c.index);
            for cell in cells {
                let id = format!("c-{r}-{}", cell.index);
                let kinds = self.kinds_of(r, cell.index);
                let since = entry.and_then(|e| e.cells.iter().find(|s| s.index == cell.index).map(|s| since_note(self.view, e, s))).unwrap_or_default();
                let flagged = !kinds.is_empty() || !since.is_empty();
                let flag = if flagged { " flag" } else { "" };
                let fw = format!("{since}{}", if kinds.is_empty() { "" } else { "<span class=\"fw\">Flagged</span>" });
                let notes = cell_notes(status, cell, kinds);
                let column = format!("<th scope=\"row\" class=\"c1 col\" role=\"rowheader\">{}<span class=\"type\">{}</span></th>", name_markup(&cell.name), esc(&cell.type_name));
                let cells = match action {
                    Action::Update => format!(
                        "<td class=\"before\" data-label=\"Before\" role=\"cell\"><span class=\"side\">Before</span>{}</td><td class=\"after{flag}\" data-label=\"After\" id=\"{id}\" tabindex=\"-1\" role=\"cell\"><span class=\"side\">After</span>{}{fw}{notes}</td>",
                        value_markup(&value(&cell.before), "", flagged),
                        value_markup(&value(&cell.after), "", flagged)
                    ),
                    Action::Insert => format!(
                        "<td class=\"after{flag}\" data-label=\"After\" id=\"{id}\" tabindex=\"-1\" role=\"cell\"><span class=\"side\">After</span>{}{}{fw}{notes}</td>",
                        value_markup(&value(&cell.after), "", flagged),
                        provenance_word(cell)
                    ),
                    Action::Delete => format!(
                        "<td class=\"before{flag}\" data-label=\"Before\" id=\"{id}\" tabindex=\"-1\" role=\"cell\"><span class=\"side\">Before</span>{}{fw}{notes}</td>",
                        value_markup(&value(&cell.before), "", flagged)
                    ),
                };
                body.push_str(&format!("<tr data-col=\"{}\" data-kind=\"{}\" role=\"row\">{column}{cells}</tr>", esc(&cell.name), esc(cell.kind)));
            }
            out.push_str(&format!(
                "<div class=\"card row\" data-row=\"{r}\" data-action=\"{action}\" id=\"row-{r}\"><h3 class=\"card-h\" id=\"row-{r}-h\">{heading}</h3><table class=\"ct {class}\" aria-labelledby=\"row-{r}-h\" role=\"table\">{cols}<thead>{head_row}{head}</tr></thead><tbody>{body}</tbody></table>{}</div>",
                self.untouched(r),
                action = action.as_str(),
            ));
        }
        out
    }

    /// The cells a row of an update leaves as they are, in one disclosure: at the end of the
    /// row's card, or under a table of up to 3 rows (design section 24.4). The key is not
    /// listed again: the row's heading names it (design section 24.13, S15).
    fn untouched(&self, r: usize) -> String {
        let row = &self.view.rows[r];
        // A cell that had changed since is with the rows, flagged, not folded away.
        let stale = stale_cells(self.view, r);
        let cells: Vec<&CellView> =
            row.untouched.iter().filter(|c| !self.view.primary_key.contains(&c.name) && !stale.iter().any(|s| s.index == c.index)).collect();
        if cells.is_empty() {
            return String::new();
        }
        format!(
            "<details class=\"ut\"><summary class=\"disc\" id=\"ut-{r}\"><span class=\"dbox\" aria-hidden=\"true\"></span><span>{} of row {}</span></summary><div class=\"disc-body\"><table class=\"ct\" aria-labelledby=\"ut-{r}\" role=\"table\"><tbody>{}</tbody></table></div></details>",
            plural(cells.len(), "untouched cell", "untouched cells"),
            key_line(row),
            cells
                .iter()
                .map(|c| format!(
                    "<tr data-col=\"{}\" data-kind=\"unchanged\" role=\"row\"><th scope=\"row\" class=\"c1 col\" role=\"rowheader\">{}<span class=\"type\">{}</span></th><td class=\"value\" data-label=\"Value\" role=\"cell\"><span class=\"side\">Value</span>{}</td></tr>",
                    esc(&c.name),
                    name_markup(&c.name),
                    esc(&c.type_name),
                    cell_markup(&value(&c.before))
                ))
                .collect::<String>()
        )
    }

    fn column_name(&self, index: usize) -> String {
        format!("<span class=\"cn\">{}</span>", shown_markup(&crate::sql::shown_name(&self.view.columns[index].0)))
    }

    fn table(&self) -> String {
        let view = self.view;
        let action = view.action;
        let key_columns = key_columns(view);
        // The columns across: for an update, those changed in the rows shown; for an insert
        // or a delete, every column but the key, which heads each row.
        let columns = table_columns(view, &self.shown);
        let key_head = key_columns.iter().map(|i| shown_markup(&crate::sql::shown_name(&view.columns[*i].0))).collect::<Vec<_>>().join(", ");
        let key_types = key_columns.iter().map(|i| esc(&view.columns[*i].1)).collect::<Vec<_>>().join(", ");
        let mut head = format!("<th scope=\"col\" class=\"k\" role=\"columnheader\">{key_head}<span class=\"hl2\"><span class=\"type\">{key_types}</span></span></th>");
        for &c in &columns {
            let (name, ty) = &view.columns[c];
            let num = if is_number(ty) { " class=\"num\"" } else { "" };
            // The second line is the type only; the Rows meta says "before → after" once
            // (design section 24.15, S6).
            head.push_str(&format!(
                "<th scope=\"col\"{num} role=\"columnheader\">{}<span class=\"hl2\"><span class=\"type\">{}</span></span></th>",
                shown_markup(&crate::sql::shown_name(name)),
                esc(ty)
            ));
        }
        let class = match action {
            Action::Update => "upd",
            Action::Insert => "ins",
            Action::Delete => "del",
        };
        let word = row_word(action, view.status);
        let mut body = String::new();
        for &r in &self.shown {
            let row = &view.rows[r];
            let by_column: HashMap<usize, &CellView> = row.changed.iter().map(|c| (c.index, c)).collect();
            // A new or deleted row's key values are its cells too: each is a target a flag can
            // link to (design section 24.12), with the word for how the database filled it.
            let targets = || {
                row.key
                    .0
                    .iter()
                    .map(|(name, v)| match self.column_index.get(name.as_str()) {
                        Some(ci) => format!(
                            "<span id=\"c-{r}-{ci}\" tabindex=\"-1\">{}</span>{}",
                            plain_value(&Some(v.clone()), ""),
                            by_column.get(ci).map(|c| provenance_word(c)).unwrap_or_default()
                        ),
                        None => plain_value(&Some(v.clone()), ""),
                    })
                    .collect::<Vec<_>>()
                    .join(", ")
            };
            let key = match action {
                Action::Update => key_values(row),
                Action::Insert => format!("<span class=\"pm\" aria-hidden=\"true\">+</span><span class=\"vh\">{word}: </span>{}", targets()),
                Action::Delete => format!("<span class=\"pm\" aria-hidden=\"true\">−</span><span class=\"vh\">{word}: </span>{}", targets()),
            };
            let stale = stale_cells(view, r);
            let mut cells = String::new();
            for &c in &columns {
                let num = if is_number(&view.columns[c].1) { " num" } else { "" };
                let since = stale.iter().any(|s| s.index == c);
                let Some(&cell) = by_column.get(&c) else {
                    // A changed column this row leaves as it is; flagged when it had changed since.
                    let same = row.untouched.iter().find(|x| x.index == c);
                    let before = same.map(|x| value(&x.before)).unwrap_or(None);
                    let (flag, target) = if since { (" flag", format!(" id=\"c-{r}-{c}\" tabindex=\"-1\"")) } else { ("", String::new()) };
                    cells.push_str(&format!(
                        "<td class=\"cell same{num}{flag}{}\" data-col=\"{}\" data-kind=\"unchanged\"{target} role=\"cell\">{}<span class=\"side\">Unchanged</span>{}</td>",
                        if long_value(&before) { " stk" } else { "" },
                        esc(&view.columns[c].0),
                        self.column_name(c),
                        value_markup(&before, "b", since)
                    ));
                    continue;
                };
                let flagged = !self.kinds_of(r, c).is_empty() || since;
                let flag = if flagged { " flag" } else { "" };
                let id = format!("c-{r}-{c}");
                let (b, a) = (value(&cell.before), value(&cell.after));
                cells.push_str(&match action {
                    Action::Update => {
                        // Two lines only when before and after together are long: over 60
                        // characters on a wide screen, over 22 on a phone (design section
                        // 24.4, revision 2, R6). The hidden words stay either way.
                        let length = b.as_deref().map_or(4, |t| t.chars().count()) + a.as_deref().map_or(4, |t| t.chars().count());
                        // A value with a line break stacks too: its lines are shown as they are.
                        let breaks = [&b, &a].iter().any(|v| v.as_deref().is_some_and(|t| t.contains('\n')));
                        // A value over 32 characters stacks and wraps at word boundaries inside
                        // 40 characters; a shorter one stays on one line (design section 24.15, M1).
                        let stack = if length > 60 || breaks || long_value(&b) || long_value(&a) { " stk pstk" } else if length > 22 { " pstk" } else { "" };
                        format!(
                            "<td class=\"cell{num}{flag}{stack}\" data-col=\"{}\" data-kind=\"{}\" id=\"{id}\" tabindex=\"-1\" role=\"cell\">{}<span class=\"side\">Before</span>{}<span class=\"ag\"><span class=\"arr\" aria-hidden=\"true\">→</span><span class=\"side\">After</span>{}</span></td>",
                            esc(&cell.name),
                            esc(cell.kind),
                            self.column_name(c),
                            value_markup(&b, "b", flagged),
                            value_markup(&a, "a", flagged),
                        )
                    }
                    Action::Insert => format!(
                        "<td class=\"after{num}{flag}{}\" data-col=\"{}\" data-kind=\"{}\" data-label=\"After\" id=\"{id}\" tabindex=\"-1\" role=\"cell\">{}<span class=\"side\">After</span>{}{}</td>",
                        if long_value(&a) { " stk" } else { "" },
                        esc(&cell.name),
                        esc(cell.kind),
                        self.column_name(c),
                        value_markup(&a, "", flagged),
                        provenance_word(cell)
                    ),
                    Action::Delete => format!(
                        "<td class=\"before{num}{flag}{}\" data-col=\"{}\" data-kind=\"deleted\" data-label=\"Before\" id=\"{id}\" tabindex=\"-1\" role=\"cell\">{}<span class=\"side\">Before</span>{}</td>",
                        if long_value(&b) { " stk" } else { "" },
                        esc(&cell.name),
                        self.column_name(c),
                        value_markup(&b, "", flagged)
                    ),
                });
            }
            // Each flagged cell's reason in a row of its own under the row (design section
            // 24.4, revision 2, R5), the key columns' too. Its words are in a box that takes no
            // width from the columns, so they wrap at a readable measure across the whole row
            // and never widen a column (design section 24.15, M1). Every sub-row but the last keeps
            // the rule below it hidden, so each reads as part of its row (design section
            // 24.13, M7).
            let mut noted: Vec<&CellView> = columns.iter().filter_map(|c| by_column.get(c).copied()).collect();
            noted.extend(row.changed.iter().filter(|x| key_columns.contains(&x.index)));
            // What had changed since comes first (design section 24.13, M3); a row that is gone
            // says so (design section 24.15, M2).
            let since_row = |inner: String, target: &str| {
                format!(
                    "<th scope=\"row\" class=\"k\" role=\"rowheader\"><span class=\"vh\">Row {}, changed since</span></th><td class=\"flag\" colspan=\"{}\"{target} role=\"cell\"><div class=\"sub\"><p>{inner}</p></div></td></tr>",
                    esc(&key_text(row)),
                    columns.len().max(1),
                )
            };
            let mut subs: Vec<String> = match stale_entry(view, r) {
                Some(e) if e.gone => vec![since_row(GONE_NOTE.to_string(), &format!(" id=\"gone-{r}\" tabindex=\"-1\""))],
                Some(e) => e.cells.iter().map(|s| since_row(since_note(view, e, s), "")).collect(),
                None => Vec::new(),
            };
            subs.extend(noted.into_iter().filter_map(|cell| {
                let kinds = self.kinds_of(r, cell.index);
                let notes = cell_notes(view.status, cell, kinds);
                (!notes.is_empty()).then(|| {
                    format!(
                        "<th scope=\"row\" class=\"k\" role=\"rowheader\"><span class=\"vh\">Row {}, flag</span></th><td class=\"flag\" colspan=\"{}\" role=\"cell\"><div class=\"sub\"><p><span class=\"fw\">Flagged</span>{}{notes}</p></div></td></tr>",
                        esc(&key_text(row)),
                        columns.len().max(1),
                        shown_markup(&crate::sql::shown_name(&cell.name)),
                    )
                })
            }));
            let has_sub = if subs.is_empty() { "" } else { " class=\"has-sub\"" };
            body.push_str(&format!("<tr data-row=\"{r}\" id=\"row-{r}\"{has_sub} role=\"row\"><th scope=\"row\" class=\"k\" role=\"rowheader\">{key}</th>{cells}</tr>"));
            for (i, sub) in subs.iter().enumerate() {
                let class = if i + 1 < subs.len() { "flagrow has-sub" } else { "flagrow" };
                body.push_str(&format!("<tr class=\"{class}\" role=\"row\">{sub}"));
            }
        }
        format!(
            "<div class=\"tw\"><div class=\"region\" role=\"region\" aria-label=\"Rows, scrolls sideways\" tabindex=\"0\"><table class=\"dt {class}\" aria-label=\"{}\" role=\"table\"><thead><tr role=\"row\">{head}</tr></thead><tbody>{body}</tbody></table></div></div>",
            esc(&self.label)
        )
    }
}

/// What a new or deleted row is called, in the tense of the status (design section 24.13,
/// M8): only a pending change speaks of what approving will do.
fn row_word(action: Action, status: Status) -> &'static str {
    match (action, status) {
        (Action::Update, _) => "Row",
        (Action::Insert, Status::Applied) => "Inserted row",
        (Action::Insert, _) => "New row",
        (Action::Delete, Status::Pending) => "Row to delete",
        (Action::Delete, Status::Applied) => "Deleted row",
        (Action::Delete, Status::Rejected | Status::Stale | Status::NotApplied) => "Row it would have deleted",
        (Action::Delete, _) => "Row the change deletes",
    }
}

// ---- the sheet ---------------------------------------------------------------------

/// "This change updates 40 rows of public.customers.", in the tense of its status.
fn sentence(view: &ChangeView) -> String {
    let n = view.counts.rows;
    let rows = plural(n, "row", "rows");
    let this = if view.kind == "undo" { "This undo" } else { "This change" };
    let table = shown_markup(&view.table);
    let (now, done, would) = match view.action {
        Action::Update => ("updates", "updated", "would have updated"),
        Action::Insert => ("inserts", "inserted", "would have inserted"),
        Action::Delete => ("deletes", "deleted", "would have deleted"),
    };
    let verb = match view.status {
        Status::Applied => done,
        Status::Rejected | Status::Stale | Status::NotApplied => would,
        _ => now,
    };
    let preposition = match view.action {
        Action::Update => "of",
        Action::Insert => "into",
        Action::Delete => "from",
    };
    format!("{this} {verb} {rows} {preposition} {table}.")
}

/// An undo says what it undoes and on which table (design section 23.16, S8).
fn undo_of(view: &ChangeView, root: &str) -> String {
    let (Some(of), true) = (&view.undo_of, view.kind == "undo") else { return String::new() };
    let table = shown_markup(&view.table);
    let what = match view.action {
        Action::Update => format!("puts back the values it changed in {table}"),
        Action::Delete => format!("deletes the rows it inserted into {table}"),
        Action::Insert => format!("puts back the rows it deleted from {table}"),
    };
    format!("<p class=\"undo-of\">Undo of change <a href=\"{root}changes/{id}\">{short}</a>: {what}.</p>", root = esc(root), id = esc(of), short = esc(&short(of)))
}

fn approved_at(view: &ChangeView) -> Option<&str> {
    view.receipt.as_ref().and_then(|r| r.authorisation.as_ref()).map(|a| a.approved_at.as_str())
}

fn applied_at(view: &ChangeView) -> Option<&str> {
    view.history.iter().rev().find(|h| h.status == Status::Applied).map(|h| h.at.as_str())
}

/// When the database committed an applied change, from its own clock, in milliseconds.
fn committed_ms(view: &ChangeView) -> Option<i64> {
    view.receipt.as_ref().and_then(|r| r.execution.as_ref()).and_then(|e| crate::util::ms_from_pg_time(&e.transaction_time))
}

fn status_line(view: &ChangeView, now_ms: i64) -> String {
    let approved = approved_at(view).map(|a| clock(a, now_ms)).unwrap_or_default();
    let (sentence, meta) = match view.status {
        // Pending needs no sentence: the badge says it (design section 24.13, M6). On a
        // phone the way to the decision is at the end of this line (S12).
        Status::Pending => (String::new(), format!("Proposed {} · {}", crate::page::ago(&view.created_at, now_ms), clock(&view.created_at, now_ms))),
        Status::Approved => (format!("Approved at {approved}. Chopmark is applying it now."), String::new()),
        // The stamp is the summary and the receipt the record: no line of its own (design
        // section 24.15, S12).
        Status::Applied => return String::new(),
        Status::Rejected => {
            let at = view.history.iter().rev().find(|h| h.status == Status::Rejected).map(|h| clock(&h.at, now_ms)).unwrap_or_default();
            (format!("Rejected at {at}."), String::new())
        }
        // The band says what happened (design section 24.13, M3).
        Status::Stale => (String::new(), String::new()),
        Status::NotApplied => (if approved.is_empty() { "Nothing was written.".to_string() } else { format!("Approved at {approved}.") }, String::new()),
        Status::Unknown => (format!("Approved at {approved}. The outcome is not known yet."), String::new()),
    };
    let sentence = if sentence.is_empty() { String::new() } else { format!("<span>{}</span>", esc(&sentence)) };
    let meta = if meta.is_empty() { String::new() } else { format!("<span class=\"meta\">{}</span>", esc(&meta)) };
    let to = if view.status == Status::Pending { "<a class=\"to-m\" href=\"#decide-h\">Go to the decision</a>" } else { "" };
    format!(
        "<p class=\"status status-{}\" data-status=\"{}\">{}{sentence}{meta}{to}</p>",
        crate::page::status_class(view.status),
        esc(view.status.as_str()),
        badge(view.status),
    )
}

/// How the person could check an unknown change themselves.
fn check_yourself(view: &ChangeView) -> String {
    let Some(row) = view.rows.first() else { return String::new() };
    let key = row.key.0.iter().map(|(k, v)| format!("{} {}", shown_markup(k), plain_value(&Some(v.clone()), ""))).collect::<Vec<_>>().join(", ");
    let table = shown_markup(&view.table);
    let more = if view.rows.len() > 1 { format!(" (and the other {} rows of this change)", view.rows.len() - 1) } else { String::new() };
    match view.action {
        Action::Insert => format!("<p>To check yourself, look for the row with {key} in {table}{more}. If it is there, the change was saved.</p>"),
        Action::Update => format!("<p>To check yourself, look at the row with {key} in {table}{more}. If it holds the values after, the change was saved.</p>"),
        Action::Delete => format!("<p>To check yourself, look for the row with {key} in {table}{more}. If it is gone, the change was saved.</p>"),
    }
}

/// The rows of a stale change named in the band, as links; past this many, a count.
const BAND_ROWS: usize = 5;

/// The status band (design section 24.4): what happened, and the safe next step.
/// `stale_links` are where the rows of a stale change that had changed are shown, in order.
fn band(view: &ChangeView, cx: &Context, stale_links: &[String]) -> String {
    let reason = view.status_reason.clone().unwrap_or_default();
    let refresh = format!("<a href=\"{}changes/{}\">Refresh</a>", esc(cx.shell.root), esc(&view.change_id));
    let inner = match view.status {
        Status::Pending | Status::Applied => return String::new(),
        Status::Approved => format!("<p class=\"lead\">Approved. Chopmark is applying it now.</p><p>Refresh this page to see the outcome. {refresh}</p>"),
        // The badge and the time say it was rejected; the band says what that did, and
        // quotes what the agent got on a line of its own (design section 24.13, M6).
        Status::Rejected => match &view.person_message {
            Some(m) => format!(
                "<p class=\"lead\">Nothing was written.</p><p>Your message to the agent:</p><p class=\"quote\" data-message=\"true\">“{}”{}</p>",
                prose_markup(m),
                value_notes(m)
            ),
            None => "<p class=\"lead\">Nothing was written.</p><p data-message=\"true\">You sent the agent no message.</p>".into(),
        },
        // One sentence, built from what the record holds; Chopmark's own message is in
        // Technical details (design section 24.13, M3). The sentence for the agent wraps
        // and can be read whole (M4, F1).
        Status::Stale => {
            let approved = approved_at(view).map(|a| format!("You approved it at {}, but", clock(a, cx.now_ms)));
            // Every row the record names, each a link to where it is shown, the first five
            // by name (design section 24.15, M2).
            let what = match &view.stale {
                Some(s) if stale_links.len() == s.rows.len() => {
                    let key = |e: &StaleRowView| key_values(&view.rows[e.row]);
                    let rest = s.rows.len().saturating_sub(BAND_ROWS) + s.more_rows;
                    let named = if s.rows.len() == 1 {
                        let one = format!("<a href=\"{}\">row {}</a>", stale_links[0], key(&s.rows[0]));
                        if rest > 0 { format!("{one} and {}", plural(rest, "more row", "more rows")) } else { one }
                    } else {
                        let links: Vec<String> = s.rows.iter().zip(stale_links).take(BAND_ROWS).map(|(e, href)| format!("<a href=\"{href}\">{}</a>", key(e))).collect();
                        if rest > 0 {
                            format!("rows {} and {rest} more", links.join(", "))
                        } else {
                            let (last, first) = links.split_last().expect("two rows or more");
                            format!("rows {} and {last}", first.join(", "))
                        }
                    };
                    let since = if approved.is_some() { "" } else { " since the agent proposed it" };
                    format!("{named} had changed{since}")
                }
                _ => "a row or the table had changed since the agent proposed it".to_string(),
            };
            let approved = approved.unwrap_or_else(|| "But".into());
            // The sentence for the agent is as tall as its text (design section 24.15, S4).
            format!(
                "<p class=\"lead\">Not applied.</p><p>{approved} {what}, so nothing was written.</p><div class=\"copyline\"><label class=\"lab\" for=\"tell\">A sentence to give the agent</label><textarea class=\"field copy\" id=\"tell\" readonly rows=\"2\">\nChange {} went stale. Propose it again from the current data.</textarea></div><p><a href=\"{}\">Back to the Inbox</a></p>",
                esc(&short(&view.change_id)),
                esc(cx.shell.root)
            )
        }
        Status::NotApplied => format!(
            "<p class=\"lead\">Not applied. Nothing was written.</p><pre class=\"mono-block\">{}</pre><p>Fix what stopped it, then ask the agent to propose the change again.</p>",
            esc(&reason)
        ),
        Status::Unknown => {
            let seconds = cx.recovery_interval_ms.div_ceil(1000).max(1);
            format!(
                "<p class=\"lead\">Chopmark does not know if this change was saved.</p><p>The database did not answer after you approved. Do not ask the agent to propose it again yet, or the change may be made twice.</p><p>Chopmark asks the database again every {}. Refresh this page to see the latest. {refresh}</p>{}<p class=\"meta\">{}</p>",
                plural(seconds as usize, "second", "seconds"),
                check_yourself(view),
                prose_markup(&reason)
            )
        }
    };
    format!("<div class=\"band\">{inner}</div>")
}

/// A history entry in words: the page's own for a step, or the note Chopmark recorded with
/// it, quoted as it is (it can hold values from the database).
fn timeline_words(entry: &crate::model::HistoryEntry) -> String {
    match entry.note.as_deref() {
        Some("proposed") => "Proposed by the agent.".into(),
        Some(note) if !note.is_empty() => prose_markup(note),
        _ => format!("{}.", status_word(entry.status)),
    }
}

/// The Timeline: the times are when Chopmark recorded each step, on its own clock (design
/// section 24.13, M5).
fn timeline(view: &ChangeView, now_ms: i64) -> String {
    view.history.iter().map(|h| format!("<dt class=\"t\">{}</dt><dd>{}</dd>", esc(&clock(&h.at, now_ms)), timeline_words(h))).collect()
}

fn receipt(view: &ChangeView, now_ms: i64) -> String {
    let Some(r) = &view.receipt else { return String::new() };
    let Some(e) = &r.execution else { return String::new() };
    let learned = match e.learned_from.as_str() {
        "commit reply" => "Applied. The database confirmed the commit.",
        "recovery" => "Applied. Chopmark learned it afterwards, from its marker row in chopmark.applied.",
        _ => "Applied by an earlier attempt: Chopmark found its marker row in chopmark.applied.",
    };
    // One zone and one precision on the visible page: local time, whole seconds (design
    // section 24.13, M5). The database's own text is in Technical details.
    let committed = committed_ms(view).map(crate::util::local_full).unwrap_or_else(|| e.transaction_time.clone());
    // The database first, in the words the bar uses, so the receipt is a whole record
    // without the facts row (design section 24.14, D1).
    let mut rows = format!(
        "<dt>Database</dt><dd>{}</dd><dt>Outcome</dt><dd>{learned}</dd><dt>Transaction id</dt><dd><code>{}</code></dd><dt>Committed</dt><dd><code>{}</code></dd>",
        database_words(&view.database_identity.database, &view.database_host, &view.database_port),
        esc(&e.transaction_id),
        esc(&committed)
    );
    if let Some(a) = &r.authorisation {
        // The page's own words for how it was approved; the record keeps its note for the
        // agent's receipt (design section 24.13, M6).
        let note = if a.method == "passphrase" {
            "Approved with the passphrase, not a key. This shows that someone who knew the passphrase approved this digest. It does not show who.".to_string()
        } else {
            prose_markup(&a.note)
        };
        rows.push_str(&format!(
            "<dt>Approved</dt><dd>By passphrase, as {}, at <code>{}</code></dd><dt>Approved digest</dt><dd><code class=\"digest\">{}</code></dd><dt>Note</dt><dd>{note}</dd>",
            esc(&a.approver),
            esc(&clock(&a.approved_at, now_ms)),
            esc(&a.digest),
        ));
    }
    let digests: String = e
        .row_digests
        .iter()
        .map(|d| {
            let key = d.key.0.iter().map(|(k, v)| format!("{k} {v}")).collect::<Vec<_>>().join(", ");
            format!("<dt>{}</dt><dd><code class=\"digest\">{}</code></dd>", esc(&key), esc(&d.digest))
        })
        .collect();
    rows.push_str(&format!(
        "<dt>Row digests</dt><dd><details><summary class=\"disc\"><span class=\"dbox\" aria-hidden=\"true\"></span>{}, as read back</summary><div class=\"disc-body\"><dl class=\"lg\">{digests}</dl></div></details></dd>",
        plural(e.row_digests.len(), "row", "rows")
    ));
    format!("<section class=\"ssec receipt\" aria-labelledby=\"receipt-h\"><div class=\"sh\"><h2 id=\"receipt-h\">Receipt</h2></div><div class=\"sbody\"><dl class=\"lg\">{rows}</dl></div></section>")
}

fn technical(view: &ChangeView, now_ms: i64) -> String {
    let id = &view.database_identity;
    let mut more = String::new();
    // What Chopmark found when the change went stale, as it recorded it (design section
    // 24.13, M3).
    if view.status == Status::Stale
        && let Some(reason) = &view.status_reason
    {
        more.push_str(&format!("<dt>What changed</dt><dd>{}</dd>", prose_markup(reason)));
    }
    if let Some(e) = view.receipt.as_ref().and_then(|r| r.execution.as_ref()) {
        more.push_str(&format!("<dt>Committed, database clock (UTC)</dt><dd><code>{}</code></dd>", esc(&e.transaction_time)));
    }
    // Previewing an insert takes numbers from a sequence (design section 24.13, M7).
    if view.rows.iter().any(|r| r.changed.iter().any(|c| c.filled == Some("sequence"))) {
        let until = if view.status == Status::Pending { " Nothing is written to the table until you approve." } else { "" };
        more.push_str(&format!(
            "<dt>Sequence numbers</dt><dd data-sequence=\"true\">Previewing this insert took numbers from the table's own sequence, as any rolled-back insert in Postgres does. Postgres does not give them back.{until}</dd>"
        ));
    }
    format!(
        "<div class=\"tech\"><details><summary class=\"disc\"><span class=\"dbox\" aria-hidden=\"true\"></span>Technical details</summary><div class=\"disc-body\"><dl class=\"lg facts\"><dt>Change id</dt><dd><code>{change}</code></dd><dt>Digest</dt><dd><code class=\"digest\">{digest}</code></dd><dt>Database identity</dt><dd>system identifier <code>{system}</code>, database oid <code>{oid}</code>, Postgres {version}</dd><dt>Table</dt><dd>{table}</dd><dt>Rows</dt><dd>{rows}</dd><dt>Cells asked</dt><dd>{asked}</dd><dt>Stored differently than asked</dt><dd>{differs}</dd><dt>{by}</dt><dd>{by_database}</dd>{more}<dt>Timeline, Chopmark's clock</dt><dd><dl class=\"lg tl\">{timeline}</dl></dd></dl></div></details></div>",
        change = esc(&view.change_id),
        digest = esc(&view.digest),
        system = esc(id.system_identifier.as_deref().unwrap_or("not readable")),
        oid = esc(&id.database_oid),
        version = esc(&id.server_version),
        table = shown_markup(&view.table),
        rows = view.counts.rows,
        asked = view.counts.asked_cells,
        differs = view.counts.stored_differently,
        by = if view.action == Action::Insert { "Filled by the database with a value" } else { "Changed by the database" },
        by_database = view.counts.changed_by_database,
        timeline = timeline(view, now_ms),
    )
}

/// The words of one flag: where it is, and what it is.
fn flag_words(view: &ChangeView, flag: &Flag) -> (String, String) {
    let column = |i: usize| shown_markup(&crate::sql::shown_name(view.columns.get(i).map(|c| c.0.as_str()).unwrap_or("")));
    let row_key = |r: usize| view.rows.get(r).map(key_values).unwrap_or_default();
    let where_ = match &flag.place {
        Place::Undo => "This delete".to_string(),
        Place::Table => "The table's name".into(),
        Place::Reason => "The agent's reason".into(),
        Place::Column(i) => format!("Column {}", column(*i)),
        Place::Cell { row, col } => format!("row {} <span class=\"dot\" aria-hidden=\"true\">·</span> {}", row_key(*row), column(*col)),
    };
    // The texts a flag about a mixed word is about.
    let texts: Vec<&str> = match &flag.place {
        Place::Cell { row, col } => view.rows.get(*row).and_then(|r| r.changed.iter().find(|c| c.index == *col)).map(texts_of).unwrap_or_default(),
        Place::Reason => vec![view.reason.as_str()],
        Place::Table => vec![view.table_parts.0.as_str(), view.table_parts.1.as_str()],
        Place::Column(i) => view.columns.get(*i).map(|c| vec![c.0.as_str()]).unwrap_or_default(),
        Place::Undo => Vec::new(),
    };
    // The place is in the first column, so the words do not repeat it (design section
    // 24.13, M6).
    let what = match &flag.kind {
        Kind::Undo(why) => format!("<span data-undo=\"none\">{} {}.</span>", esc(crate::view::UNDO_NOTE), esc(why)),
        Kind::Unseen(chars, side) => unseen_words(chars, *side),
        Kind::Mixed(chars, side) => mixed_words(&texts, chars, *side),
        Kind::Asked { asked, stored } => format!(
            "The agent asked for {}. The database stores {}. Approving saves {}.",
            plain_value(asked, ""),
            plain_value(stored, ""),
            plain_value(stored, "")
        ),
        Kind::ByDatabase => "Not asked: the database changes it when the change is written.".into(),
        Kind::Becomes(what) => format!("Becomes {what}."),
        Kind::EdgeSpace(where_) => format!("Before and after differ only in white space {where_}."),
        Kind::Time => time_words(view.status).into(),
        Kind::Zone(zone) => zone_words(zone),
    };
    (where_, what)
}

pub fn change_page(view: &ChangeView, cx: &Context) -> String {
    let root = cx.shell.root;
    let pending = view.status == Status::Pending;
    let base = format!("{}changes/{}", esc(root), esc(&view.change_id));
    let here = Here { base: base.clone(), asked: &cx.asked };
    let all_flags = flags(view);
    let number = |n: u8| if pending { format!("<span class=\"sn\" aria-hidden=\"true\">{n}</span>") } else { String::new() };

    // The rows to show: a pattern's, or all; then one page of them.
    // The flags are computed once for the page, and looked up by cell (design section 24.12).
    let mut row_flags = vec![0usize; view.rows.len()];
    let mut kinds: HashMap<(usize, usize), Vec<Kind>> = HashMap::new();
    for f in &all_flags {
        if let Place::Cell { row, col } = f.place {
            row_flags[row] += 1;
            kinds.entry((row, col)).or_default().push(f.kind.clone());
        }
    }
    let flagged_cells: std::collections::HashSet<(usize, usize)> = kinds.keys().copied().collect();
    let (mut patterns, mut too_many) =
        if view.action == Action::Update && view.rows.len() > 3 { patterns(view, &row_flags, &|r, c| flagged_cells.contains(&(r, c))) } else { (Vec::new(), None) };
    // Patterns only when they summarise: fewer patterns than rows (design section 24.14,
    // D8). When every row is a pattern of its own the list would repeat the rows, so it is
    // not shown, and an address that names a pattern shows all rows. Every flag a pattern
    // would carry is still in Look at these first and in its row.
    if too_many.unwrap_or(patterns.len()) >= view.rows.len() {
        (patterns, too_many) = (Vec::new(), None);
    }
    let show_patterns = !patterns.is_empty();
    // A pattern that covers every row shows nothing more than all rows: it is not a filter
    // (design section 24.13, M9).
    let chosen = cx.asked.pattern.as_deref().and_then(|p| patterns.iter().find(|x| x.id == p)).filter(|p| p.rows.len() < view.rows.len());
    let filtered: Vec<usize> = match chosen {
        Some(p) => p.rows.clone(),
        None => (0..view.rows.len()).collect(),
    };
    let pages = filtered.len().div_ceil(ROWS_PAGE).max(1);
    let page = cx.asked.page.clamp(1, pages);
    let shown: Vec<usize> = filtered.iter().skip((page - 1) * ROWS_PAGE).take(ROWS_PAGE).copied().collect();
    // A view the address names wins over the rule (design section 24.14, D5).
    let default_view = default_view(view);
    let rows_view = cx.asked.view.unwrap_or(default_view);
    let pattern_param = chosen.map(|p| p.id.as_str());

    // Where something in a row is: on this page, or on another one.
    let shown_set: std::collections::HashSet<usize> = shown.iter().copied().collect();
    let at_row = |row: usize, fragment: String| {
        if shown_set.contains(&row) {
            fragment
        } else {
            let page_of = row / ROWS_PAGE + 1;
            here.href(cx.asked.mode, cx.asked.view, page_of, None, &fragment)
        }
    };
    let cell_href = |row: usize, col: usize| at_row(row, format!("#c-{row}-{col}"));

    let mut sheet = String::new();
    // The sheet opens with the sentence; at its right, the way to the decision (720 pixels
    // and wider; on a phone it ends the status line) or the stamp. The facts row is gone:
    // the database is in the bar, the Decide scope and the Receipt, the id in the crumb, the
    // title and Technical details (design section 24.14, D1).
    let top_right = match view.status {
        Status::Pending => "<a class=\"to\" href=\"#decide-h\">Go to the decision</a>".to_string(),
        Status::Applied => {
            // The time of the commit, as the receipt says it (design section 24.13, M5).
            let at = committed_ms(view).map(|ms| clock_ms(ms, cx.now_ms)).or_else(|| applied_at(view).map(|a| clock(a, cx.now_ms))).unwrap_or_default();
            let tx = view.receipt.as_ref().and_then(|r| r.execution.as_ref()).map(|e| format!(" · tx {}", e.transaction_id)).unwrap_or_default();
            format!(
                "<p class=\"stamp\" data-status=\"applied\"><span class=\"st1\"><span class=\"g\" aria-hidden=\"true\">\u{2713}</span> Applied</span><span class=\"st2\">{}</span></p>",
                esc(&format!("{at}{tx}"))
            )
        }
        _ => String::new(),
    };
    // The lines under the sentence sit in its column, so the stamp, taller than one line of
    // the sentence, stands beside them and never pushes them down or covers them.
    let mut lead = format!(
        "<h1 class=\"sentence action\" data-action=\"{}\" id=\"sentence\" tabindex=\"-1\">{}</h1>",
        view.action.as_str(),
        sentence(view)
    );
    let (schema, name) = &view.table_parts;
    let table_notes = format!("{}{}", name_notes(schema), name_notes(name));
    if !table_notes.is_empty() {
        lead.push_str(&format!("<p class=\"flagline\">{table_notes}</p>"));
    }
    lead.push_str(&undo_of(view, root));
    lead.push_str(&status_line(view, cx.now_ms));
    if let Some((e, crate::sheet::ErrorAt::Top)) = &cx.error {
        lead.push_str(&format!("<p class=\"err\" role=\"alert\">{}</p>", esc(e)));
    }
    sheet.push_str(&format!("<div class=\"s-top\"><div class=\"s-lead\">{lead}</div>{top_right}</div>"));
    // A changed row links to its first changed cell; a row that is gone, to the line that
    // says so (design section 24.15, M2).
    let stale_links: Vec<String> = view
        .stale
        .as_ref()
        .map(|s| s.rows.iter().map(|e| e.cells.first().map(|c| cell_href(e.row, c.index)).unwrap_or_else(|| at_row(e.row, format!("#gone-{}", e.row)))).collect())
        .unwrap_or_default();
    sheet.push_str(&band(view, cx, &stale_links));
    // The agent's reason, checked like a cell; a flag on it is shown once, under it.
    let reason_notes = value_notes(&view.reason);
    let flagline = if reason_notes.is_empty() { String::new() } else { format!("<span class=\"flagline\"><span class=\"fw\">Flagged</span>{reason_notes}</span>") };
    sheet.push_str(&format!(
        "<dl class=\"lg reason\" id=\"reason\" tabindex=\"-1\"><dt>The agent's reason</dt><dd>{}{flagline}</dd></dl>",
        prose_markup(&view.reason)
    ));
    if view.status == Status::Unknown {
        sheet.push_str(&format!(
            "<section class=\"ssec\" aria-labelledby=\"timeline-h\"><div class=\"sh\"><h2 id=\"timeline-h\">Timeline</h2></div><div class=\"sbody\"><dl class=\"lg tl\">{}</dl></div></section>",
            timeline(view, cx.now_ms)
        ));
    }
    sheet.push_str(&receipt(view, cx.now_ms));

    // 1 Look at these first.
    if pending {
        let n = all_flags.len();
        // With nothing flagged, the heading says what the section is: the checks (design
        // section 24.15, S3).
        let mut look = format!(
            "<section class=\"ssec\" id=\"look\" aria-labelledby=\"look-h\"><div class=\"sh\"><h2 id=\"look-h\" tabindex=\"-1\">{}{}</h2>",
            number(1),
            if n == 0 { "Checks" } else { "Look at these first" }
        );
        if n == 0 {
            let cells: usize = view.rows.iter().map(|r| r.changed.len()).sum();
            // Worded for the action: the cells it changes, the new cells, the cells it deletes.
            let (checked, what) = match view.action {
                Action::Update => (plural(cells, "changed cell", "changed cells"), "hidden characters, mixed alphabets and values stored differently than asked"),
                Action::Insert => (if cells == 1 { "the one new cell".to_string() } else { format!("the {cells} new cells") }, "hidden characters, mixed alphabets and values stored differently than asked"),
                Action::Delete => (if cells == 1 { "the one cell it deletes".to_string() } else { format!("the {cells} cells it deletes") }, "hidden characters and mixed alphabets"),
            };
            look.push_str(&format!(
                "</div><div class=\"sbody\"><p>Nothing flagged.</p><p class=\"help\">Checked the reason and {checked} for {what}.</p></div></section>"
            ));
        } else {
            look.push_str(&format!("<span class=\"meta\">{}</span></div><div class=\"sbody\"><ol class=\"look\">", plural(n, "thing to look at", "things to look at")));
            for f in &all_flags {
                let href = match &f.place {
                    Place::Undo => "#decide-h".to_string(),
                    Place::Table => "#sentence".into(),
                    Place::Reason => "#reason".into(),
                    Place::Column(_) => "#rows-h".into(),
                    Place::Cell { row, col } => cell_href(*row, *col),
                };
                let (where_, what) = flag_words(view, f);
                look.push_str(&format!(
                    "<li data-flag=\"{}\"><a href=\"{href}\"><span class=\"where\">{where_}</span><span class=\"what\">{what}</span><span class=\"go\" aria-hidden=\"true\">→</span></a></li>",
                    f.kind.code()
                ));
            }
            look.push_str("</ol></div></section>");
        }
        sheet.push_str(&look);
    }

    // 2 Rows.
    // In the tense of the status: a decided page is a record (design section 24.13, M8).
    let rows_title = match (view.status, view.action) {
        (Status::Unknown, _) => "What was to be written",
        (Status::Pending, Action::Insert) => "New rows",
        (Status::Pending, Action::Delete) => "Rows to delete",
        (Status::Applied, Action::Insert) => "Inserted rows",
        (Status::Applied, Action::Delete) => "Deleted rows",
        (Status::Rejected | Status::Stale | Status::NotApplied, _) => "Rows it would have changed",
        _ => "Rows",
    };
    let first = (page - 1) * ROWS_PAGE + 1;
    let last = first + shown.len() - usize::from(!shown.is_empty());
    let tab = |v: View, label: &str| {
        format!(
            "<a href=\"{}\"{}>{label}</a>",
            here.href(cx.asked.mode, Some(v), page, pattern_param, "#rows-h"),
            if rows_view == v { " aria-current=\"true\"" } else { "" }
        )
    };
    // An update's legend, once (design section 24.15, S6); inserts and deletes have none.
    let legend = if view.action == Action::Update { " <span class=\"dot\" aria-hidden=\"true\">·</span> before → after" } else { "" };
    let mut rows = format!(
        "<section class=\"ssec rows\" id=\"rows\" aria-labelledby=\"rows-h\"><div class=\"sh\"><h2 id=\"rows-h\" tabindex=\"-1\">{}{rows_title}</h2><span class=\"meta\">{}{legend}</span></div><div class=\"sbody\">",
        number(2),
        plural(view.rows.len(), "row", "rows")
    );
    if show_patterns {
        // One pattern of every row is not a link, so the page does not ask the person to open
        // it (design section 24.15, M4).
        let one = !patterns.iter().any(|p| p.rows.len() < view.rows.len());
        let (title, listed, help) = match too_many {
            _ if one => ("Pattern", format!("all {}", plural(view.rows.len(), "row", "rows")), "Every row makes this one change."),
            None => ("Patterns", format!("{}, {}", plural(patterns.len(), "pattern", "patterns"), plural(view.rows.len(), "row", "rows")), "Open a pattern to read its rows. The rows are what you approve."),
            Some(d) => ("Patterns", format!("{d} different patterns, too many to list. Grouped per column instead."), "Open a pattern to read its rows. The rows are what you approve."),
        };
        rows.push_str(&format!("<div class=\"patterns\"><h3 class=\"sub-h\">{title} <span class=\"meta\">{listed}</span></h3><p class=\"help\">{help}</p><ol class=\"pat\">"));
        let mut per_column: std::collections::HashMap<usize, usize> = std::collections::HashMap::new();
        let mut hidden_per_column: std::collections::HashMap<usize, usize> = std::collections::HashMap::new();
        for p in &patterns {
            if let Some(col) = p.column {
                let seen = per_column.entry(col).or_default();
                *seen += 1;
                if *seen > MAX_PATTERNS {
                    *hidden_per_column.entry(col).or_default() += 1;
                    continue;
                }
            }
            let current = chosen.is_some_and(|c| c.id == p.id);
            let count = format!("{}{}", plural(p.rows.len(), "row", "rows"), if current { " <span class=\"showing-word\">showing</span>" } else { "" });
            let flagged = p.flags > 0;
            let flag = if flagged { format!("<span class=\"pf\"><span class=\"fw\">Flagged</span>{}</span>", pattern_reasons(view, p, &kinds)) } else { String::new() };
            let tr = transition(view, &p.cells, p.column.is_some(), &flagged_columns(p, &kinds));
            let item = if p.rows.len() == view.rows.len() {
                // Every row: a link would show the same rows (design section 24.13, M9).
                format!("<div class=\"pr\"><span class=\"tr\">{tr}</span><span class=\"cnt\">{count}</span>{flag}</div>")
            } else {
                format!(
                    "<a href=\"{href}\"{cur}><span class=\"tr\">{tr}</span><span class=\"cnt\">{count}</span><span class=\"go\" aria-hidden=\"true\">→</span>{flag}</a>",
                    href = here.href(cx.asked.mode, cx.asked.view, 1, Some(&p.id), "#rows-h"),
                    cur = if current { " aria-current=\"true\"" } else { "" },
                )
            };
            rows.push_str(&format!(
                "<li data-pattern=\"{id}\" data-rows=\"{n}\"{flagged}>{item}</li>",
                id = p.id,
                n = p.rows.len(),
                flagged = if flagged { " data-flagged=\"true\"" } else { "" },
            ));
        }
        rows.push_str("</ol>");
        let mut hidden_per_column: Vec<(usize, usize)> = hidden_per_column.into_iter().collect();
        hidden_per_column.sort_unstable();
        for (col, hidden) in hidden_per_column {
            rows.push_str(&format!(
                "<p class=\"help\">{} has {} more. Read them in the rows.</p>",
                shown_markup(&crate::sql::shown_name(&view.columns[col].0)),
                plural(hidden, "pattern", "patterns")
            ));
        }
        rows.push_str("</div>");
    }
    if let Some(p) = chosen {
        rows.push_str(&format!(
            "<p class=\"showing\">Showing {} of {} rows: {} <span class=\"dot\" aria-hidden=\"true\">·</span> <a href=\"{}\">Show all {}</a></p>",
            p.rows.len(),
            view.rows.len(),
            transition(view, &p.cells, p.column.is_some(), &flagged_columns(p, &kinds)),
            here.href(cx.asked.mode, cx.asked.view, 1, None, "#rows-h"),
            view.rows.len()
        ));
    }
    let renderer = Rows {
        view,
        shown: shown.clone(),
        kinds: &kinds,
        column_index: view.columns.iter().enumerate().map(|(i, c)| (c.0.as_str(), i)).collect(),
        label: format!("Rows {first} to {last} of {}", filtered.len()),
    };
    // The table is the first view, Cards the second (design section 24.14, D5).
    rows.push_str(&format!(
        "<nav class=\"tabs\" aria-label=\"Show the rows as\">{}{}</nav>{}",
        tab(View::Table, "Table"),
        tab(View::Cards, "Cards"),
        if rows_view == View::Table { renderer.table() } else { renderer.cards() }
    ));
    // What each word in the cells means, once (design section 24.13, M7).
    if view.action == Action::Insert {
        rows.push_str(&provenance_lines(view));
    }
    if view.action == Action::Delete && pending {
        rows.push_str("<p class=\"help after-rows\">No other row points at these rows. The database checked when the agent proposed.</p>");
    }
    if pages > 1 {
        let prev = if page > 1 {
            format!("<a class=\"btn sm\" href=\"{}\">Previous</a>", here.href(cx.asked.mode, cx.asked.view, page - 1, pattern_param, "#rows-h"))
        } else {
            "<span class=\"btn sm\" aria-disabled=\"true\">Previous</span>".into()
        };
        let next = if page < pages {
            format!("<a class=\"btn sm\" href=\"{}\">Next</a>", here.href(cx.asked.mode, cx.asked.view, page + 1, pattern_param, "#rows-h"))
        } else {
            "<span class=\"btn sm\" aria-disabled=\"true\">Next</span>".into()
        };
        rows.push_str(&format!("<nav class=\"pager\" aria-label=\"Pages of rows\"><span class=\"pg-t\">Rows {first} to {last} of {}</span>{prev}{next}</nav>", filtered.len()));
    }
    // Under a table, each row's untouched cells only when there are few rows; the cards
    // view shows them in every card.
    if view.action == Action::Update && rows_view == View::Table && shown.len() <= 3 {
        for &r in &shown {
            rows.push_str(&renderer.untouched(r));
        }
    }
    rows.push_str("</div></section>");
    sheet.push_str(&rows);
    sheet.push_str(&technical(view, cx.now_ms));

    // 3 Decide.
    if pending {
        sheet.push_str(&decide(view, cx, &here, &number(3), all_flags.len(), view.rows.len() - shown.len()));
    }

    // The crumb: where this change is (the Inbox lists it while it waits or needs attention),
    // and the other changes waiting.
    let in_inbox = matches!(view.status, Status::Pending | Status::Approved | Status::Unknown);
    let mut crumb = format!(
        "<nav class=\"crumb\" aria-label=\"Where you are\"><span><a href=\"{root}{place}\">{place_name}</a> <span class=\"dot\" aria-hidden=\"true\">/</span> <code class=\"here\">{id}</code></span>",
        root = esc(root),
        place = if in_inbox { "" } else { "history" },
        place_name = if in_inbox { "Inbox" } else { "History" },
        id = esc(&short(&view.change_id)),
    );
    // The same words on every page (revision 2, R15): a way that is not there is plain text
    // (design section 24.13, S15). A decided page leads on to the newest waiting change
    // (S1).
    let link = |i: usize, label: &str| format!("<a href=\"{}changes/{}\">{label}</a>", esc(root), esc(&cx.waiting[i]));
    let off = |label: &str| format!("<span class=\"off\">{label}</span>");
    let dot = " <span class=\"dot\" aria-hidden=\"true\">·</span> ";
    if pending && let Some(at) = cx.waiting.iter().position(|w| w == &view.change_id) {
        let parts = [
            format!("Waiting {} of {}", at + 1, cx.waiting.len()),
            if at > 0 { link(at - 1, "Previous change") } else { off("Previous change") },
            if at + 1 < cx.waiting.len() { link(at + 1, "Next change") } else { off("Next change") },
        ];
        crumb.push_str(&format!("<span>{}</span>", parts.join(dot)));
    } else if !pending && !cx.waiting.is_empty() {
        crumb.push_str(&format!("<span>{} waiting{dot}{}</span>", cx.waiting.len(), link(0, "Next change")));
    }
    crumb.push_str("</nav>");
    let main = format!("<div class=\"page\">{crumb}<article class=\"sheet\">{sheet}</article></div>");
    // The title says the view and the rows too, so each page of a change has its own
    // (design section 24.13, BP). It names the view only when it is not this change's
    // default (design section 24.14, D5).
    let mut title = format!(
        "{} {} to {}, {}",
        if view.kind == "undo" { "Undo" } else { "Change" },
        short(&view.change_id),
        view.table,
        status_word(view.status)
    );
    if rows_view != default_view {
        title.push_str(if rows_view == View::Table { ", table view" } else { ", cards view" });
    }
    if let Some(p) = chosen {
        title.push_str(&format!(", {} of one pattern", plural(p.rows.len(), "row", "rows")));
    } else if cx.asked.pattern.as_deref().is_some_and(|asked| patterns.iter().any(|p| p.id == asked)) {
        // A pattern of every row is not a filter, but its address is a page of its own.
        title.push_str(&format!(", all {} of one pattern", plural(view.rows.len(), "row", "rows")));
    }
    if pages > 1 {
        title.push_str(&format!(", rows {first} to {last}"));
    }
    document(&title, Some(cx.shell), &main)
}

/// The columns of a pattern in which any of its rows has a flag: their values are never
/// cut (design section 24.13, rule 4).
fn flagged_columns(p: &Pattern, kinds: &HashMap<(usize, usize), Vec<Kind>>) -> std::collections::HashSet<usize> {
    p.cells.iter().map(|(c, _, _)| *c).filter(|c| p.rows.iter().any(|r| kinds.contains_key(&(*r, *c)))).collect()
}

/// The reasons of a pattern's flags, as the table's sub-rows say them: each flagged
/// column's name and its notes, each different one once. At most three; more are in the
/// rows (design section 24.13, M6).
fn pattern_reasons(view: &ChangeView, p: &Pattern, kinds: &HashMap<(usize, usize), Vec<Kind>>) -> String {
    const SHOWN: usize = 3;
    let mut lines: Vec<String> = Vec::new();
    let mut more = false;
    'rows: for &r in &p.rows {
        for cell in &view.rows[r].changed {
            if p.column.is_some_and(|c| c != cell.index) {
                continue;
            }
            let Some(k) = kinds.get(&(r, cell.index)) else { continue };
            let line = format!("{}{}", shown_markup(&crate::sql::shown_name(&cell.name)), cell_notes(view.status, cell, k));
            if lines.contains(&line) {
                continue;
            }
            if lines.len() == SHOWN {
                more = true;
                break 'rows;
            }
            lines.push(line);
        }
    }
    if more {
        lines.push("<span class=\"note\">More in its rows.</span>".into());
    }
    lines.join("")
}

/// The Decide block (design section 24.5): two tabs, Approve then Reject; one form at a
/// time; on a delete neither is chosen until the person picks one.
fn decide(view: &ChangeView, cx: &Context, here: &Here, number: &str, flag_count: usize, not_shown: usize) -> String {
    let n = view.counts.rows;
    let rows = plural(n, "row", "rows");
    let table = shown_markup(&view.table);
    let (scope, button, heading) = match view.action {
        Action::Update => (if n == 1 { "updates 1 row".to_string() } else { format!("updates all {rows}") }, format!("Approve: update {rows}"), "Decide".to_string()),
        Action::Insert => (format!("inserts {rows}"), format!("Approve: insert {rows}"), "Decide".to_string()),
        Action::Delete => (format!("deletes {rows}"), format!("Approve: delete {rows} from {table}"), format!("Decide: this deletes {rows}")),
    };
    let mut out = format!(
        "<section class=\"decide\" id=\"decide\" aria-labelledby=\"decide-h\"><div class=\"sh\"><h2 id=\"decide-h\" tabindex=\"-1\">{number}{heading}</h2></div><p class=\"scope\">Applies to {} <span class=\"dot\" aria-hidden=\"true\">·</span> {table} <span class=\"dot\" aria-hidden=\"true\">·</span> {scope}</p>",
        database_words(&view.database_identity.database, &view.database_host, &view.database_port)
    );
    if view.action == Action::Delete {
        let gone = if n == 1 { "This row will be gone." } else { "" };
        let gone = if gone.is_empty() { format!("These {n} rows will be gone.") } else { gone.to_string() };
        let back = if view.undo_summary.is_some() || view.undo_note.is_some() {
            if n == 1 { "Chopmark cannot put it back." } else { "Chopmark cannot put them back." }
        } else {
            // Until the person's own undo exists (design section 24.12).
            "The agent can propose an undo afterwards."
        };
        out.push_str(&format!(
            "<div class=\"dband\"><p>{gone} {back}</p><p>{} values stay in Chopmark's History for {}.</p></div>",
            if n == 1 { "Its" } else { "Their" },
            plural(cx.retention_days as usize, "day", "days")
        ));
    }
    // What the person has not seen, as a plain line (design section 24.5, revision 2, R2).
    let mut unseen = Vec::new();
    if flag_count > 0 {
        unseen.push(format!("<a href=\"#look-h\">{}</a>.", plural(flag_count, "thing to look at", "things to look at")));
    }
    if not_shown > 0 {
        unseen.push(format!("{not_shown} of the {n} rows are not on this page."));
    }
    if !unseen.is_empty() {
        out.push_str(&format!("<p class=\"unseen\">{}</p>", unseen.join(" ")));
    }
    let mode = cx.asked.mode.or(if view.action == Action::Delete { None } else { Some(Mode::Approve) });
    let current = |m: Mode| if mode == Some(m) { " aria-current=\"true\"" } else { "" };
    // With no tab chosen, both are drawn as choices, not as unselected tabs (design
    // section 24.13, S6).
    out.push_str(&format!(
        "<nav class=\"tabs{}\" aria-label=\"Approve or reject\"><a href=\"{}\"{}>Approve</a><a href=\"{}\"{}>Reject</a></nav>",
        if mode.is_none() { " choose" } else { "" },
        here.mode(Mode::Approve),
        current(Mode::Approve),
        here.mode(Mode::Reject),
        current(Mode::Reject)
    ));
    let Some(mode) = mode else {
        // A delete with neither tab chosen says what the tabs are for (design section 24.15, D3).
        out.push_str("<p class=\"d-sent\">Choose one to see its form.</p></section>");
        return out;
    };
    let error = match &cx.error {
        Some((e, ErrorAt::Form)) => Some(e.as_str()),
        _ => None,
    };
    let hidden = format!(
        "<input type=\"hidden\" name=\"csrf\" value=\"{}\"><input type=\"hidden\" name=\"digest\" value=\"{}\">",
        esc(cx.shell.csrf),
        esc(&view.digest)
    );
    let field_extra = if error.is_some() { " aria-invalid=\"true\" aria-describedby=\"decide-err\" autofocus" } else { "" };
    let passphrase = format!(
        "<div class=\"pp{}\"><label for=\"passphrase\">Passphrase</label><input type=\"password\" id=\"passphrase\" name=\"passphrase\" autocomplete=\"current-password\" required{field_extra}></div>",
        if error.is_some() { " bad" } else { "" }
    );
    let word = if mode == Mode::Approve { "Not approved" } else { "Not rejected" };
    let err = error.map(|e| format!("<p class=\"pp-err\" id=\"decide-err\" role=\"alert\"><span class=\"fw\">{word}</span>{}</p>", esc(e))).unwrap_or_default();
    let action = format!("{}changes/{}/{}", esc(cx.shell.root), esc(&view.change_id), mode.as_str());
    match mode {
        Mode::Approve => {
            let sentence = match view.action {
                Action::Insert => "Approving writes these rows to the database now, in one transaction, exactly as shown.",
                Action::Delete => "Approving deletes these rows now, in one transaction, and only if every row still holds the values shown.",
                Action::Update => "Approving writes this to the database now, in one transaction, and only if every row still holds the values shown.",
            };
            out.push_str(&format!(
                "<p class=\"d-sent\">{sentence}</p><form class=\"dform\" method=\"post\" action=\"{action}\" role=\"group\" aria-labelledby=\"decide-h\">{hidden}{passphrase}{err}<button class=\"btn primary approve\" type=\"submit\"><span>{button}</span></button></form><details class=\"how\"><summary class=\"disc\"><span class=\"dbox\" aria-hidden=\"true\"></span>Who can approve</summary><div class=\"disc-body\"><p>Anyone who has the passphrase can approve a change, a script included. Keep it from the agent.</p></div></details>"
            ));
        }
        Mode::Reject => {
            // A field the person can reread whole before signing it with the passphrase
            // (design section 24.13, M4 and F1). The server makes each run of line breaks
            // one space before it counts the characters. The line feed after the opening
            // tag keeps a message that starts with one: the parser drops only that first.
            out.push_str(&format!(
                "<p class=\"d-sent\">Rejecting writes nothing to the database. The agent sees that you rejected it, and your message.</p><form class=\"dform\" method=\"post\" action=\"{action}\" role=\"group\" aria-labelledby=\"decide-h\">{hidden}<label class=\"lab\" for=\"message\">Message to the agent <span class=\"opt\">(optional, up to {max} characters)</span></label><textarea class=\"field msg\" id=\"message\" name=\"message\" rows=\"3\" maxlength=\"{max}\" autocomplete=\"off\">\n{}</textarea>{passphrase}{err}<button class=\"btn primary\" type=\"submit\"><span>Reject</span></button></form>",
                esc(&cx.message),
                max = crate::service::MESSAGE_MAX_CHARS,
            ));
        }
    }
    out.push_str("</section>");
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Action, ChangeColumn, HistoryEntry, OrderedMap, RowImages, Status};

    fn shell_parts() -> crate::catalog::DatabaseIdentity {
        crate::store::tests::sample("00000000-0000-4000-8000-000000000001", Status::Pending, "2026-12-12T00:00:00.000Z").database
    }

    fn render(change: &crate::model::Change, asked: Asked, error: Option<(String, ErrorAt)>) -> String {
        let db = shell_parts();
        let shell = Shell { root: "../", csrf: "token", database: &db, waiting: 1, place: crate::page::Place::None };
        let cx = Context {
            shell: &shell,
            asked,
            error,
            message: "kept".into(),
            now_ms: crate::util::now_ms(),
            recovery_interval_ms: 2000,
            retention_days: 30,
            waiting: vec![change.id.clone()],
        };
        change_page(&crate::view::change_view(change, "u".into()), &cx)
    }

    fn update_change(rows: usize) -> crate::model::Change {
        let mut change = crate::store::tests::sample("00000000-0000-4000-8000-000000000012", Status::Pending, "2026-12-12T00:00:00.000Z");
        change.columns = ["id", "v", "v_length"].iter().map(|n| ChangeColumn { name: n.to_string(), type_name: "text".into() }).collect();
        change.primary_key = vec!["id".into()];
        let s = |v: &str| Some(v.to_string());
        change.rows = (0..rows)
            .map(|i| RowImages {
                key: OrderedMap(vec![("id".into(), i.to_string())]),
                after_key: OrderedMap(vec![("id".into(), i.to_string())]),
                asked: OrderedMap(vec![("v".into(), s("yy"))]),
                before: vec![s(&i.to_string()), s("x"), s("1")],
                after: vec![s(&i.to_string()), s("yy"), s("2")],
                filled: OrderedMap::default(),
            })
            .collect();
        change
    }

    /// The structural rules every page keeps (design section 24.8), as far as markup shows them.
    fn assert_structure(html: &str, what: &str) {
        assert_eq!(html.matches("<h1").count(), 1, "{what}: one h1");
        assert_eq!(html.matches("<main").count(), 1, "{what}: one main");
        assert!(html.matches("type=\"password\"").count() <= 1, "{what}: at most one passphrase field");
        assert!(!html.to_ascii_lowercase().contains("<script"), "{what}: no script");
        assert!(!html.contains("formaction"), "{what}: no second action in a form");
        for form in html.split("<form").skip(1) {
            let form = &form[..form.find("</form>").expect("closed form")];
            assert!(form.matches("<button").count() <= 1, "{what}: one button in a form");
        }
        for table in html.split("<table").skip(1) {
            let open = &table[..table.find('>').unwrap()];
            assert!(open.contains("aria-labelledby=") || open.contains("aria-label="), "{what}: a table without a name: {open}");
            let table = &table[..table.find("</table>").unwrap()];
            for th in table.split("<th").skip(1).filter(|th| th.starts_with(' ') || th.starts_with('>')) {
                assert!(th.starts_with(" scope="), "{what}: a header without scope: <th{}", &th[..th.len().min(60)]);
                let inner = &th[th.find('>').unwrap() + 1..th.find("</th>").unwrap()];
                assert!(!inner.trim().is_empty(), "{what}: an empty header");
            }
        }
    }

    #[test]
    fn a_cell_the_database_changed_is_shown_and_no_notice_of_a_removed_option_remains() {
        // Design section 21: a generated column is what the database can still change in a
        // supported table. There are no acknowledged triggers, automatic columns or unseen
        // effects to announce.
        let change = update_change(1);
        let view = crate::view::change_view(&change, "http://localhost:7420/changes/x".into());
        assert_eq!((view.counts.asked_cells, view.counts.changed_by_database), (1, 1));
        // In the table, the default view (design section 24.14, D5), and in the cards.
        let table = render(&change, Asked::default(), None);
        assert!(table.contains("<td class=\"cell flag\" data-col=\"v_length\" data-kind=\"database\" id=\"c-0-2\""), "{table}");
        let html = render(&change, Asked { view: Some(View::Cards), ..Asked::default() }, None);
        assert!(html.contains("<tr data-col=\"v_length\" data-kind=\"database\" role=\"row\">"), "{html}");
        for html in [&table, &html] {
            assert!(html.contains("Not asked: changed by the database."));
            assert!(html.contains("<li data-flag=\"database\">"));
            for gone in ["Accept unseen effects", "acknowledged", "data-covers", "data-unlogged", "automatic", "data-written", "write time", "Stored as asked", "Approve and apply"] {
                assert!(!html.contains(gone), "{gone}");
            }
        }
        let json = serde_json::to_string(&view).unwrap();
        for gone in ["accept_unseen_effects", "unseen_code", "unlogged", "automatic_columns", "acknowledged_triggers", "set_at_write_time", "written"] {
            assert!(!json.contains(gone), "{gone} in {json}");
        }
    }

    #[test]
    fn a_new_row_and_a_row_to_delete_are_shown_with_the_action_first() {
        // Design section 23, D8 and A9, on the sheet of section 24.
        let mut change = crate::store::tests::sample("00000000-0000-4000-8000-000000000013", Status::Pending, "2026-12-12T00:00:00.000Z");
        change.columns = ["id", "v", "made"].iter().map(|n| ChangeColumn { name: n.to_string(), type_name: "text".into() }).collect();
        change.primary_key = vec!["id".into()];
        change.action = Some(Action::Insert);
        let s = |v: &str| Some(v.to_string());
        let key = OrderedMap(vec![("id".into(), "7".into())]);
        change.rows = vec![RowImages {
            key: key.clone(),
            after_key: key.clone(),
            asked: OrderedMap(vec![("v".into(), s("<b>"))]),
            before: vec![],
            after: vec![s("7"), s("<b>"), s("2026-12-15 10:00:00+00")],
            filled: OrderedMap(vec![("id".into(), "sequence".into()), ("made".into(), "time".into())]),
        }];
        let html = render(&change, Asked { view: Some(View::Cards), ..Asked::default() }, None);
        assert!(html.contains("<h1 class=\"sentence action\" data-action=\"insert\" id=\"sentence\" tabindex=\"-1\">This change inserts 1 row into <span class=\"name\">public.t</span>.</h1>"), "{html}");
        assert!(html.contains("<h3 class=\"card-h\" id=\"row-0-h\">New row: <span class=\"name\">id</span> = <code data-text=\"\">7</code></h3>"));
        assert!(html.contains("<code data-text=\"\">&lt;b&gt;</code></td>"), "no note under a value stored as asked");
        assert!(html.contains("data-filled=\"time\">Not asked: the database set it when the change was proposed. Approving stores this same text, not the time of approval.</span>"));
        assert!(html.contains("<dd data-sequence=\"true\">Previewing this insert took numbers"), "in Technical details (design section 24.13, M7)");
        // How the database filled a cell is a word in the cell, said once under the rows.
        assert!(html.contains("<code data-text=\"\">7</code> <span class=\"type pv\">sequence</span></td>"), "{html}");
        assert_eq!(html.matches("data-filled=\"sequence\"").count(), 1);
        assert!(html.contains("<p class=\"help after-rows\" data-filled=\"sequence\"><span class=\"type\">sequence</span> means Chopmark took the next number of the column's sequence when the agent proposed. Approving stores the same number.</p>"));
        assert!(html.contains("><span>Approve: insert 1 row</span></button>"));
        assert!(!html.contains("class=\"before\""));
        let table = render(&change, Asked::default(), None);
        assert!(table.contains("<table class=\"dt ins\" aria-label=\"Rows 1 to 1 of 1\" role=\"table\">"), "an insert of up to 12 columns is a table");
        assert!(table.contains("<th scope=\"row\" class=\"k\" role=\"rowheader\"><span class=\"pm\" aria-hidden=\"true\">+</span><span class=\"vh\">New row: </span><span id=\"c-0-0\" tabindex=\"-1\"><code>7</code></span> <span class=\"type pv\">sequence</span></th>"), "{table}");
        assert!(!table.contains("noterow"), "no note rows (design section 24.13, M7)");
        // Applied: the record speaks in the past (M8).
        change.status = Status::Applied;
        let applied = render(&change, Asked::default(), None);
        assert!(applied.contains(">Inserted rows</h2>") && applied.contains("<span class=\"vh\">Inserted row: </span>"));
        assert!(applied.contains("and stored that number.</p>"));
        assert!(applied.contains("Chopmark stored this same text, not the time of approval."));
        change.status = Status::Pending;
        change.action = Some(Action::Delete);
        change.rows[0].before = change.rows[0].after.clone();
        change.rows[0].after = vec![];
        change.rows[0].asked = OrderedMap::default();
        change.rows[0].filled = OrderedMap::default();
        change.rows.push(change.rows[0].clone());
        let html = render(&change, Asked { mode: Some(Mode::Approve), ..Asked::default() }, None);
        assert!(html.contains("This change deletes 2 rows from <span class=\"name\">public.t</span>."));
        assert!(html.contains("<td class=\"before\" data-col=\"v\" data-kind=\"deleted\" data-label=\"Before\""));
        assert!(html.contains("><span>Approve: delete 2 rows from <span class=\"name\">public.t</span></span></button>"));
        assert!(html.contains("These 2 rows will be gone. The agent can propose an undo afterwards."));
        assert!(!html.contains("class=\"after"));
        for (status, heading, row) in [(Status::Applied, "Deleted rows", "Deleted row"), (Status::Rejected, "Rows it would have changed", "Row it would have deleted")] {
            change.status = status;
            let decided = render(&change, Asked::default(), None);
            assert!(decided.contains(&format!(">{heading}</h2>")) && decided.contains(&format!("<span class=\"vh\">{row}: </span>")), "{status:?}");
            assert!(!decided.contains("to delete") && !decided.contains("will be"), "{status:?}");
        }
        let json = serde_json::to_value(crate::view::change_view(&change, "u".into())).unwrap();
        assert_eq!(json["action"], "delete");
        assert!(json["rows"][0]["changed"][0].get("after").is_none() && json["rows"][0]["changed"][0]["before"] == "7");
    }

    #[test]
    fn every_status_renders_one_h1_one_main_one_form_at_a_time_and_its_word() {
        // Design section 24.8: the structural rules, over every status and every mode.
        let mut titles = std::collections::HashSet::new();
        for status in [Status::Pending, Status::Approved, Status::Applied, Status::Rejected, Status::Stale, Status::NotApplied, Status::Unknown] {
            let mut change = update_change(5);
            change.status = status;
            change.status_reason = Some("The database said no.".into());
            change.history = vec![HistoryEntry { at: change.created_at.clone(), status: Status::Pending, note: Some("proposed".into()) }];
            if status != Status::Pending {
                change.history.push(HistoryEntry { at: change.created_at.clone(), status, note: None });
            }
            if status == Status::Rejected {
                change.reject_message = Some("Not like this.".into());
            }
            for asked in [Asked::default(), Asked { mode: Some(Mode::Reject), ..Asked::default() }, Asked { view: Some(View::Cards), ..Asked::default() }] {
                let html = render(&change, asked.clone(), None);
                let what = format!("{status:?} {asked:?}");
                assert_structure(&html, &what);
                let word = crate::page::status_word(status);
                let marker = format!("data-status=\"{}\"", status.as_str());
                let at = html.find(&marker).unwrap_or_else(|| panic!("{what}: no data-status"));
                let rest = &html[at..];
                let end = rest.find("</p>").or_else(|| rest.find("</div>")).unwrap();
                assert!(rest[..end].contains(&format!("{word}</span>")), "{what}: the status holds its word: {}", &rest[..end]);
                let title = html[html.find("<title>").unwrap() + 7..html.find("</title>").unwrap()].to_string();
                if asked.mode.is_none() && asked.view.is_none() {
                    assert!(titles.insert(title.clone()), "{what}: the title {title} is not unique");
                }
                // A decision form only while pending; the approve and reject tabs in that order.
                assert_eq!(html.contains("name=\"digest\""), status == Status::Pending, "{what}");
                if status == Status::Pending {
                    let approve = html.find(">Approve</a>").unwrap();
                    let reject = html.find(">Reject</a>").unwrap();
                    assert!(approve < reject, "{what}: Approve before Reject");
                    assert_eq!(html.contains("name=\"message\""), asked.mode == Some(Mode::Reject), "{what}");
                    assert!(html.contains("<span class=\"sn\" aria-hidden=\"true\">3</span>Decide"), "{what}: numbered");
                } else {
                    assert!(!html.contains("class=\"sn\""), "{what}: a decided change has no numbers");
                }
            }
        }
    }

    #[test]
    fn a_delete_chooses_nothing_until_a_tab_is_picked_and_an_error_sits_under_the_field() {
        let mut change = update_change(1);
        change.action = Some(Action::Delete);
        change.rows[0].after = vec![];
        change.rows[0].asked = OrderedMap::default();
        let html = render(&change, Asked::default(), None);
        assert!(!html.contains("type=\"password\""));
        assert!(!html.contains("aria-current=\"true\">Approve") && !html.contains("aria-current=\"true\">Reject"));
        let change = update_change(1);
        let html = render(&change, Asked { mode: Some(Mode::Reject), ..Asked::default() }, Some(("That passphrase is not right. The change was not rejected.".into(), ErrorAt::Form)));
        let field = html.find("type=\"password\"").unwrap();
        let err = html.find("<p class=\"pp-err\" id=\"decide-err\" role=\"alert\"><span class=\"fw\">Not rejected</span>").unwrap();
        assert!(field < err, "the error is under the field");
        assert!(html.contains("autocomplete=\"off\">\nkept</textarea>"), "the message is kept");
        // The hint is in the label (design section 24.15, S4).
        assert!(html.contains("<label class=\"lab\" for=\"message\">Message to the agent <span class=\"opt\">(optional, up to 500 characters)</span></label><textarea"), "{html}");
        assert!(!html.contains("message-hint"));
    }

    /// The words the page itself writes: the markup without its head, its values (code,
    /// `.v`, `.name`), the database's own message (`pre`) and the delete's undo sentence.
    fn own_words(html: &str) -> String {
        let mut text = html[html.find("<body>").unwrap()..].to_string();
        for (open, tag) in [("<code", "code"), ("<span class=\"v\"", "span"), ("<span class=\"name\"", "span"), ("<pre", "pre"), ("<span data-undo", "span"), ("<textarea", "textarea")] {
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
        let mut out = String::new();
        let mut in_tag = false;
        for c in text.chars() {
            match c {
                '<' => in_tag = true,
                '>' => in_tag = false,
                c if !in_tag => out.push(c),
                _ => {}
            }
        }
        out
    }

    #[test]
    fn page_sentences_have_no_semicolon_and_a_decided_page_speaks_of_what_happened() {
        // Design section 24.13, M6 and M8, over every status, mode and view, for an update, an
        // insert and a delete.
        for action in [Action::Update, Action::Insert, Action::Delete] {
            for status in [Status::Pending, Status::Approved, Status::Applied, Status::Rejected, Status::Stale, Status::NotApplied, Status::Unknown] {
                let mut change = update_change(5);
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
                change.status = status;
                change.status_reason = Some("The row with primary key [\"1\"] changed since the review: column \"v\" was \"x\"; now \"y\".".into());
                change.history = vec![HistoryEntry { at: change.created_at.clone(), status: Status::Pending, note: Some("proposed".into()) }];
                if status != Status::Pending {
                    change.history.push(HistoryEntry { at: change.created_at.clone(), status, note: Some("Approved; applying now.".into()) });
                }
                if status == Status::Rejected {
                    change.reject_message = Some("Not like this; later.".into());
                }
                for asked in [Asked::default(), Asked { mode: Some(Mode::Reject), ..Asked::default() }, Asked { view: Some(View::Cards), ..Asked::default() }] {
                    let what = format!("{action:?} {status:?} {asked:?}");
                    let words = own_words(&render(&change, asked, None));
                    assert!(!words.contains(';'), "{what}: a semicolon in: {}", &words[words.find(';').unwrap().saturating_sub(120)..]);
                    if status != Status::Pending {
                        for pending in ["Approving", "to delete", "will be"] {
                            assert!(!words.contains(pending), "{what}: {pending}");
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn titles_say_the_view_the_pattern_and_the_rows() {
        // Design section 24.13, BP.
        let mut change = update_change(60);
        change.rows[0].after[1] = Some("zz".into());
        change.rows[0].asked = OrderedMap(vec![("v".into(), Some("zz".into()))]);
        let title = |asked: Asked| {
            let html = render(&change, asked, None);
            html[html.find("<title>").unwrap() + 7..html.find("</title>").unwrap()].to_string()
        };
        let titles = [
            title(Asked::default()),
            title(Asked { view: Some(View::Cards), ..Asked::default() }),
            title(Asked { page: 2, ..Asked::default() }),
            title(Asked { pattern: Some("r0".into()), ..Asked::default() }),
        ];
        assert_eq!(titles[0], "Change 00000000 to public.t, Pending, rows 1 to 50 · Chopmark");
        assert_eq!(titles[1], "Change 00000000 to public.t, Pending, cards view, rows 1 to 50 · Chopmark");
        assert_eq!(titles[2], "Change 00000000 to public.t, Pending, rows 51 to 60 · Chopmark");
        assert_eq!(titles[3], "Change 00000000 to public.t, Pending, 1 row of one pattern · Chopmark");
        assert_eq!(title(Asked { view: Some(View::Table), ..Asked::default() }), titles[0], "the default view asked for is the same page");
    }

    #[test]
    fn a_long_value_folds_in_the_rows_and_is_cut_in_the_patterns_but_a_flagged_one_never() {
        // Design section 24.13, M2 and rule 4.
        let mut change = update_change(5);
        let long = "L".repeat(3000);
        change.rows[0].after[1] = Some(long.clone());
        change.rows[0].asked = OrderedMap(vec![("v".into(), Some(long.clone()))]);
        // Row 1: as long, with a character that does not show past the cut: flagged, whole.
        let marked = format!("{}\u{200b}", "M".repeat(2000));
        change.rows[1].after[1] = Some(marked.clone());
        change.rows[1].asked = OrderedMap(vec![("v".into(), Some(marked.clone()))]);
        let html = render(&change, Asked::default(), None);
        assert!(html.contains("<span class=\"o\">Show all 3,000 characters</span><span class=\"c\">Show less</span></summary>"), "folded in the table, and says Show less when open (design section 24.15, M3)");
        assert!(html.contains(&format!("<code data-text=\"\" class=\"a\">{long}</code>")), "the whole value, in the fold");
        assert!(html.contains(&format!("<code class=\"a\">{}<span class=\"ell\" aria-hidden=\"true\">…</span></code><span class=\"len\">3,000 characters</span>", "L".repeat(120))), "cut in the pattern");
        assert!(!html.contains("Show all 2,001 characters"), "a flagged value is never folded");
        assert!(html.contains(&format!("{}<span class=\"tok\" data-u=\"U+200B\"", "M".repeat(2000))), "shown whole, in the rows and the pattern");
        assert_eq!(html.matches(&"L".repeat(3000)).count(), 1, "the long value is printed once, in its fold");
        let cards = render(&change, Asked { view: Some(View::Cards), ..Asked::default() }, None);
        assert!(cards.contains("Show all 3,000 characters</span><span class=\"c\">Show less</span></summary>"), "folded in the cards");
        // Two long values that differ only past the cut are two patterns.
        let other = format!("{}X", "L".repeat(2999));
        change.rows[2].after[1] = Some(other.clone());
        change.rows[2].asked = OrderedMap(vec![("v".into(), Some(other))]);
        let html = render(&change, Asked::default(), None);
        assert_eq!(html.matches("<span class=\"len\">3,000 characters</span>").count(), 2, "two patterns, cut the same");
    }

    #[test]
    fn a_pattern_that_covers_every_row_is_not_a_link_and_shows_no_showing_line() {
        // Design section 24.13, M9.
        let change = update_change(5);
        let html = render(&change, Asked::default(), None);
        assert!(html.contains("<li data-pattern=\"r0\" data-rows=\"5\" data-flagged=\"true\"><div class=\"pr\"><span class=\"tr\">"), "{html}");
        assert!(!html.contains("?pattern=r0"), "no link to it");
        let all = render(&change, Asked { pattern: Some("r0".into()), ..Asked::default() }, None);
        assert!(!all.contains("class=\"showing\""), "no Showing 5 of 5");
        assert!(!all.contains("<span class=\"showing-word\">"));
    }

    #[test]
    fn a_flag_in_a_pattern_says_its_reason_and_a_row_with_two_flags_keeps_its_sub_rows_together() {
        // Design section 24.13, M6 and M7.
        let mut change = update_change(5);
        for row in change.rows.iter_mut() {
            row.after[1] = Some(String::new());
            row.asked = OrderedMap(vec![("v".into(), Some(String::new()))]);
        }
        let html = render(&change, Asked::default(), None);
        assert!(html.contains("<span class=\"pf\"><span class=\"fw\">Flagged</span><span class=\"name\">v</span><span class=\"note flag\" data-becomes=\"empty\">Becomes empty text.</span>"), "{html}");
        // Look at these first: the place in the first column, the words without it.
        assert!(html.contains("<span class=\"where\">row <code>0</code> <span class=\"dot\" aria-hidden=\"true\">·</span> <span class=\"name\">v</span></span><span class=\"what\">Becomes empty text.</span>"));
        // Two flags in row 0 (v becomes empty, v_length changed by the database): the first
        // sub-row keeps its rule hidden.
        assert!(html.contains("<tr class=\"flagrow has-sub\" role=\"row\"><th scope=\"row\" class=\"k\" role=\"rowheader\"><span class=\"vh\">Row 0, flag</span>"));
        assert_eq!(html.matches("<tr class=\"flagrow\" role=\"row\">").count(), 5, "the last sub-row of each row draws the rule");
    }

    #[test]
    fn the_receipt_shows_the_commit_in_local_time_and_the_database_clock_in_technical_details() {
        // Design section 24.13, M5 and M6.
        let mut change = update_change(1);
        change.status = Status::Applied;
        change.authorisation = Some(crate::model::Authorisation {
            change_id: change.id.clone(),
            digest: change.digest.clone(),
            database: "app".into(),
            approver: "ada".into(),
            method: "passphrase".into(),
            approved_at: "2026-12-17T05:58:04.100Z".into(),
            note: crate::service::PASSPHRASE_NOTE.into(),
        });
        change.execution = Some(crate::model::Execution {
            outcome: "applied".into(),
            transaction_id: "791".into(),
            transaction_time: "2026-12-17 05:58:05.910032+00".into(),
            row_digests: vec![],
            learned_from: "commit reply".into(),
        });
        let html = render(&change, Asked::default(), None);
        let ms = crate::util::ms_from_iso("2026-12-17T05:58:05.910Z").unwrap();
        assert!(html.contains(&format!("<dt>Committed</dt><dd><code>{}</code></dd>", crate::util::local_full(ms))), "{html}");
        assert!(html.contains("<dt>Committed, database clock (UTC)</dt><dd><code>2026-12-17 05:58:05.910032+00</code></dd>"));
        assert!(html.contains(&format!("<span class=\"st2\">{} · tx 791</span>", crate::page::clock_ms(ms, crate::util::now_ms()))), "the stamp shows the commit");
        assert!(html.contains("<dd>Applied. The database confirmed the commit.</dd>"));
        assert!(html.contains("<dd>Approved with the passphrase, not a key. This shows that someone who knew the passphrase approved this digest. It does not show who.</dd>"));
        assert!(!html.contains("Unsigned."), "the record's note stays for the agent");
        assert!(html.contains("<dt>Timeline, Chopmark's clock</dt>"));
    }

    #[test]
    fn the_crumb_says_the_same_words_on_every_page_and_a_decided_page_leads_on() {
        // Design section 24.13, S1 and S15 (revision 2, R15).
        let change = update_change(1);
        let html = render(&change, Asked::default(), None);
        assert!(html.contains("Waiting 1 of 1 <span class=\"dot\" aria-hidden=\"true\">·</span> <span class=\"off\">Previous change</span> <span class=\"dot\" aria-hidden=\"true\">·</span> <span class=\"off\">Next change</span>"), "{html}");
        let mut decided = update_change(1);
        decided.status = Status::Rejected;
        let html = render(&decided, Asked::default(), None);
        assert!(html.contains("<span>1 waiting <span class=\"dot\" aria-hidden=\"true\">·</span> <a href=\"../changes/00000000-0000-4000-8000-000000000012\">Next change</a></span>"), "{html}");
        // On a phone, the way to the decision ends the status line (S12); Pending has no sentence (M6).
        let html = render(&change, Asked::default(), None);
        assert!(html.contains("<span class=\"badge badge-pending\">Pending</span><span class=\"meta\">Proposed"), "{html}");
        assert!(html.contains("<a class=\"to-m\" href=\"#decide-h\">Go to the decision</a></p>"));
        // With no tab chosen, both tabs read as choices (S6).
        let mut del = update_change(1);
        del.action = Some(Action::Delete);
        del.rows[0].after = vec![];
        del.rows[0].asked = OrderedMap::default();
        assert!(render(&del, Asked::default(), None).contains("<nav class=\"tabs choose\" aria-label=\"Approve or reject\">"));
        assert!(render(&del, Asked { mode: Some(Mode::Approve), ..Asked::default() }, None).contains("<nav class=\"tabs\" aria-label=\"Approve or reject\">"));
    }

    #[test]
    fn the_stale_band_says_it_once_and_gives_the_sentence_in_a_field_that_wraps() {
        // Design section 24.13, M3, M4 and F1.
        let mut change = update_change(1);
        change.status = Status::Stale;
        change.status_reason = Some("The row with primary key [\"0\"] changed since the review: column \"v\" was \"x\" and is now \"y\u{200b}\". Nothing was written.".into());
        let html = render(&change, Asked::default(), None);
        let band = &html[html.find("<div class=\"band\">").unwrap()..];
        let band = &band[..band.find("</div><dl").unwrap()];
        // The badge says Stale; the lead says what that did (design section 24.15, S5).
        assert!(band.contains("<p class=\"lead\">Not applied.</p><p>But a row or the table had changed since the agent proposed it, so nothing was written.</p>"), "{band}");
        assert!(!band.contains("primary key"), "Chopmark's own message is in Technical details");
        // As tall as its text, two rows where that cannot be measured (design section 24.15, S4).
        assert!(band.contains("<textarea class=\"field copy\" id=\"tell\" readonly rows=\"2\">\nChange 00000000 went stale. Propose it again from the current data.</textarea>"));
        assert!(html.contains("<dt>What changed</dt><dd><span class=\"v\">The row with primary key"), "{html}");
        assert!(html.contains("<span class=\"tok\" data-u=\"U+200B\""), "a value in it is drawn like any other");
        assert_eq!(band.matches("othing was written").count(), 1, "said once in the band");
    }

    #[test]
    fn a_stale_row_is_named_in_the_band_and_flagged_in_its_row_in_both_views() {
        // Design section 24.13, M3: from the record's facts, never from the message. The record
        // here is one the build of 24.13 wrote (`staleRow`, one row): it still shows (24.15, M2).
        let mut change = update_change(5);
        let s = |v: &str| Some(v.to_string());
        change.columns.push(ChangeColumn { name: "note".into(), type_name: "text".into() });
        for row in &mut change.rows {
            row.before.push(s("n"));
            row.after.push(s("n"));
        }
        change.status = Status::Stale;
        change.status_reason = Some("The row with primary key [\"2\"] changed since the review: column \"v\" was \"x\" and is now \"y\". Nothing was written.".into());
        change.stale_row = Some(crate::model::StaleRow {
            row: 2,
            cells: vec![
                crate::model::StaleCell { column: 1, now: s("changed\u{200b}behind"), now_chars: None },
                crate::model::StaleCell { column: 3, now: Some("z".repeat(120)), now_chars: Some(3_000) },
            ],
            more_cells: 2,
            more_rows: 1,
        });
        let table = render(&change, Asked::default(), None);
        assert_structure(&table, "stale, table");
        assert!(
            table.contains("<p>But <a href=\"#c-2-1\">row <code>2</code></a> and 1 more row had changed since the agent proposed it, so nothing was written.</p>"),
            "{table}"
        );
        let said = "<span class=\"fw\">Changed since</span><span class=\"note flag\" data-changed=\"since\"><span class=\"name\">v</span> was <code>x</code> when proposed and <code>changed<span class=\"tok\" data-u=\"U+200B\" title=\"a character that does not show\"><span class=\"vh\">\u{200b}</span></span>behind</code> when you approved.</span>";
        let cut = format!(
            "<span class=\"name\">note</span> was <code>n</code> when proposed and <code>{}<span class=\"ell\" aria-hidden=\"true\">…</span></code><span class=\"len\">3,000 characters</span> when you approved.</span><span class=\"note flag\" data-changed=\"more\">2 more cells of this row had changed too.</span>",
            "z".repeat(120)
        );
        // The table: both cells flagged, the column the change leaves as it is shown too, and a
        // sub-row for each, first under the row.
        assert!(table.contains("<td class=\"cell flag\" data-col=\"v\" data-kind=\"asked\" id=\"c-2-1\""), "{table}");
        assert!(table.contains("<td class=\"cell same flag\" data-col=\"note\" data-kind=\"unchanged\" id=\"c-2-3\" tabindex=\"-1\""), "{table}");
        assert!(table.contains(&format!("<tr class=\"flagrow has-sub\" role=\"row\"><th scope=\"row\" class=\"k\" role=\"rowheader\"><span class=\"vh\">Row 2, changed since</span></th><td class=\"flag\" colspan=\"3\" role=\"cell\"><div class=\"sub\"><p>{said}</p></div></td></tr>")), "{table}");
        assert!(table.contains(&cut), "{table}");
        assert_eq!(table.matches("Changed since").count(), 2);
        // The cards: the After cell flagged, the other cell in its place, not in the fold.
        let cards = render(&change, Asked { view: Some(View::Cards), ..Asked::default() }, None);
        assert_structure(&cards, "stale, cards");
        let card = &cards[cards.find("id=\"row-2\"").unwrap()..];
        let card = &card[..card.find("id=\"row-3\"").unwrap()];
        assert!(card.contains(&format!("<td class=\"after flag\" data-label=\"After\" id=\"c-2-1\" tabindex=\"-1\" role=\"cell\"><span class=\"side\">After</span><code data-text=\"\">yy</code>{said}</td>")), "{card}");
        assert!(card.contains("<tr data-col=\"note\" data-kind=\"unchanged\" role=\"row\">"), "{card}");
        assert!(card.contains(&cut), "{card}");
        assert!(!card.contains("untouched cell"), "the only untouched cell is shown in the rows: {card}");
        assert_eq!(cards.matches("Changed since").count(), 2);
        // Facts that do not fit the record are not used: the plain sentence, no sub-row.
        change.stale_row.as_mut().unwrap().row = 9;
        let plain = render(&change, Asked::default(), None);
        assert!(plain.contains("<p>But a row or the table had changed since the agent proposed it, so nothing was written.</p>"));
        assert!(!plain.contains("Changed since"));
    }

    /// An update of 5 rows (or `rows`) with a column `note` it leaves as it is, gone stale.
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

    fn band_of(html: &str) -> &str {
        let band = &html[html.find("<div class=\"band\">").unwrap()..];
        &band[..band.find("</div><dl").unwrap()]
    }

    #[test]
    fn every_changed_row_is_named_in_the_band_and_marked_in_both_views_a_gone_row_too() {
        // Design section 24.15, M2: every row the record names, changed or gone.
        let mut change = stale_update(5);
        change.stale_rows = Some(crate::model::StaleRows { rows: vec![changed(1, &[(3, "a\u{200b}b")]), gone(3)], more_rows: 0 });
        let table = render(&change, Asked::default(), None);
        assert_structure(&table, "two stale rows, table");
        assert!(
            band_of(&table).contains("<p class=\"lead\">Not applied.</p><p>But rows <a href=\"#c-1-3\"><code>1</code></a> and <a href=\"#gone-3\"><code>3</code></a> had changed since the agent proposed it, so nothing was written.</p>"),
            "{}",
            band_of(&table)
        );
        // The changed row: its cell flagged in its place, the value now drawn with its token.
        assert!(table.contains("<td class=\"cell same flag\" data-col=\"note\" data-kind=\"unchanged\" id=\"c-1-3\" tabindex=\"-1\" role=\"cell\">"), "{table}");
        assert!(table.contains("<span class=\"vh\">Row 1, changed since</span></th><td class=\"flag\" colspan=\"3\" role=\"cell\"><div class=\"sub\"><p><span class=\"fw\">Changed since</span><span class=\"note flag\" data-changed=\"since\"><span class=\"name\">note</span> was <code>n</code> when proposed and <code>a<span class=\"tok\" data-u=\"U+200B\""), "{table}");
        // The row that is gone: a sub-row that says so, the target of its link.
        // First under its row, before the row's other flag (v_length, changed by the database).
        assert!(table.contains("<tr class=\"flagrow has-sub\" role=\"row\"><th scope=\"row\" class=\"k\" role=\"rowheader\"><span class=\"vh\">Row 3, changed since</span></th><td class=\"flag\" colspan=\"3\" id=\"gone-3\" tabindex=\"-1\" role=\"cell\"><div class=\"sub\"><p><span class=\"fw\">Changed since</span><span class=\"note flag\" data-changed=\"gone\">This row no longer exists, or its key changed.</span></p></div></td></tr>"), "{table}");
        assert!(table.contains("<tr data-row=\"3\" id=\"row-3\" class=\"has-sub\" role=\"row\">"));
        assert!(!table.contains("id=\"c-3-3\""), "nothing else of the gone row is flagged");
        // The cards: the same marks, the gone row's at the top of its card.
        let cards = render(&change, Asked { view: Some(View::Cards), ..Asked::default() }, None);
        assert_structure(&cards, "two stale rows, cards");
        assert_eq!(band_of(&cards), band_of(&table));
        let card = |r: usize| {
            let at = cards.find(&format!("id=\"row-{r}\"")).unwrap();
            cards[at..at + cards[at..].find("</div>").unwrap()].to_string()
        };
        assert!(card(1).contains("<tr data-col=\"note\" data-kind=\"unchanged\" role=\"row\">") && card(1).contains("id=\"c-1-3\" tabindex=\"-1\" role=\"cell\"><span class=\"side\">After</span><code data-text=\"\">n</code><span class=\"fw\">Changed since</span>"), "{}", card(1));
        assert!(card(3).contains("<tbody><tr class=\"since\" role=\"row\"><th scope=\"row\" class=\"c1\" role=\"rowheader\"><span class=\"vh\">Row 3, changed since</span></th><td class=\"flag\" colspan=\"2\" id=\"gone-3\" tabindex=\"-1\" role=\"cell\"><span class=\"fw\">Changed since</span><span class=\"note flag\" data-changed=\"gone\">This row no longer exists, or its key changed.</span></td></tr>"), "{}", card(3));
        assert_eq!(cards.matches("Changed since").count(), 2);
        // A gone row alone: "row 3".
        change.stale_rows = Some(crate::model::StaleRows { rows: vec![gone(3)], more_rows: 0 });
        assert!(band_of(&render(&change, Asked::default(), None)).contains("<p>But <a href=\"#gone-3\">row <code>3</code></a> had changed since the agent proposed it"));
    }

    #[test]
    fn the_band_names_five_rows_then_a_count_and_links_to_rows_on_other_pages() {
        // Design section 24.15, M2: more than five rows, the first five and "N more".
        let mut change = stale_update(60);
        let s = crate::model::StaleRows { rows: (0..7).map(|r| changed(r, &[(1, "z")])).collect(), more_rows: 0 };
        change.stale_rows = Some(s.clone());
        let links = (0..5).map(|r| format!("<a href=\"#c-{r}-1\"><code>{r}</code></a>")).collect::<Vec<_>>().join(", ");
        assert!(band_of(&render(&change, Asked::default(), None)).contains(&format!("But rows {links} and 2 more had changed since")));
        // Rows past the 20 the record names are counted with them.
        change.stale_rows = Some(crate::model::StaleRows { more_rows: 13, ..s });
        assert!(band_of(&render(&change, Asked::default(), None)).contains(&format!("But rows {links} and 15 more had changed")));
        // Three rows, one of them on the second page of rows.
        change.stale_rows = Some(crate::model::StaleRows { rows: vec![changed(2, &[(1, "z")]), changed(7, &[(1, "z")]), changed(55, &[(1, "z")])], more_rows: 0 });
        let html = render(&change, Asked::default(), None);
        assert!(band_of(&html).contains("But rows <a href=\"#c-2-1\"><code>2</code></a>, <a href=\"#c-7-1\"><code>7</code></a> and <a href=\"../changes/00000000-0000-4000-8000-000000000012?page=2#c-55-1\"><code>55</code></a> had changed"), "{}", band_of(&html));
        assert_eq!(html.matches("data-changed=\"since\"").count(), 2, "the rows of this page are marked");
        assert!(render(&change, Asked { page: 2, ..Asked::default() }, None).contains("<td class=\"cell flag\" data-col=\"v\" data-kind=\"asked\" id=\"c-55-1\""));
        // Facts that do not fit the record are not used: the plain sentence, no mark.
        change.stale_rows = Some(crate::model::StaleRows { rows: vec![changed(2, &[(1, "z")]), changed(99, &[(1, "z")])], more_rows: 0 });
        let plain = render(&change, Asked::default(), None);
        assert!(band_of(&plain).contains("<p>But a row or the table had changed since the agent proposed it, so nothing was written.</p>"));
        assert!(!plain.contains("Changed since"));
        change.stale_rows = Some(crate::model::StaleRows { rows: vec![crate::model::StaleEntry { cells: vec![], ..changed(2, &[]) }], more_rows: 0 });
        assert!(!render(&change, Asked::default(), None).contains("Changed since"), "a changed row with no cells does not fit");
    }

    #[test]
    fn one_pattern_of_every_row_says_every_row_makes_this_one_change() {
        // Design section 24.15, M4: nothing to open, so the page does not ask the person to.
        let html = render(&update_change(5), Asked::default(), None);
        assert!(html.contains("<h3 class=\"sub-h\">Pattern <span class=\"meta\">all 5 rows</span></h3><p class=\"help\">Every row makes this one change.</p>"), "{html}");
        assert!(!html.contains("Open a pattern"));
        let mut two = update_change(5);
        two.rows[4].after[1] = Some("zz".into());
        two.rows[4].asked = OrderedMap(vec![("v".into(), Some("zz".into()))]);
        let html = render(&two, Asked::default(), None);
        assert!(html.contains("<h3 class=\"sub-h\">Patterns <span class=\"meta\">2 patterns, 5 rows</span></h3><p class=\"help\">Open a pattern to read its rows. The rows are what you approve.</p>"), "{html}");
    }

    #[test]
    fn with_nothing_flagged_the_first_section_is_checks_worded_for_the_action() {
        // Design section 24.15, S3.
        let mut change = wide_update(2, 2);
        let html = render(&change, Asked::default(), None);
        assert!(html.contains("<h2 id=\"look-h\" tabindex=\"-1\"><span class=\"sn\" aria-hidden=\"true\">1</span>Checks</h2></div><div class=\"sbody\"><p>Nothing flagged.</p><p class=\"help\">Checked the reason and 4 changed cells for hidden characters, mixed alphabets and values stored differently than asked.</p>"), "{html}");
        assert!(!html.contains("Look at these first") && !html.contains("Nothing on this change is flagged"));
        change.action = Some(Action::Insert);
        for row in change.rows.iter_mut() {
            row.before = vec![];
            row.asked = OrderedMap(vec![("c1".into(), Some("b".into())), ("c2".into(), Some("b".into()))]);
        }
        assert!(render(&change, Asked::default(), None).contains("<p class=\"help\">Checked the reason and the 6 new cells for hidden characters, mixed alphabets and values stored differently than asked.</p>"));
        change.action = Some(Action::Delete);
        for row in change.rows.iter_mut() {
            row.before = row.after.clone();
            row.after = vec![];
            row.asked = OrderedMap::default();
        }
        assert!(render(&change, Asked { mode: Some(Mode::Approve), ..Asked::default() }, None).contains("<p class=\"help\">Checked the reason and the 6 cells it deletes for hidden characters and mixed alphabets.</p>"));
        change.rows.truncate(1);
        let mut one = wide_update(1, 0);
        one.action = Some(Action::Delete);
        one.rows[0].before = one.rows[0].after.clone();
        one.rows[0].after = vec![];
        one.rows[0].asked = OrderedMap::default();
        assert!(render(&one, Asked { mode: Some(Mode::Approve), ..Asked::default() }, None).contains("Checked the reason and the one cell it deletes for"));
        // A flag keeps the heading that asks for a look.
        assert!(render(&update_change(1), Asked::default(), None).contains("Look at these first</h2>"));
    }

    #[test]
    fn the_rows_say_before_and_after_once_and_each_header_says_its_type() {
        // Design section 24.15, S6.
        let html = render(&wide_update(4, 3), Asked::default(), None);
        assert!(html.contains("<h2 id=\"rows-h\" tabindex=\"-1\"><span class=\"sn\" aria-hidden=\"true\">2</span>Rows</h2><span class=\"meta\">4 rows <span class=\"dot\" aria-hidden=\"true\">·</span> before → after</span>"), "{html}");
        assert_eq!(html.matches("before → after").count(), 1);
        assert!(html.contains("<th scope=\"col\" role=\"columnheader\"><span class=\"name\">c1</span><span class=\"hl2\"><span class=\"type\">text</span></span></th>"), "{html}");
        let mut insert = wide_update(2, 3);
        insert.action = Some(Action::Insert);
        for row in insert.rows.iter_mut() {
            row.before = vec![];
        }
        let html = render(&insert, Asked::default(), None);
        assert!(html.contains("New rows</h2><span class=\"meta\">2 rows</span>") && !html.contains("before → after"), "inserts and deletes have no legend");
    }

    #[test]
    fn a_value_over_32_characters_stacks_and_a_shorter_one_stays_on_one_line() {
        // Design section 24.15, M1: the server marks the cell; the stylesheet keeps short values
        // and column names on one line and wraps a long one inside 40 characters.
        let mut change = wide_update(4, 2);
        let long = "a value of exactly thirty-three c";
        assert_eq!(long.chars().count(), ONE_LINE + 1);
        change.rows[0].after[1] = Some(long.into());
        change.rows[0].asked = OrderedMap(vec![("c1".into(), Some(long.into())), ("c2".into(), Some("b".into()))]);
        let edge = "x".repeat(ONE_LINE);
        change.rows[1].after[1] = Some(edge.clone());
        change.rows[1].asked = OrderedMap(vec![("c1".into(), Some(edge.clone())), ("c2".into(), Some("b".into()))]);
        let html = render(&change, Asked::default(), None);
        assert!(html.contains("<td class=\"cell stk pstk\" data-col=\"c1\" data-kind=\"asked\" id=\"c-0-1\""), "{html}");
        assert!(html.contains("<td class=\"cell pstk\" data-col=\"c1\" data-kind=\"asked\" id=\"c-1-1\""), "32 characters stay on one line on a wide screen: {html}");
        assert!(html.contains("<td class=\"cell\" data-col=\"c1\" data-kind=\"asked\" id=\"c-2-1\""));
        // Inserts and deletes: the cell of a long value is marked the same way.
        change.action = Some(Action::Insert);
        for row in change.rows.iter_mut() {
            row.before = vec![];
        }
        let html = render(&change, Asked::default(), None);
        assert!(html.contains("<td class=\"after stk\" data-col=\"c1\""), "{html}");
        assert!(html.contains("<td class=\"after\" data-col=\"c1\" data-kind=\"asked\" data-label=\"After\" id=\"c-1-1\""));
        change.action = Some(Action::Delete);
        for row in change.rows.iter_mut() {
            row.before = std::mem::take(&mut row.after);
            row.asked = OrderedMap::default();
        }
        assert!(render(&change, Asked { mode: Some(Mode::Approve), ..Asked::default() }, None).contains("<td class=\"before stk\" data-col=\"c1\" data-kind=\"deleted\""));
    }

    #[test]
    fn small_items_of_the_second_review_of_the_built_pages() {
        // Design section 24.15: S9, S10, S12, S13 and D3.
        let mut change = update_change(2);
        for row in change.rows.iter_mut() {
            row.after[2] = Some("1".into());
        }
        let html = render(&change, Asked::default(), None);
        // S9: the row's number in the line's own font, still escaped and kept as it is.
        assert!(html.contains("<summary class=\"disc\" id=\"ut-0\"><span class=\"dbox\" aria-hidden=\"true\"></span><span>1 untouched cell of row <span class=\"v\">0</span></span></summary>"), "{html}");
        // S13: the approval's disclosure says what it holds.
        assert!(html.contains("<span class=\"dbox\" aria-hidden=\"true\"></span>Who can approve</summary>") && !html.contains("How this approval is checked"));
        // S10: digests in two even lines.
        assert!(html.contains("<dt>Digest</dt><dd><code class=\"digest\">"));
        // S12: an applied sheet has no line of its own under the sentence; the stamp and the
        // receipt say when.
        change.status = Status::Applied;
        change.authorisation = Some(crate::model::Authorisation {
            change_id: change.id.clone(),
            digest: change.digest.clone(),
            database: "app".into(),
            approver: "ada".into(),
            method: "passphrase".into(),
            approved_at: "2026-12-17T05:58:04.100Z".into(),
            note: crate::service::PASSPHRASE_NOTE.into(),
        });
        change.execution = Some(crate::model::Execution {
            outcome: "applied".into(),
            transaction_id: "791".into(),
            transaction_time: "2026-12-17 05:58:05.910032+00".into(),
            row_digests: vec![crate::model::RowDigest { key: OrderedMap(vec![("id".into(), "0".into())]), digest: "d".repeat(64) }],
            learned_from: "commit reply".into(),
        });
        let applied = render(&change, Asked::default(), None);
        assert!(!applied.contains("class=\"status") && !applied.contains("Approved by passphrase at"), "{applied}");
        assert!(applied.contains("<span class=\"g\" aria-hidden=\"true\">\u{2713}</span> Applied</span>"));
        assert!(applied.contains("<dt>Approved digest</dt><dd><code class=\"digest\">") && applied.contains(&format!("<dt>id 0</dt><dd><code class=\"digest\">{}</code></dd>", "d".repeat(64))));
        // D3: a delete with no tab chosen says what the tabs are for.
        let mut del = update_change(1);
        del.action = Some(Action::Delete);
        del.rows[0].after = vec![];
        del.rows[0].asked = OrderedMap::default();
        assert!(render(&del, Asked::default(), None).contains("<nav class=\"tabs choose\" aria-label=\"Approve or reject\"><a href=\"../changes/00000000-0000-4000-8000-000000000012?decide=approve#decide-h\">Approve</a><a href=\"../changes/00000000-0000-4000-8000-000000000012?decide=reject#decide-h\">Reject</a></nav><p class=\"d-sent\">Choose one to see its form.</p></section>"));
        assert!(!render(&del, Asked { mode: Some(Mode::Approve), ..Asked::default() }, None).contains("Choose one"));
    }

    #[test]
    fn a_pattern_of_every_row_has_a_title_of_its_own() {
        let change = update_change(5);
        let title = |asked: Asked| {
            let html = render(&change, asked, None);
            html[html.find("<title>").unwrap()..html.find("</title>").unwrap()].to_string()
        };
        let all = title(Asked::default());
        let pattern = title(Asked { pattern: Some("r0".into()), ..Asked::default() });
        assert_ne!(all, pattern);
        assert!(pattern.ends_with(", all 5 rows of one pattern · Chopmark"), "{pattern}");
        assert_eq!(title(Asked { pattern: Some("r9".into()), ..Asked::default() }), all, "a pattern that is not there");
    }

    /// An update of `rows` rows that changes `changed` text columns, c1 to cN, in every row.
    fn wide_update(rows: usize, changed: usize) -> crate::model::Change {
        let mut change = crate::store::tests::sample("00000000-0000-4000-8000-000000000014", Status::Pending, "2026-12-12T00:00:00.000Z");
        change.columns = std::iter::once("id".to_string()).chain((1..=changed).map(|i| format!("c{i}"))).map(|name| ChangeColumn { name, type_name: "text".into() }).collect();
        change.primary_key = vec!["id".into()];
        change.rows = (0..rows)
            .map(|i| RowImages {
                key: OrderedMap(vec![("id".into(), i.to_string())]),
                after_key: OrderedMap(vec![("id".into(), i.to_string())]),
                asked: OrderedMap((1..=changed).map(|c| (format!("c{c}"), Some("b".to_string()))).collect()),
                before: std::iter::once(Some(i.to_string())).chain((1..=changed).map(|_| Some("a".to_string()))).collect(),
                after: std::iter::once(Some(i.to_string())).chain((1..=changed).map(|_| Some("b".to_string()))).collect(),
                filled: OrderedMap::default(),
            })
            .collect();
        change
    }

    fn title_of(html: &str) -> &str {
        &html[html.find("<title>").unwrap() + 7..html.find("</title>").unwrap()]
    }

    #[test]
    fn the_sheet_opens_with_the_sentence_and_names_the_database_the_table_and_the_id_elsewhere() {
        // Design section 24.14, D1: no facts row. The database is in the bar, the Decide scope
        // and the Receipt; the table in the sentence; the id in the crumb, the title and
        // Technical details.
        let db = "<code>app</code> on <code>h:1</code>";
        for status in [Status::Pending, Status::Applied, Status::Rejected, Status::Stale, Status::NotApplied, Status::Unknown, Status::Approved] {
            let mut change = update_change(1);
            change.status = status;
            if status == Status::Applied {
                change.authorisation = Some(crate::model::Authorisation {
                    change_id: change.id.clone(),
                    digest: change.digest.clone(),
                    database: "app".into(),
                    approver: "ada".into(),
                    method: "passphrase".into(),
                    approved_at: "2026-12-17T05:58:04.100Z".into(),
                    note: crate::service::PASSPHRASE_NOTE.into(),
                });
                change.execution = Some(crate::model::Execution {
                    outcome: "applied".into(),
                    transaction_id: "791".into(),
                    transaction_time: "2026-12-17 05:58:05.910032+00".into(),
                    row_digests: vec![],
                    learned_from: "commit reply".into(),
                });
            }
            let html = render(&change, Asked::default(), None);
            let what = format!("{status:?}");
            assert!(html.contains("<article class=\"sheet\"><div class=\"s-top\"><div class=\"s-lead\"><h1 class=\"sentence action\" data-action=\"update\" id=\"sentence\" tabindex=\"-1\">"), "{what}: the sentence first: {html}");
            // What stands at the sentence's right, beside the lines under it.
            let top = &html[html.find("<div class=\"s-top\">").unwrap()..html.find("<dl class=\"lg reason\"").unwrap()];
            let right = &top[top.find("<div class=\"s-lead\">").unwrap()..];
            let right = &right[right.find("</div>").map(|i| i + 6).unwrap_or(0)..];
            assert!(!html.contains("<dt>Change</dt>"), "{what}: no facts row");
            assert!(html.contains(&format!("<span class=\"dbl\">{db}</span>")), "{what}: the bar names the database");
            assert!(html.contains("<h1 class=\"sentence action\" data-action=\"update\" id=\"sentence\" tabindex=\"-1\">This change"), "{what}");
            assert!(html.contains("<span class=\"name\">public.t</span>.</h1>"), "{what}: the sentence names the table");
            assert!(html.contains("<code class=\"here\">00000000</code>"), "{what}: the crumb holds the id");
            assert!(title_of(&html).contains("Change 00000000 to public.t"), "{what}: the title holds the id");
            assert!(html.contains("<dt>Change id</dt><dd><code>00000000-0000-4000-8000-000000000012</code></dd>"), "{what}: Technical details keep the full id");
            match status {
                Status::Pending => {
                    assert!(top.contains("tabindex=\"-1\">This change updates 1 row of <span class=\"name\">public.t</span>.</h1><p class=\"status status-pending\""), "{top}");
                    assert!(right.starts_with("<a class=\"to\" href=\"#decide-h\">Go to the decision</a></div>"), "{right}");
                    assert!(html.contains(&format!("<p class=\"scope\">Applies to {db} ")), "the Decide scope names the database");
                    assert!(!html.contains("<dt>Database</dt>"));
                }
                Status::Applied => {
                    assert!(right.starts_with("<p class=\"stamp\" data-status=\"applied\">"), "the stamp at the sentence's right: {right}");
                    assert!(html.contains(&format!("<h2 id=\"receipt-h\">Receipt</h2></div><div class=\"sbody\"><dl class=\"lg\"><dt>Database</dt><dd>{db}</dd><dt>Outcome</dt>")), "the receipt's first row: {html}");
                    assert_eq!(html.matches("<dt>Database</dt>").count(), 1);
                }
                _ => assert!(!top.contains("class=\"to\"") && !top.contains("class=\"stamp\""), "{what}: nothing at the sentence's right: {top}"),
            }
        }
    }

    #[test]
    fn the_rows_open_in_the_table_except_for_a_few_rows_of_many_columns_and_the_address_wins() {
        // Design section 24.14, D5: the table for any number of rows, except when the change has
        // at most 3 rows and the table would show more than 6 value columns.
        let current = |html: &str| -> &'static str {
            if html.contains("aria-current=\"true\">Table</a>") {
                assert!(html.contains("<table class=\"dt "), "the table view shows the table");
                "table"
            } else {
                assert!(html.contains("aria-current=\"true\">Cards</a>") && html.contains("<div class=\"card row\""), "the cards view shows cards");
                "cards"
            }
        };
        let cases = [(update_change(1), "table"), (wide_update(3, 7), "cards"), (wide_update(3, 6), "table"), (wide_update(4, 7), "table"), (wide_update(1, 7), "cards"), (update_change(60), "table")];
        for (change, default) in &cases {
            let what = format!("{} rows, {} columns", change.rows.len(), change.columns.len() - 1);
            let other = if *default == "table" { View::Cards } else { View::Table };
            let html = render(change, Asked::default(), None);
            assert_eq!(current(&html), *default, "{what}");
            // The tabs: Table, then Cards.
            assert!(html.contains("<nav class=\"tabs\" aria-label=\"Show the rows as\"><a href=\"../changes/"), "{what}");
            assert!(html.find(">Table</a>").unwrap() < html.find(">Cards</a>").unwrap(), "{what}: Table before Cards");
            assert!(!title_of(&html).contains(" view"), "{what}: the default view is not named: {}", title_of(&html));
            // An explicit choice wins; the default asked for is the same page.
            let chosen = render(change, Asked { view: Some(other), ..Asked::default() }, None);
            assert_eq!(current(&chosen), other.as_str(), "{what}");
            assert!(title_of(&chosen).contains(&format!(", {} view", other.as_str())), "{what}: {}", title_of(&chosen));
            let same = render(change, Asked { view: Some(if *default == "table" { View::Table } else { View::Cards }), ..Asked::default() }, None);
            assert_eq!(title_of(&same), title_of(&html), "{what}");
            // Links that keep the view: the Decide tabs, and paging.
            let q = format!("view={}", other.as_str());
            assert!(chosen.contains(&format!("?decide=reject&amp;{q}#decide-h\">Reject</a>")), "{what}: the Decide tab keeps the view");
            assert!(html.contains("?decide=reject#decide-h\">Reject</a>"), "{what}: the default adds nothing");
            if change.rows.len() > ROWS_PAGE {
                assert!(chosen.contains(&format!("?{q}&amp;page=2#rows-h\">Next</a>")), "{what}: paging keeps the view");
                assert!(html.contains("?page=2#rows-h\">Next</a>"), "{what}");
            }
        }
        // Inserts and deletes: the value columns are every column but the key.
        for (action, changed, default) in [(Action::Insert, 7, "cards"), (Action::Insert, 6, "table"), (Action::Delete, 7, "cards"), (Action::Delete, 6, "table")] {
            let mut change = wide_update(1, changed);
            change.action = Some(action);
            for row in change.rows.iter_mut() {
                if action == Action::Insert {
                    row.before = vec![];
                } else {
                    row.after = vec![];
                    row.asked = OrderedMap::default();
                }
            }
            assert_eq!(current(&render(&change, Asked::default(), None)), default, "{action:?} of {changed} columns");
        }
    }

    #[test]
    fn a_card_shows_its_header_row_once_and_keeps_it_for_screen_readers() {
        // Design section 24.14, S3: widths by classes, the header seen on the first card only.
        let change = update_change(3);
        let html = render(&change, Asked { view: Some(View::Cards), ..Asked::default() }, None);
        assert_structure(&html, "cards");
        let head = "<th scope=\"col\" class=\"c1\" role=\"columnheader\">Column</th><th scope=\"col\" role=\"columnheader\">Before</th><th scope=\"col\" role=\"columnheader\">After</th></tr></thead>";
        let cols = "<colgroup><col class=\"cw-n\"><col class=\"cw-v\"><col class=\"cw-v\"></colgroup>";
        assert_eq!(html.matches(&format!("{cols}<thead><tr role=\"row\">{head}")).count(), 1, "seen on the first card: {html}");
        assert_eq!(html.matches(&format!("{cols}<thead><tr class=\"vh\" role=\"row\">{head}")).count(), 2, "kept for screen readers on the others");
        let first = html.find("id=\"row-0\"").unwrap();
        assert!(html[first..].starts_with("id=\"row-0\"><h3 class=\"card-h\" id=\"row-0-h\">") && html[first..html.find("id=\"row-1\"").unwrap()].contains("<thead><tr role=\"row\">"));
        assert!(!html.contains(" style="), "no inline style");
        // An insert's card has two columns.
        let mut insert = wide_update(1, 7);
        insert.action = Some(Action::Insert);
        insert.rows[0].before = vec![];
        let html = render(&insert, Asked::default(), None);
        assert!(html.contains("<colgroup><col class=\"cw-n\"><col class=\"cw-v\"></colgroup><thead><tr role=\"row\"><th scope=\"col\" class=\"c1\" role=\"columnheader\">Column</th><th scope=\"col\" role=\"columnheader\">After</th></tr></thead>"), "{html}");
    }

    #[test]
    fn patterns_are_shown_only_when_fewer_than_the_rows_and_a_flag_stays_in_the_rows_and_look() {
        // Design section 24.14, D8.
        let mut change = update_change(5);
        for (i, row) in change.rows.iter_mut().enumerate() {
            let v = if i == 3 { "y\u{200b}".to_string() } else { format!("y{i}") };
            row.after[1] = Some(v.clone());
            row.asked = OrderedMap(vec![("v".into(), Some(v))]);
        }
        let html = render(&change, Asked::default(), None);
        assert!(!html.contains("class=\"patterns\"") && !html.contains("<ol class=\"pat\">"), "every row a pattern of its own: no list");
        assert!(html.contains("<li data-flag=\"unseen\"><a href=\"#c-3-1\">"), "the flag in Look at these first: {html}");
        assert!(html.contains("<td class=\"cell flag\" data-col=\"v\" data-kind=\"asked\" id=\"c-3-1\""), "the flag in its row");
        assert!(html.contains("<span class=\"vh\">Row 3, flag</span></th><td class=\"flag\" colspan=\"2\" role=\"cell\"><div class=\"sub\"><p><span class=\"fw\">Flagged</span><span class=\"name\">v</span><span class=\"note flag\" data-unseen="), "and its reason");
        // An address that names a pattern shows all rows under the plain title.
        let asked = render(&change, Asked { pattern: Some("r0".into()), ..Asked::default() }, None);
        assert!(!asked.contains("class=\"showing\""));
        assert_eq!(title_of(&asked), title_of(&html));
        // Two rows alike: 4 patterns for 5 rows, so the list is shown.
        change.rows[4].after[1] = change.rows[0].after[1].clone();
        change.rows[4].asked = change.rows[0].asked.clone();
        let html = render(&change, Asked::default(), None);
        assert!(html.contains("<h3 class=\"sub-h\">Patterns <span class=\"meta\">4 patterns, 5 rows</span></h3>"), "{html}");
        // Grouped per column: shown only when the different patterns are fewer than the rows.
        let distinct = |rows: usize, kinds: usize| {
            let mut change = update_change(rows);
            for (i, row) in change.rows.iter_mut().enumerate() {
                row.after[1] = Some(format!("y{}", i % kinds));
                row.asked = OrderedMap(vec![("v".into(), row.after[1].clone())]);
            }
            render(&change, Asked::default(), None)
        };
        assert!(!distinct(22, 22).contains("<ol class=\"pat\">"));
        assert!(distinct(24, 22).contains("22 different patterns, too many to list. Grouped per column instead."));
    }

    #[test]
    fn patterns_order_flagged_first_then_by_ascending_count() {
        let mut change = update_change(6);
        let s = |v: &str| Some(v.to_string());
        // Rows 0 to 2 the same; row 3 alone; rows 4 and 5 go to a value with a hidden character.
        for row in change.rows.iter_mut() {
            row.after[2] = s("1");
        }
        change.rows[3].after[1] = s("zz");
        change.rows[3].asked = OrderedMap(vec![("v".into(), s("zz"))]);
        for r in [4, 5] {
            change.rows[r].after[1] = s("y\u{200b}");
            change.rows[r].asked = OrderedMap(vec![("v".into(), s("y\u{200b}"))]);
        }
        let html = render(&change, Asked::default(), None);
        let order: Vec<&str> = html.match_indices("data-pattern=\"").map(|(i, _)| &html[i + 14..i + 16]).collect();
        assert_eq!(order, ["r0", "r1", "r2"]);
        assert!(html.contains("<li data-pattern=\"r0\" data-rows=\"2\" data-flagged=\"true\">"));
        assert!(html.contains("<li data-pattern=\"r1\" data-rows=\"1\">"));
        assert!(html.contains("<li data-pattern=\"r2\" data-rows=\"3\">"));
        let filtered = render(&change, Asked { pattern: Some("r0".into()), ..Asked::default() }, None);
        assert!(filtered.contains("<p class=\"showing\">Showing 2 of 6 rows: "));
        assert!(filtered.contains("2 rows <span class=\"showing-word\">showing</span>"));
    }
}
