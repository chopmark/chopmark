// The change sheet (design section 24.4): one change on one raised panel. In order: the
// facts row (database, change id); the sentence, which is the page's h1; the status, with
// an explanation and a next step for every status but Pending and Applied (an applied
// change has the stamp); the agent's reason, checked like a cell; then, on a change that
// waits for a decision, three numbered sections: 1 Look at these first, 2 Rows (with the
// patterns first on a change of more than 3 rows), 3 Decide. Technical details, with the
// Timeline, sit folded before Decide.
//
// The Decide block shows one form at a time, chosen by a link (?decide=approve or
// ?decide=reject): so the page never has more than one passphrase field or more than one
// submit button in a form, and Enter does what the visible button says.

use crate::flags::{Flag, Kind, Place, flags};
use crate::model::{Action, Status};
use crate::page::{
    Shell, badge, cell_markup, clock, code_markup, database_words, document, esc, name_markup, name_notes, plain_value, shown_markup,
    mixed_note, mixed_words, prose_markup, status_word, unseen_note, unseen_words, value_notes,
};
use crate::pg::Cell;
use crate::view::{CellView, ChangeView, RowView};
use std::collections::HashMap;

/// Rows on one page of the Rows section.
pub const ROWS_PAGE: usize = 50;
/// More distinct patterns than this are not listed; they are grouped per column.
pub const MAX_PATTERNS: usize = 20;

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

fn short(id: &str) -> String {
    id.chars().take(8).collect()
}

/// A key's values as one line: "42", "42, eu".
fn key_values(row: &RowView) -> String {
    row.key.0.iter().map(|(_, v)| plain_value(&Some(v.clone()), "")).collect::<Vec<_>>().join(", ")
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

/// "`free` → `pro`, `19.00` → `20.00`", with the column named for screen readers.
fn transition(view: &ChangeView, cells: &[(usize, Cell, Cell)], show_names: bool) -> String {
    cells
        .iter()
        .map(|(col, b, a)| {
            let name = view.columns.get(*col).map(|c| c.0.as_str()).unwrap_or("");
            let named = if show_names {
                format!("{} ", shown_markup(&crate::sql::shown_name(name)))
            } else {
                format!("<span class=\"vh\">{}: </span>", esc(&crate::sql::shown_name(name)))
            };
            format!(
                "{named}<span class=\"side\">Before</span>{}<span class=\"arr\" aria-hidden=\"true\">→</span><span class=\"side\">After</span>{}",
                plain_value(b, "b"),
                plain_value(a, "a")
            )
        })
        .collect::<Vec<_>>()
        .join("<span class=\"sep\">,</span> ")
}

// ---- notes on a cell ---------------------------------------------------------------

/// What the page says under a value. Every note that is a flag comes from the cell's flags
/// (`kinds`, from `flags::cell_flags`), the same ones Look at these first lists (design
/// section 24.12); the other notes say how the database filled a new row's cell.
fn cell_notes(action: Action, cell: &CellView, kinds: &[Kind]) -> String {
    let mut out = String::new();
    for kind in kinds {
        out.push_str(&match kind {
            Kind::Unseen(chars, side) => unseen_note(chars, *side),
            Kind::Mixed(chars, side) => mixed_note(chars, *side),
            Kind::Asked { asked, stored } => format!(
                "<span class=\"note flag\" data-asked=\"true\">Asked for {}; the database stores {}.</span>",
                code_markup(asked, ""),
                code_markup(stored, "")
            ),
            Kind::ByDatabase => "<span class=\"note flag\" data-database=\"true\">Not asked: changed by the database.</span>".into(),
            Kind::Becomes("null") => "<span class=\"note flag\" data-becomes=\"null\">Becomes null.</span>".into(),
            Kind::Becomes(_) => "<span class=\"note flag\" data-becomes=\"empty\">Becomes empty text.</span>".into(),
            Kind::EdgeSpace(where_) => crate::page::edge_space_note(where_),
            Kind::Time => {
                let mut note = "<span class=\"note flag\" data-filled=\"time\">Not asked: the database set it when the change was proposed. Approving stores this same text, not the time of approval.</span>".to_string();
                // A date or time without a zone, filled in UTC (design section 23.16, S7).
                if cell.utc.is_some() {
                    note.push_str("<span class=\"note\" data-utc=\"true\">The time is in UTC: the column has no time zone.</span>");
                }
                note
            }
            Kind::Zone(w) => format!("<span class=\"note flag\" data-zone=\"warning\">{}.</span>", esc(w)),
            Kind::Undo(_) => String::new(),
        });
    }
    if let (Action::Insert, "database", Some(how)) = (action, cell.kind, cell.filled)
        && how != "time"
    {
        let said = match how {
            "default" => "Not asked: the column's default.",
            "uuid" => "Not asked: a random uuid the database made when the change was proposed. Approving stores this same value.",
            "sequence" => "Not asked: the next number of the column's own sequence, taken when the change was proposed. Approving stores this same number.",
            "generated" => "Not asked: computed by the database (a generated column).",
            _ => "Not asked: the column has no default, so it is null.",
        };
        out.push_str(&format!("<span class=\"note\" data-filled=\"{}\">{}</span>", esc(how), esc(said)));
    }
    out
}

// ---- rows -------------------------------------------------------------------------

struct Rows<'a> {
    view: &'a ChangeView,
    /// The rows of this page, by their index in the change.
    shown: Vec<usize>,
    /// The flags of each cell, by (row, column), computed once for the page.
    kinds: &'a HashMap<(usize, usize), Vec<Kind>>,
    /// Each column's place, by its exact name.
    column_index: HashMap<&'a str, usize>,
}

impl Rows<'_> {
    fn kinds_of(&self, row: usize, column: usize) -> &[Kind] {
        self.kinds.get(&(row, column)).map(Vec::as_slice).unwrap_or(&[])
    }

    fn cards(&self) -> String {
        let action = self.view.action;
        let mut out = String::new();
        for &r in &self.shown {
            let row = &self.view.rows[r];
            let (heading, class) = match action {
                Action::Update => (format!("Row {}", key_markup(row)), "upd"),
                Action::Insert => (format!("New row: {}", key_markup(row)), "ins"),
                Action::Delete => (format!("Row to delete: {}", key_markup(row)), "del"),
            };
            let head = match action {
                Action::Update => "<th scope=\"col\" class=\"c1\">Column</th><th scope=\"col\">Before</th><th scope=\"col\">After</th>",
                Action::Insert => "<th scope=\"col\" class=\"c1\">Column</th><th scope=\"col\">After</th>",
                Action::Delete => "<th scope=\"col\" class=\"c1\">Column</th><th scope=\"col\">Before</th>",
            };
            let mut body = String::new();
            for cell in &row.changed {
                let id = format!("c-{r}-{}", cell.index);
                let kinds = self.kinds_of(r, cell.index);
                let flag = if kinds.is_empty() { "" } else { " flag" };
                let word = if flag.is_empty() { "" } else { "<span class=\"fw\">Flagged</span>" };
                let notes = cell_notes(action, cell, kinds);
                let column = format!("<th scope=\"row\" class=\"c1 col\">{}<span class=\"type\">{}</span></th>", name_markup(&cell.name), esc(&cell.type_name));
                let cells = match action {
                    Action::Update => format!(
                        "<td class=\"before\" data-label=\"Before\"><span class=\"side\">Before</span>{}</td><td class=\"after{flag}\" data-label=\"After\" id=\"{id}\" tabindex=\"-1\"><span class=\"side\">After</span>{}{word}{notes}</td>",
                        code_markup(&value(&cell.before), ""),
                        code_markup(&value(&cell.after), "")
                    ),
                    Action::Insert => format!(
                        "<td class=\"after{flag}\" data-label=\"After\" id=\"{id}\" tabindex=\"-1\"><span class=\"side\">After</span>{}{word}{notes}</td>",
                        code_markup(&value(&cell.after), "")
                    ),
                    Action::Delete => format!(
                        "<td class=\"before{flag}\" data-label=\"Before\" id=\"{id}\" tabindex=\"-1\"><span class=\"side\">Before</span>{}{word}{notes}</td>",
                        code_markup(&value(&cell.before), "")
                    ),
                };
                body.push_str(&format!("<tr data-col=\"{}\" data-kind=\"{}\">{column}{cells}</tr>", esc(&cell.name), esc(cell.kind)));
            }
            out.push_str(&format!(
                "<div class=\"card row\" data-row=\"{r}\" data-action=\"{action}\" id=\"row-{r}\"><h3 class=\"card-h\" id=\"row-{r}-h\">{heading}</h3><table class=\"ct {class}\" aria-labelledby=\"row-{r}-h\"><thead><tr>{head}</tr></thead><tbody>{body}</tbody></table>{}</div>",
                self.untouched(r),
                action = action.as_str(),
            ));
        }
        out
    }

    /// The cells a row of an update leaves as they are, in one disclosure: at the end of the
    /// row's card, or under a table of up to 3 rows (design section 24.4).
    fn untouched(&self, r: usize) -> String {
        let mut out = String::new();
        {
            let row = &self.view.rows[r];
            if row.untouched.is_empty() {
                return out;
            }
            let n = row.untouched.len();
            out.push_str(&format!(
                "<details class=\"ut\"><summary class=\"disc\" id=\"ut-{r}\"><span class=\"dbox\" aria-hidden=\"true\"></span>{} of row {}</summary><div class=\"disc-body\"><table class=\"ct\" aria-labelledby=\"ut-{r}\"><tbody>{}</tbody></table></div></details>",
                plural(n, "untouched cell", "untouched cells"),
                key_values(row),
                row.untouched
                    .iter()
                    .map(|c| format!(
                        "<tr data-col=\"{}\" data-kind=\"unchanged\"><th scope=\"row\" class=\"c1 col\">{}<span class=\"type\">{}</span></th><td class=\"value\" data-label=\"Value\"><span class=\"side\">Value</span>{}</td></tr>",
                        esc(&c.name),
                        name_markup(&c.name),
                        esc(&c.type_name),
                        cell_markup(&value(&c.before))
                    ))
                    .collect::<String>()
            ));
        }
        out
    }

    fn column_name(&self, index: usize) -> String {
        format!("<span class=\"cn\">{}</span>", shown_markup(&crate::sql::shown_name(&self.view.columns[index].0)))
    }

    fn table(&self) -> String {
        let view = self.view;
        let action = view.action;
        let key_columns: Vec<usize> = view.primary_key.iter().filter_map(|k| view.columns.iter().position(|c| &c.0 == k)).collect();
        // The columns across: for an update, those changed in the rows shown; for an insert
        // or a delete, every column but the key, which heads each row.
        let columns: Vec<usize> = match action {
            Action::Update => {
                let mut cols: Vec<usize> = self.shown.iter().flat_map(|r| view.rows[*r].changed.iter().map(|c| c.index)).collect();
                cols.sort_unstable();
                cols.dedup();
                cols
            }
            _ => (0..view.columns.len()).filter(|i| !key_columns.contains(i)).collect(),
        };
        let key_head = key_columns.iter().map(|i| shown_markup(&crate::sql::shown_name(&view.columns[*i].0))).collect::<Vec<_>>().join(", ");
        let key_types = key_columns.iter().map(|i| esc(&view.columns[*i].1)).collect::<Vec<_>>().join(", ");
        let mut head = format!("<th scope=\"col\" class=\"k\">{key_head}<span class=\"hl2\"><span class=\"type\">{key_types}</span></span></th>");
        for &c in &columns {
            let (name, ty) = &view.columns[c];
            let num = if is_number(ty) { " class=\"num\"" } else { "" };
            let sides = if action == Action::Update { " <span class=\"dot\" aria-hidden=\"true\">·</span> before → after" } else { "" };
            head.push_str(&format!(
                "<th scope=\"col\"{num}>{}<span class=\"hl2\"><span class=\"type\">{}</span>{sides}</span></th>",
                shown_markup(&crate::sql::shown_name(name)),
                esc(ty)
            ));
        }
        let class = match action {
            Action::Update => "upd",
            Action::Insert => "ins",
            Action::Delete => "del",
        };
        let mut body = String::new();
        for &r in &self.shown {
            let row = &view.rows[r];
            // A new or deleted row's key values are its cells too: each is a target a flag can
            // link to (design section 24.12).
            let targets = || {
                row.key
                    .0
                    .iter()
                    .map(|(name, v)| match self.column_index.get(name.as_str()) {
                        Some(ci) => format!("<span id=\"c-{r}-{ci}\" tabindex=\"-1\">{}</span>", plain_value(&Some(v.clone()), "")),
                        None => plain_value(&Some(v.clone()), ""),
                    })
                    .collect::<Vec<_>>()
                    .join(", ")
            };
            let key = match action {
                Action::Update => key_values(row),
                Action::Insert => format!("<span class=\"pm\" aria-hidden=\"true\">+</span><span class=\"vh\">New row: </span>{}", targets()),
                Action::Delete => format!("<span class=\"pm\" aria-hidden=\"true\">−</span><span class=\"vh\">Row to delete: </span>{}", targets()),
            };
            let by_column: HashMap<usize, &CellView> = row.changed.iter().map(|c| (c.index, c)).collect();
            let mut cells = String::new();
            let mut subs = String::new();
            for &c in &columns {
                let num = if is_number(&view.columns[c].1) { " num" } else { "" };
                let Some(&cell) = by_column.get(&c) else {
                    // A changed column this row leaves as it is.
                    let same = row.untouched.iter().find(|x| x.index == c);
                    let before = same.map(|x| value(&x.before)).unwrap_or(None);
                    cells.push_str(&format!(
                        "<td class=\"cell same{num}\" data-col=\"{}\" data-kind=\"unchanged\">{}<span class=\"side\">Unchanged</span>{}</td>",
                        esc(&view.columns[c].0),
                        self.column_name(c),
                        code_markup(&before, "b")
                    ));
                    continue;
                };
                let flagged = !self.kinds_of(r, c).is_empty();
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
                        let stack = if length > 60 || breaks { " stk pstk" } else if length > 22 { " pstk" } else { "" };
                        format!(
                            "<td class=\"cell{num}{flag}{stack}\" data-col=\"{}\" data-kind=\"{}\" id=\"{id}\" tabindex=\"-1\">{}<span class=\"side\">Before</span>{}<span class=\"ag\"><span class=\"arr\" aria-hidden=\"true\">→</span><span class=\"side\">After</span>{}</span></td>",
                            esc(&cell.name),
                            esc(cell.kind),
                            self.column_name(c),
                            code_markup(&b, "b"),
                            code_markup(&a, "a"),
                        )
                    }
                    Action::Insert => format!(
                        "<td class=\"after{num}{flag}\" data-col=\"{}\" data-kind=\"{}\" data-label=\"After\" id=\"{id}\" tabindex=\"-1\">{}<span class=\"side\">After</span>{}</td>",
                        esc(&cell.name),
                        esc(cell.kind),
                        self.column_name(c),
                        code_markup(&a, "")
                    ),
                    Action::Delete => format!(
                        "<td class=\"before{num}{flag}\" data-col=\"{}\" data-kind=\"deleted\" data-label=\"Before\" id=\"{id}\" tabindex=\"-1\">{}<span class=\"side\">Before</span>{}</td>",
                        esc(&cell.name),
                        self.column_name(c),
                        code_markup(&b, "")
                    ),
                });
            }
            // Each flagged cell's reason, and each cell's notes, in a row of its own under
            // the row (design section 24.4, revision 2, R5). The key columns' notes too.
            let mut noted: Vec<&CellView> = columns.iter().filter_map(|c| by_column.get(c).copied()).collect();
            noted.extend(row.changed.iter().filter(|x| key_columns.contains(&x.index)));
            for cell in noted {
                let kinds = self.kinds_of(r, cell.index);
                let notes = cell_notes(action, cell, kinds);
                if notes.is_empty() {
                    continue;
                }
                let flagged = !kinds.is_empty();
                subs.push_str(&format!(
                    "<tr class=\"{}\"><th scope=\"row\" class=\"k\"><span class=\"vh\">Row {}, {}</span></th><td{} colspan=\"{}\">{}{}{notes}</td></tr>",
                    if flagged { "flagrow" } else { "noterow" },
                    esc(&key_text(row)),
                    if flagged { "flag" } else { "note" },
                    if flagged { " class=\"flag\"" } else { "" },
                    columns.len().max(1),
                    if flagged { "<span class=\"fw\">Flagged</span>" } else { "" },
                    shown_markup(&crate::sql::shown_name(&cell.name)),
                ));
            }
            let has_sub = if subs.is_empty() { "" } else { " class=\"has-sub\"" };
            body.push_str(&format!("<tr data-row=\"{r}\" id=\"row-{r}\"{has_sub}><th scope=\"row\" class=\"k\">{key}</th>{cells}</tr>{subs}"));
        }
        format!(
            "<div class=\"tw\"><div class=\"region\" role=\"region\" aria-labelledby=\"rows-h\" tabindex=\"0\"><table class=\"dt {class}\" aria-labelledby=\"rows-h\"><thead><tr>{head}</tr></thead><tbody>{body}</tbody></table></div></div>"
        )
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
    format!("<p class=\"undo-of\">Undo of change <a href=\"{root}changes/{id}\">{short}</a>: {what}</p>", root = esc(root), id = esc(of), short = esc(&short(of)))
}

fn approved_at(view: &ChangeView) -> Option<&str> {
    view.receipt.as_ref().and_then(|r| r.authorisation.as_ref()).map(|a| a.approved_at.as_str())
}

fn applied_at(view: &ChangeView) -> Option<&str> {
    view.history.iter().rev().find(|h| h.status == Status::Applied).map(|h| h.at.as_str())
}

fn status_line(view: &ChangeView, now_ms: i64) -> String {
    let approved = approved_at(view).map(|a| clock(a, now_ms)).unwrap_or_default();
    let (sentence, meta) = match view.status {
        Status::Pending => ("Waiting for a person to review it.".to_string(), format!("Proposed {} · {}", crate::page::ago(&view.created_at, now_ms), clock(&view.created_at, now_ms))),
        Status::Approved => (format!("Approved at {approved}. Chopmark is applying it now."), String::new()),
        Status::Applied => return format!("<p class=\"status\"><span>Approved by passphrase at {}.</span></p>", esc(&approved)),
        Status::Rejected => {
            let at = view.history.iter().rev().find(|h| h.status == Status::Rejected).map(|h| clock(&h.at, now_ms)).unwrap_or_default();
            (format!("Rejected at {at}."), String::new())
        }
        Status::Stale => ("The rows or the table changed after the agent proposed this.".to_string(), String::new()),
        Status::NotApplied => (if approved.is_empty() { "Nothing was written.".to_string() } else { format!("Approved at {approved}.") }, String::new()),
        Status::Unknown => (format!("Approved at {approved}. The outcome is not known yet."), String::new()),
    };
    let meta = if meta.is_empty() { String::new() } else { format!("<span class=\"meta\">{}</span>", esc(&meta)) };
    format!(
        "<p class=\"status status-{}\" data-status=\"{}\">{}<span>{}</span>{meta}</p>",
        crate::page::status_class(view.status),
        esc(view.status.as_str()),
        badge(view.status),
        esc(&sentence)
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

/// The status band (design section 24.4): what happened, and the safe next step.
fn band(view: &ChangeView, cx: &Context) -> String {
    let reason = view.status_reason.clone().unwrap_or_default();
    let refresh = format!("<a href=\"{}changes/{}\">Refresh</a>", esc(cx.shell.root), esc(&view.change_id));
    let inner = match view.status {
        Status::Pending | Status::Applied => return String::new(),
        Status::Approved => format!("<p class=\"lead\">Approved. Chopmark is applying it now.</p><p>Refresh this page to see the outcome. {refresh}</p>"),
        Status::Rejected => {
            let said = match &view.person_message {
                Some(m) => format!("Nothing was written. Your message to the agent: “{}”{}", prose_markup(m), value_notes(m)),
                None => "Nothing was written. You sent the agent no message.".into(),
            };
            format!("<p class=\"lead\">You rejected this change.</p><p data-message=\"true\">{said}</p>")
        }
        Status::Stale => {
            let approved = approved_at(view).map(|a| format!("You approved it at {}, but", clock(a, cx.now_ms))).unwrap_or_else(|| "But".into());
            format!(
                "<p class=\"lead\">Stale: not applied.</p><p>{approved} something had changed since the agent proposed it, so nothing was written.</p><p>{}</p><div class=\"copyline\"><label class=\"lab\" for=\"tell\">A sentence to give the agent</label><input class=\"field\" type=\"text\" id=\"tell\" readonly value=\"Change {} went stale. Propose it again from the current data.\"></div><p><a href=\"{}\">Back to the Inbox</a></p>",
                esc(&reason),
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
                esc(&reason)
            )
        }
    };
    format!("<div class=\"band\">{inner}</div>")
}

/// A history entry in words.
fn timeline_words(entry: &crate::model::HistoryEntry) -> String {
    match entry.note.as_deref() {
        Some("proposed") => "Proposed by the agent.".into(),
        Some(note) if !note.is_empty() => note.to_string(),
        _ => format!("{}.", status_word(entry.status)),
    }
}

fn timeline(view: &ChangeView, now_ms: i64) -> String {
    view.history
        .iter()
        .map(|h| format!("<dt class=\"t\">{}</dt><dd>{}</dd>", esc(&clock(&h.at, now_ms)), esc(&timeline_words(h))))
        .collect()
}

fn receipt(view: &ChangeView, now_ms: i64) -> String {
    let Some(r) = &view.receipt else { return String::new() };
    let Some(e) = &r.execution else { return String::new() };
    let learned = match e.learned_from.as_str() {
        "commit reply" => "Applied. Chopmark learned it from the database's reply to the commit.",
        "recovery" => "Applied. Chopmark learned it afterwards, from its marker row in chopmark.applied.",
        _ => "Applied by an earlier attempt: Chopmark found its marker row in chopmark.applied.",
    };
    let mut rows = format!(
        "<dt>Outcome</dt><dd>{learned}</dd><dt>Transaction id</dt><dd><code>{}</code></dd><dt>Committed</dt><dd><code>{}</code></dd>",
        esc(&e.transaction_id),
        esc(&e.transaction_time)
    );
    if let Some(a) = &r.authorisation {
        rows.push_str(&format!(
            "<dt>Approved</dt><dd>By passphrase, as {}, at <code>{}</code></dd><dt>Approved digest</dt><dd><code>{}</code></dd><dt>Note</dt><dd>{}</dd>",
            esc(&a.approver),
            esc(&clock(&a.approved_at, now_ms)),
            esc(&a.digest),
            esc(&a.note)
        ));
    }
    let digests: String = e
        .row_digests
        .iter()
        .map(|d| {
            let key = d.key.0.iter().map(|(k, v)| format!("{k} {v}")).collect::<Vec<_>>().join(", ");
            format!("<dt>{}</dt><dd><code>{}</code></dd>", esc(&key), esc(&d.digest))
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
    format!(
        "<div class=\"tech\"><details><summary class=\"disc\"><span class=\"dbox\" aria-hidden=\"true\"></span>Technical details</summary><div class=\"disc-body\"><dl class=\"lg facts\"><dt>Change id</dt><dd><code>{change}</code></dd><dt>Digest</dt><dd><code>{digest}</code></dd><dt>Database identity</dt><dd>system identifier <code>{system}</code>, database oid <code>{oid}</code>, Postgres {version}</dd><dt>Table</dt><dd>{table}</dd><dt>Rows</dt><dd>{rows}</dd><dt>Cells asked</dt><dd>{asked}</dd><dt>Stored differently than asked</dt><dd>{differs}</dd><dt>{by}</dt><dd>{by_database}</dd><dt>Timeline</dt><dd><dl class=\"lg tl\">{timeline}</dl></dd></dl></div></details></div>",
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
    let what = match &flag.kind {
        Kind::Undo(why) => format!("<span data-undo=\"none\">{} {}.</span>", esc(crate::view::UNDO_NOTE), esc(why)),
        Kind::Unseen(chars, side) => unseen_words(chars, *side),
        Kind::Mixed(chars, side) => mixed_words(chars, *side),
        Kind::Asked { asked, stored } => format!(
            "The agent asked for {}. The database stores {}. Approving saves {}.",
            plain_value(asked, ""),
            plain_value(stored, ""),
            plain_value(stored, "")
        ),
        Kind::ByDatabase => "Not asked: the database changes it when the change is written.".into(),
        Kind::Becomes(what) => match &flag.place {
            Place::Cell { row, col } => format!("{} of row {} becomes {what}.", column(*col), row_key(*row)),
            _ => format!("Becomes {what}."),
        },
        Kind::EdgeSpace(where_) => format!("Before and after differ only in white space {where_}."),
        Kind::Time => "Not asked: the database set it when the change was proposed. Approving stores this same text, not the time of approval.".into(),
        Kind::Zone(w) => format!("{}.", esc(w)),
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
    let show_patterns = view.action == Action::Update && view.rows.len() > 3;
    let (patterns, too_many) = if show_patterns { patterns(view, &row_flags, &|r, c| flagged_cells.contains(&(r, c))) } else { (Vec::new(), None) };
    let chosen = cx.asked.pattern.as_deref().and_then(|p| patterns.iter().find(|x| x.id == p));
    let filtered: Vec<usize> = match chosen {
        Some(p) => p.rows.clone(),
        None => (0..view.rows.len()).collect(),
    };
    let pages = filtered.len().div_ceil(ROWS_PAGE).max(1);
    let page = cx.asked.page.clamp(1, pages);
    let shown: Vec<usize> = filtered.iter().skip((page - 1) * ROWS_PAGE).take(ROWS_PAGE).copied().collect();
    let default_view = match view.action {
        Action::Update if view.rows.len() > 3 => View::Table,
        Action::Update => View::Cards,
        _ if view.columns.len() <= 12 => View::Table,
        _ => View::Cards,
    };
    let rows_view = cx.asked.view.unwrap_or(default_view);
    let pattern_param = chosen.map(|p| p.id.as_str());

    // Where a flag's cell is: on this page, or on another one.
    let shown_set: std::collections::HashSet<usize> = shown.iter().copied().collect();
    let cell_href = |row: usize, col: usize| {
        if shown_set.contains(&row) {
            format!("#c-{row}-{col}")
        } else {
            let page_of = row / ROWS_PAGE + 1;
            here.href(cx.asked.mode, cx.asked.view, page_of, None, &format!("#c-{row}-{col}"))
        }
    };

    let mut sheet = String::new();
    // The facts row, and the way to the decision or the stamp.
    let top_right = match view.status {
        Status::Pending => "<a class=\"to\" href=\"#decide-h\">Go to the decision</a>".to_string(),
        Status::Applied => {
            let at = applied_at(view).map(|a| clock(a, cx.now_ms)).unwrap_or_default();
            let tx = view.receipt.as_ref().and_then(|r| r.execution.as_ref()).map(|e| format!(" · tx {}", e.transaction_id)).unwrap_or_default();
            format!(
                "<p class=\"stamp\" data-status=\"applied\"><span class=\"st1\"><span class=\"g\" aria-hidden=\"true\">\u{2713}</span> Applied</span><span class=\"st2\">{}</span></p>",
                esc(&format!("{at}{tx}"))
            )
        }
        _ => String::new(),
    };
    sheet.push_str(&format!(
        "<div class=\"s-top\"><dl class=\"lg facts\"><dt>Database</dt><dd>{}</dd><dt>Change</dt><dd><code>{}</code></dd></dl>{top_right}</div>",
        database_words(&view.database_identity.database, &view.database_host, &view.database_port),
        esc(&short(&view.change_id))
    ));
    sheet.push_str(&format!(
        "<h1 class=\"sentence action\" data-action=\"{}\" id=\"sentence\" tabindex=\"-1\">{}</h1>",
        view.action.as_str(),
        sentence(view)
    ));
    let (schema, name) = &view.table_parts;
    let table_notes = format!("{}{}", name_notes(schema), name_notes(name));
    if !table_notes.is_empty() {
        sheet.push_str(&format!("<p class=\"flagline\">{table_notes}</p>"));
    }
    sheet.push_str(&undo_of(view, root));
    sheet.push_str(&status_line(view, cx.now_ms));
    if let Some((e, crate::sheet::ErrorAt::Top)) = &cx.error {
        sheet.push_str(&format!("<p class=\"err\" role=\"alert\">{}</p>", esc(e)));
    }
    sheet.push_str(&band(view, cx));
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
        let mut look = format!(
            "<section class=\"ssec\" id=\"look\" aria-labelledby=\"look-h\"><div class=\"sh\"><h2 id=\"look-h\" tabindex=\"-1\">{}Look at these first</h2>",
            number(1)
        );
        if n == 0 {
            let cells: usize = view.rows.iter().map(|r| r.changed.len()).sum();
            look.push_str(&format!(
                "</div><div class=\"sbody\"><p>Nothing on this change is flagged.</p><p class=\"help\">Checked: the agent's reason and {}, for characters that do not show and for words that mix alphabets; each stored value against what the agent asked.</p></div></section>",
                plural(cells, "changed cell", "changed cells")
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
    let rows_title = match (view.status, view.action) {
        (Status::Unknown, _) => "What was to be written",
        (_, Action::Insert) => "New rows",
        (_, Action::Delete) => "Rows to delete",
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
    let mut rows = format!(
        "<section class=\"ssec rows\" id=\"rows\" aria-labelledby=\"rows-h\"><div class=\"sh\"><h2 id=\"rows-h\" tabindex=\"-1\">{}{rows_title}</h2><span class=\"meta\">{}</span></div><div class=\"sbody\">",
        number(2),
        plural(view.rows.len(), "row", "rows")
    );
    if show_patterns {
        let listed = match too_many {
            None => format!("{}, {}", plural(patterns.len(), "pattern", "patterns"), plural(view.rows.len(), "row", "rows")),
            Some(d) => format!("{d} different patterns, too many to list. Grouped per column instead."),
        };
        rows.push_str(&format!(
            "<div class=\"patterns\"><h3 class=\"sub-h\">Patterns <span class=\"meta\">{listed}</span></h3><p class=\"help\">Open a pattern to read its rows. The rows are what you approve.</p><ol class=\"pat\">"
        ));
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
            let flag = if p.flags > 0 { format!("<span class=\"pf\"><span class=\"fw\">Flagged</span>{}</span>", plural(p.flags, "flag", "flags")) } else { String::new() };
            rows.push_str(&format!(
                "<li data-pattern=\"{id}\" data-rows=\"{n}\"{flagged}><a href=\"{href}\"{cur}><span class=\"tr\">{tr}</span><span class=\"cnt\">{count}</span><span class=\"go\" aria-hidden=\"true\">→</span>{flag}</a></li>",
                id = p.id,
                n = p.rows.len(),
                flagged = if p.flags > 0 { " data-flagged=\"true\"" } else { "" },
                href = here.href(cx.asked.mode, cx.asked.view, 1, Some(&p.id), "#rows-h"),
                cur = if current { " aria-current=\"true\"" } else { "" },
                tr = transition(view, &p.cells, p.column.is_some()),
            ));
        }
        rows.push_str("</ol>");
        let mut hidden_per_column: Vec<(usize, usize)> = hidden_per_column.into_iter().collect();
        hidden_per_column.sort_unstable();
        for (col, hidden) in hidden_per_column {
            rows.push_str(&format!(
                "<p class=\"help\">{} has {} more; read them in the rows.</p>",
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
            transition(view, &p.cells, p.column.is_some()),
            here.href(cx.asked.mode, cx.asked.view, 1, None, "#rows-h"),
            view.rows.len()
        ));
    }
    let renderer = Rows { view, shown: shown.clone(), kinds: &kinds, column_index: view.columns.iter().enumerate().map(|(i, c)| (c.0.as_str(), i)).collect() };
    rows.push_str(&format!(
        "<nav class=\"tabs\" aria-label=\"Show the rows as\">{}{}</nav>{}",
        tab(View::Cards, "Cards"),
        tab(View::Table, "Table"),
        if rows_view == View::Table { renderer.table() } else { renderer.cards() }
    ));
    if view.rows.iter().any(|r| r.changed.iter().any(|c| c.filled == Some("sequence"))) {
        rows.push_str("<p class=\"help note after-rows\" data-sequence=\"true\">Previewing this insert took numbers from the table's own sequence, as any rolled-back insert in Postgres does; Postgres does not give them back. Nothing was written to the table before approval.</p>");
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
    if pending && let Some(at) = cx.waiting.iter().position(|w| w == &view.change_id) {
        let link = |i: usize, label: &str| format!("<a href=\"{}changes/{}\">{label}</a>", esc(root), esc(&cx.waiting[i]));
        let mut parts = vec![format!("Waiting {} of {}", at + 1, cx.waiting.len())];
        if at > 0 {
            parts.push(link(at - 1, "Previous change"));
        }
        if at + 1 < cx.waiting.len() {
            parts.push(link(at + 1, "Next change"));
        }
        crumb.push_str(&format!("<span>{}</span>", parts.join(" <span class=\"dot\" aria-hidden=\"true\">·</span> ")));
    }
    crumb.push_str("</nav>");
    let main = format!("<div class=\"page\">{crumb}<article class=\"sheet\">{sheet}</article></div>");
    let title = format!(
        "{} {} to {}, {}",
        if view.kind == "undo" { "Undo" } else { "Change" },
        short(&view.change_id),
        view.table,
        status_word(view.status)
    );
    document(&title, Some(cx.shell), &main)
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
    out.push_str(&format!(
        "<nav class=\"tabs\" aria-label=\"Approve or reject\"><a href=\"{}\"{}>Approve</a><a href=\"{}\"{}>Reject</a></nav>",
        here.mode(Mode::Approve),
        current(Mode::Approve),
        here.mode(Mode::Reject),
        current(Mode::Reject)
    ));
    let Some(mode) = mode else {
        out.push_str("</section>");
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
                "<p class=\"d-sent\">{sentence}</p><form class=\"dform\" method=\"post\" action=\"{action}\" role=\"group\" aria-labelledby=\"decide-h\">{hidden}{passphrase}{err}<button class=\"btn primary approve\" type=\"submit\"><span>{button}</span></button></form><details class=\"how\"><summary class=\"disc\"><span class=\"dbox\" aria-hidden=\"true\"></span>How this approval is checked</summary><div class=\"disc-body\"><p>Anyone who has the passphrase can approve a change, a script included. Keep it from the agent.</p></div></details>"
            ));
        }
        Mode::Reject => {
            out.push_str(&format!(
                "<p class=\"d-sent\">Rejecting writes nothing to the database. The agent sees that you rejected it, and your message.</p><form class=\"dform\" method=\"post\" action=\"{action}\" role=\"group\" aria-labelledby=\"decide-h\">{hidden}<label class=\"lab\" for=\"message\">Message to the agent <span class=\"opt\">(optional)</span></label><input class=\"field msg\" type=\"text\" id=\"message\" name=\"message\" maxlength=\"{}\" autocomplete=\"off\" value=\"{}\">{passphrase}{err}<button class=\"btn primary\" type=\"submit\"><span>Reject</span></button></form>",
                crate::service::MESSAGE_MAX_CHARS,
                esc(&cx.message)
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
        let html = render(&change, Asked::default(), None);
        assert!(html.contains("<tr data-col=\"v_length\" data-kind=\"database\">"), "{html}");
        assert!(html.contains("Not asked: changed by the database."));
        assert!(html.contains("<li data-flag=\"database\">"));
        for gone in ["Accept unseen effects", "acknowledged", "data-covers", "data-unlogged", "automatic", "data-written", "write time", "Stored as asked", "Approve and apply"] {
            assert!(!html.contains(gone), "{gone}");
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
        assert!(html.contains("data-sequence=\"true\""));
        assert!(html.contains("><span>Approve: insert 1 row</span></button>"));
        assert!(!html.contains("class=\"before\""));
        let table = render(&change, Asked::default(), None);
        assert!(table.contains("<table class=\"dt ins\" aria-labelledby=\"rows-h\">"), "an insert of up to 12 columns is a table");
        assert!(table.contains("<th scope=\"row\" class=\"k\"><span class=\"pm\" aria-hidden=\"true\">+</span><span class=\"vh\">New row: </span><span id=\"c-0-0\" tabindex=\"-1\"><code>7</code></span></th>"));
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
        assert!(html.contains("value=\"kept\""), "the message is kept");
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
