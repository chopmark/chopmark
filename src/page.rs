// The review page: plain HTML and CSS, no script, no external assets.
// Every value placed in the markup goes through `esc`, which escapes
// & < > " and '. Database values are never trusted.

use crate::model::{Action, Key, Status};
use crate::store::ChangeSummary;
use crate::pg::Cell;
use crate::view::{CellView, ChangeView, RowView};
use std::sync::OnceLock;

pub fn esc(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for c in value.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            c => out.push(c),
        }
    }
    out
}

pub const CSS: &str = r#"
:root{
 color-scheme:light dark;
 --ink:#201922;--paper:#F6F1E8;--accent:#C44129;--secondary:#756873;--applied:#296448;
 --tint:#EAE5DD;--rule:#D8D1C7;--rule-strong:#201922;
 --ground:var(--paper);--text:var(--ink);--muted:var(--secondary);--focus:var(--ink);--edge:var(--rule);
 --sans:ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;
 --mono:ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;
 --s1:4px;--s2:8px;--s3:12px;--s4:16px;--s5:24px;--s6:32px;--s7:48px;--s8:64px;
}
@media (prefers-color-scheme:dark){:root{--ground:var(--ink);--text:var(--paper);--muted:#B6B0AD;--focus:var(--paper);--edge:#4A3F49}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--ground);color:var(--text);font:400 16px/24px var(--sans);font-variant-numeric:tabular-nums}
main{max-width:1120px;margin:0 auto;padding:var(--s4) var(--s4) var(--s8)}
h1,h2,h3{font-weight:600;letter-spacing:-0.025em;margin:0}
h1{font-size:24px;line-height:32px}
h2{font-size:18px;line-height:28px}
h3{font-size:16px;line-height:24px}
a{color:inherit;text-decoration-thickness:1px;text-underline-offset:3px}
:focus-visible{outline:2px solid var(--focus);outline-offset:3px}
.top{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:var(--s2) var(--s4);font-size:14px;line-height:20px;color:var(--muted);padding:var(--s2) 0 var(--s4)}
.top a{display:inline-flex;align-items:center;min-height:44px;color:var(--text);font-weight:600;letter-spacing:-0.025em}
/* The sheet: paper, in light and dark alike. */
.sheet{--focus:var(--ink);--muted:var(--secondary);background:var(--paper);color:var(--ink);border:1px solid var(--edge);border-radius:8px;padding:var(--s5) var(--s4)}
.sheet>*+*{margin-top:var(--s4)}
.sheet>section{margin-top:var(--s6);padding-top:var(--s5);border-top:1px solid var(--rule)}
.reason{font-size:18px;line-height:28px;padding-left:var(--s3);border-left:2px solid var(--ink)}
.action{font-size:18px;line-height:28px;font-weight:600;margin:0 0 var(--s3)}
.meta{color:var(--muted);font-size:14px;line-height:20px}
/* Status: a word in a shape of its own, never colour alone. */
.status{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s2) var(--s3);font-size:14px;line-height:20px}
.badge{display:inline-flex;align-items:center;min-height:28px;padding:0 var(--s3);border:2px solid var(--ink);border-radius:4px;font-weight:600;letter-spacing:-0.01em;white-space:nowrap;color:var(--ink)}
.badge-pending{background:transparent}
.badge-approved{border-style:dotted}
.badge-applied{background:var(--applied);border-color:var(--applied);color:var(--paper)}
.badge-applied::before{content:"\2713\00a0"}
.badge-unknown{background:var(--ink);color:var(--paper)}
.badge-unknown::before{content:"?\00a0"}
.badge-not-applied{border-style:double;border-width:4px}
.badge-not-applied::before{content:"\00d7\00a0"}
.badge-stale{border-style:dashed}
.badge-rejected{background:var(--secondary);border-color:var(--secondary);color:var(--paper)}
dl.facts{display:grid;grid-template-columns:1fr;gap:0;margin:0;font-size:14px;line-height:20px}
dl.facts dt{color:var(--muted);margin-top:var(--s3)}
dl.facts dd{margin:0;min-width:0;overflow-wrap:anywhere}
.warning,.error{border:2px solid var(--ink);border-radius:8px;padding:var(--s3) var(--s4);background:var(--tint);color:var(--ink)}
.error{font-weight:600}
.row h2{margin-bottom:var(--s3);overflow-wrap:anywhere}
h2 code{font-size:0.875em;line-height:inherit}
table{width:100%;border-collapse:collapse;table-layout:fixed;border-radius:0}
th,td{text-align:left;vertical-align:top;padding:var(--s3) var(--s4);border-bottom:1px solid var(--rule);min-width:0;overflow-wrap:anywhere}
/* Every cell carries its own label, so the header row is for screen readers only. */
table.cells thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
table.cells{border-top:2px solid var(--ink)}
th.col,td.col{width:22%;padding-left:0}
td.col{font-weight:600;font-size:14px;line-height:20px}
tr[data-kind] td.col{border-left:0}
/* Every changed cell says which side it is. */
td.before::before,td.after::before{display:block;font:600 12px/16px var(--sans);letter-spacing:0;color:var(--muted);margin-bottom:var(--s1)}
td.before::before{content:"Before"}
td.after::before{content:"After"}
.name,[data-undo]{white-space:pre-wrap;overflow-wrap:anywhere}
code{font:400 14px/20px var(--mono);white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;background:var(--tint);border-radius:0;padding:0 var(--s1);color:var(--ink)}
td.after code{box-shadow:inset 0 -2px 0 var(--ink)}
code.null,code.empty,table code.null,table code.empty{background:none;box-shadow:none;padding:0}
code.null::before{content:"null";font-style:italic;color:var(--muted)}
code.empty::before{content:"(empty text)";font-family:var(--sans);font-style:italic;color:var(--muted)}
.type{display:block;font:400 12px/16px var(--mono);color:var(--muted);margin-top:var(--s1)}
.note{display:block;font-size:12px;line-height:16px;color:var(--muted);margin-top:var(--s2)}
.flag{color:var(--ink);font-weight:600;border-left:2px solid var(--ink);padding-left:var(--s2)}
details{margin-top:var(--s3)}
summary{display:flex;align-items:center;gap:var(--s2);min-height:44px;cursor:pointer;font-size:14px;line-height:20px;font-weight:600;list-style:none}
summary::-webkit-details-marker{display:none}
summary::before{content:"+";display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border:2px solid var(--ink);border-radius:4px;font:600 14px/1 var(--mono)}
details[open]>summary::before{content:"\2212"}
form.decide{margin-top:var(--s7);padding-top:var(--s5);border-top:2px solid var(--ink)}
form.decide>*+*{margin-top:var(--s3)}
label{display:block;font-weight:600}
input[type=password]{display:block;width:100%;max-width:420px;min-height:44px;font:inherit;padding:var(--s2) var(--s3);border:2px solid var(--ink);border-radius:4px;background:var(--paper);color:var(--ink)}
.actions{display:flex;flex-wrap:wrap;gap:var(--s3);margin-top:var(--s4)}
button{min-height:44px;padding:0 var(--s5);font:600 16px/24px var(--sans);border-radius:4px;border:2px solid var(--ink);background:transparent;color:var(--ink);cursor:pointer}
button.approve{background:var(--accent);border-color:var(--accent);color:var(--paper)}
ul.plain{list-style:none;padding:0;margin:0}
ul.plain li{border-bottom:1px solid var(--rule);padding:var(--s3) 0}
ul.plain li>a{display:inline-flex;align-items:center;min-height:44px;font-weight:600}
ul.plain .meta{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s2);margin-top:var(--s1)}
ul.plain .badge{min-height:24px;font-size:12px;line-height:16px;padding:0 var(--s2)}
.receipt dl.facts{margin-top:var(--s2)}
.receipt h3{margin-top:var(--s5)}
@media (max-width:599px){
 table.cells,table.cells tbody,table.cells tr,table.cells td{display:block;width:auto}
 table.cells{border-top-width:1px}
 table.cells tr{border-bottom:1px solid var(--rule);padding:var(--s3) 0}
 table.cells td{border:none;padding:var(--s1) 0}
 table.cells td.col{padding-bottom:var(--s2)}
}
@media (min-width:600px){
 main{padding:var(--s5) var(--s5) var(--s8)}
 .sheet{padding:var(--s6)}
 dl.facts{grid-template-columns:max-content 1fr;gap:var(--s2) var(--s5)}
 dl.facts dt{margin-top:0}
}
@media (min-width:900px){
 h1{font-size:32px;line-height:40px}
 h2{font-size:24px;line-height:32px}
 .sheet{padding:var(--s7)}
 .sheet>section{margin-top:var(--s7)}
}
"#;

/// The base64 SHA-256 of the stylesheet, for the Content-Security-Policy header.
pub fn css_hash() -> &'static str {
    static HASH: OnceLock<String> = OnceLock::new();
    HASH.get_or_init(|| crate::util::base64_std(&crate::util::sha256(CSS.as_bytes())))
}

/// The page: the top line on the ground, then everything else on one paper sheet.
fn page(title: &str, top: &str, body: &str) -> String {
    format!(
        "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><meta name=\"referrer\" content=\"strict-origin\"><title>{}</title><style>{CSS}</style></head><body><main>{top}<div class=\"sheet\">{body}</div></main></body></html>",
        esc(title)
    )
}

/// `root` is the way from the page's own address to the index of changes, as a
/// relative link, so that a page never spells out its private path.
fn top(database: &str, root: &str) -> String {
    format!("<div class=\"top\"><a href=\"{}\">Chopmark: changes</a><span>{}</span></div>", esc(root), esc(database))
}

/// A cell's text. Null and empty text are shown differently; the text itself is exact.
pub fn cell_markup(value: &Cell) -> String {
    match value {
        None => "<code class=\"null\" data-null=\"true\"></code>".into(),
        Some(t) if t.is_empty() => "<code class=\"empty\" data-text=\"\"></code>".into(),
        Some(t) => {
            let mut out = format!("<code data-text=\"\">{}</code>", esc(t));
            let hidden = unseen_characters(t);
            if !hidden.is_empty() {
                let names: Vec<String> = hidden.iter().map(|c| format!("U+{:04X}", *c as u32)).collect();
                out.push_str(&format!(
                    "<span class=\"note flag\" data-unseen=\"{}\">This text holds characters that do not show, or look like others: {}.</span>",
                    names.join(" "),
                    names.join(", ")
                ));
            }
            let mixed = mixed_alphabet_letters(t);
            if !mixed.is_empty() {
                let names: Vec<String> = mixed.iter().map(|c| format!("U+{:04X}", *c as u32)).collect();
                out.push_str(&format!(
                    "<span class=\"note flag\" data-mixed=\"{}\">This text has a word that mixes letters from two alphabets (Latin with Cyrillic or Greek): {}.</span>",
                    names.join(" "),
                    names.join(", ")
                ));
            }
            out
        }
    }
}

/// When two texts differ only in white space at their start or end, a note that says so
/// (design section 23.16, S6): the page shows them alike. Texts that differ in look-alike
/// or differently composed characters are not compared here.
pub fn edge_space_note(before: &Cell, after: &Cell) -> String {
    let (Some(b), Some(a)) = (before, after) else { return String::new() };
    if a == b || a.trim() != b.trim() {
        return String::new();
    }
    let edge = |t: &str| (t.len() - t.trim_start().len(), t.len() - t.trim_end().len());
    let ((bs, be), (as_, ae)) = (edge(b), edge(a));
    let mut parts = Vec::new();
    if bs != as_ {
        parts.push("at the start");
    }
    if be != ae {
        parts.push("at the end");
    }
    format!(
        "<span class=\"note flag\" data-space=\"edge\">Before and after differ only in white space {}: the change adds or removes spaces, tabs or line breaks there.</span>",
        parts.join(" and ")
    )
}

/// A name, already as Chopmark shows it, in one element that keeps its spaces as they
/// are, as a value's does: two names that differ only in the number of spaces never look
/// the same (design section 23.17, T7).
pub fn shown_markup(shown: &str) -> String {
    format!("<span class=\"name\">{}</span>", esc(shown))
}

/// A schema, table or column name as the page shows it (design section 23.16, S5): quoted
/// unless it is a plain lower-case identifier, and flagged, as a value is, when it holds
/// characters that do not show or a word that mixes alphabets.
pub fn name_markup(name: &str) -> String {
    let mut out = shown_markup(&crate::sql::shown_name(name));
    let hidden = name_unseen(name);
    if !hidden.is_empty() {
        let names: Vec<String> = hidden.iter().map(|c| format!("U+{:04X}", *c as u32)).collect();
        out.push_str(&format!(
            "<span class=\"note flag\" data-unseen=\"{}\">This name holds characters that do not show: {}.</span>",
            names.join(" "),
            names.join(", ")
        ));
    }
    let mixed = mixed_alphabet_letters(name);
    if !mixed.is_empty() {
        let names: Vec<String> = mixed.iter().map(|c| format!("U+{:04X}", *c as u32)).collect();
        out.push_str(&format!(
            "<span class=\"note flag\" data-mixed=\"{}\">This name has a word that mixes letters from two alphabets: {}.</span>",
            names.join(" "),
            names.join(", ")
        ));
    }
    out
}

/// The characters of a name that do not show (design section 23.16, S5): those a value is
/// flagged for, and a space or other white space at either end of the name.
pub fn name_unseen(name: &str) -> Vec<char> {
    let mut out = unseen_characters(name);
    for c in name.chars().take_while(|c| c.is_whitespace()).chain(name.chars().rev().take_while(|c| c.is_whitespace())) {
        if !out.contains(&c) {
            out.push(c);
        }
    }
    out
}

/// The code points of `name_unseen`, as U+XXXX, for the agent.
pub fn name_unseen_codes(name: &str) -> Vec<String> {
    name_unseen(name).iter().map(|c| format!("U+{:04X}", *c as u32)).collect()
}

/// Whether a code point is in one of the generated tables (sorted, inclusive ranges).
fn in_table(table: &[(u32, u32)], c: char) -> bool {
    let u = c as u32;
    table
        .binary_search_by(|&(a, b)| {
            if b < u {
                std::cmp::Ordering::Less
            } else if a > u {
                std::cmp::Ordering::Greater
            } else {
                std::cmp::Ordering::Equal
            }
        })
        .is_ok()
}

/// Characters a person cannot see on the page, or would take for others, from
/// Unicode's own data (design section 22.7, `unicode_tables.rs`): every
/// Default_Ignorable code point; every control and format character; line and
/// paragraph separators and every space but the plain one; private use; and the
/// blank symbols U+2800 and U+3164. Tab and line feed show as themselves on the page
/// and are not listed.
pub fn unseen_characters(text: &str) -> Vec<char> {
    let mut out: Vec<char> = Vec::new();
    for c in text.chars() {
        if c != '\t' && c != '\n' && in_table(crate::unicode_tables::UNSEEN, c) && !out.contains(&c) {
            out.push(c);
        }
    }
    out
}

/// The Cyrillic and Greek letters of every word (a run of letters and marks) that also
/// holds a Latin letter (design section 22.7). A word wholly in one alphabet is not
/// listed, even when it looks like a Latin word.
pub fn mixed_alphabet_letters(text: &str) -> Vec<char> {
    use crate::unicode_tables::{CYRILLIC, GREEK, LATIN, WORD};
    let mut out: Vec<char> = Vec::new();
    let mut word: Vec<char> = Vec::new();
    let finish = |word: &mut Vec<char>, out: &mut Vec<char>| {
        if word.iter().any(|c| in_table(LATIN, *c)) {
            for c in word.iter().filter(|c| in_table(CYRILLIC, **c) || in_table(GREEK, **c)) {
                if !out.contains(c) {
                    out.push(*c);
                }
            }
        }
        word.clear();
    };
    for c in text.chars() {
        if in_table(WORD, c) {
            word.push(c);
        } else {
            finish(&mut word, &mut out);
        }
    }
    finish(&mut word, &mut out);
    out
}

/// The status as a word, shown in a shape of its own, and a sentence.
fn status_words(status: Status) -> (&'static str, &'static str) {
    match status {
        Status::Pending => ("Pending", "Waiting for a person to review it."),
        Status::Approved => ("Approved", "Applying now."),
        Status::Applied => ("Applied", "Written to the database."),
        Status::Rejected => ("Rejected", "A person rejected it."),
        Status::Stale => ("Stale", "The rows or the table changed since the review."),
        Status::NotApplied => ("Not applied", "Nothing was written."),
        Status::Unknown => ("Unknown", "The reply to COMMIT was lost. Chopmark is finding out whether it committed."),
    }
}

fn badge(status: Status) -> String {
    format!("<span class=\"badge badge-{}\">{}</span>", status.as_str().replacen(' ', "-", 1), status_words(status).0)
}

fn status_line(view: &ChangeView) -> String {
    let s = view.status.as_str();
    let (_, sentence) = status_words(view.status);
    let mut out = format!(
        "<p class=\"status status-{}\" data-status=\"{}\">{}<span>{}</span></p>\n",
        esc(&s.replacen(' ', "-", 1)),
        esc(s),
        badge(view.status),
        esc(sentence)
    );
    let (word, _) = status_words(view.status);
    if let Some(reason) = &view.status_reason
        && view.status != Status::Pending
        && reason != sentence
        && reason.trim_end_matches('.') != word
        && !reason.is_empty()
    {
        out.push_str(&format!("<p class=\"meta\">{}</p>", esc(reason)));
    }
    out
}

fn key_markup(key: &Key) -> String {
    key.0
        .iter()
        .enumerate()
        .map(|(i, (column, value))| format!("{}{} = {}", if i > 0 { ", " } else { "" }, shown_markup(column), cell_markup(&Some(value.clone()))))
        .collect()
}

/// The note on a cell of a new row: asked, stored differently, or filled by the database,
/// and how (design section 23, D8 and A9).
fn inserted_row(cell: &CellView) -> String {
    let note = match (cell.kind, cell.filled) {
        ("asked-differs", _) => format!(
            "<span class=\"note flag\" data-asked=\"true\">Asked for {}; the database stored the text above.</span>",
            cell_markup(&cell.asked.clone().flatten())
        ),
        ("database", Some(how)) => {
            let said = match how {
                "default" => "Not asked: the column's default.",
                "time" => "Not asked: the database set it when the change was proposed. Approving stores this same text, not the time of approval.",
                "uuid" => "Not asked: a random uuid the database made when the change was proposed. Approving stores this same value.",
                "sequence" => "Not asked: the next number of the column's own sequence, taken when the change was proposed. Approving stores this same number.",
                "generated" => "Not asked: computed by the database (a generated column).",
                _ => "Not asked: the column has no default, so it is null.",
            };
            let mut out = format!("<span class=\"note flag\" data-filled=\"{}\">{}</span>", esc(how), esc(said));
            // A date or time without a zone, filled in UTC (design section 23.16, S7).
            if let Some(warning) = &cell.utc {
                out.push_str("<span class=\"note\" data-utc=\"true\">The time is in UTC: the column has no time zone.</span>");
                if let Some(w) = warning {
                    out.push_str(&format!("<span class=\"note flag\" data-zone=\"warning\">{}.</span>", esc(w)));
                }
            }
            out
        }
        _ => "<span class=\"note\">Stored as asked.</span>".into(),
    };
    format!(
        "<tr data-col=\"{raw}\" data-kind=\"{kind}\">\n<td class=\"col\">{col}<span class=\"type\">{ty}</span></td>\n<td class=\"after\" data-label=\"After\">{after}{note}</td>\n</tr>",
        raw = esc(&cell.name),
        col = name_markup(&cell.name),
        kind = esc(cell.kind),
        ty = esc(&cell.type_name),
        after = cell_markup(&cell.after.clone().flatten()),
    )
}

/// A cell of a row to delete: its text before, which the delete removes.
fn deleted_row(cell: &CellView) -> String {
    format!(
        "<tr data-col=\"{raw}\" data-kind=\"deleted\">\n<td class=\"col\">{col}<span class=\"type\">{ty}</span></td>\n<td class=\"before\" data-label=\"Before\">{before}</td>\n</tr>",
        raw = esc(&cell.name),
        col = name_markup(&cell.name),
        ty = esc(&cell.type_name),
        before = cell_markup(&cell.before.clone().flatten()),
    )
}

fn changed_row(cell: &CellView) -> String {
    let note = match cell.kind {
        "asked-differs" => format!(
            "<span class=\"note flag\" data-asked=\"true\">Asked for {}; the database stored the text above.</span>",
            cell_markup(&cell.asked.clone().flatten())
        ),
        "database" => "<span class=\"note flag\">Not asked: changed by the database.</span>".into(),
        _ => "<span class=\"note\">Stored as asked.</span>".into(),
    };
    let note = format!("{note}{}", edge_space_note(&cell.before.clone().flatten(), &cell.after.clone().flatten()));
    format!(
        "<tr data-col=\"{raw}\" data-kind=\"{kind}\">\n<td class=\"col\">{col}<span class=\"type\">{ty}</span></td>\n<td class=\"before\" data-label=\"Before\">{before}</td>\n<td class=\"after\" data-label=\"After\">{after}{note}</td>\n</tr>",
        raw = esc(&cell.name),
        col = name_markup(&cell.name),
        kind = esc(cell.kind),
        ty = esc(&cell.type_name),
        before = cell_markup(&cell.before.clone().flatten()),
        after = cell_markup(&cell.after.clone().flatten()),
    )
}

fn untouched_row(cell: &CellView) -> String {
    format!(
        "<tr data-col=\"{raw}\" data-kind=\"unchanged\"><td class=\"col\">{col}<span class=\"type\">{ty}</span></td><td class=\"value\" data-label=\"Value\">{value}</td></tr>",
        raw = esc(&cell.name),
        col = name_markup(&cell.name),
        ty = esc(&cell.type_name),
        value = cell_markup(&cell.before.clone().flatten())
    )
}

fn row_section(row: &RowView, index: usize, action: Action) -> String {
    match action {
        Action::Insert => {
            return format!(
                "<section class=\"row\" data-row=\"{index}\" data-action=\"insert\">\n<h2>New row: {}</h2>\n<table class=\"cells inserted\"><thead><tr><th class=\"col\">Column</th><th>After</th></tr></thead><tbody>\n{}\n</tbody></table>\n</section>",
                key_markup(&row.key),
                row.changed.iter().map(inserted_row).collect::<String>()
            );
        }
        Action::Delete => {
            return format!(
                "<section class=\"row\" data-row=\"{index}\" data-action=\"delete\">\n<h2>Row to delete: {}</h2>\n<table class=\"cells deleted\"><thead><tr><th class=\"col\">Column</th><th>Before</th></tr></thead><tbody>\n{}\n</tbody></table>\n</section>",
                key_markup(&row.key),
                row.changed.iter().map(deleted_row).collect::<String>()
            );
        }
        Action::Update => {}
    }
    let changed: String = row.changed.iter().map(changed_row).collect();
    let untouched = if row.untouched.is_empty() {
        String::new()
    } else {
        let n = row.untouched.len();
        format!(
            "<details><summary>{n} untouched {}</summary>\n<table class=\"cells untouched\"><thead><tr><th class=\"col\">Column</th><th>Value</th></tr></thead><tbody>{}</tbody></table></details>",
            if n == 1 { "cell" } else { "cells" },
            row.untouched.iter().map(untouched_row).collect::<String>()
        )
    };
    format!(
        "<section class=\"row\" data-row=\"{index}\">\n<h2>Row {}</h2>\n<table class=\"cells changed\"><thead><tr><th class=\"col\">Column</th><th>Before</th><th>After</th></tr></thead><tbody>\n{changed}\n</tbody></table>\n{untouched}\n</section>",
        key_markup(&row.key)
    )
}

fn receipt_markup(view: &ChangeView) -> String {
    let Some(receipt) = &view.receipt else { return String::new() };
    let authorisation = match &receipt.authorisation {
        Some(a) => format!(
            "<h3>Authorisation</h3><dl class=\"facts\">\n<dt>Approver</dt><dd>{}</dd>\n<dt>Method</dt><dd>{}</dd>\n<dt>Digest</dt><dd><code>{}</code></dd>\n<dt>Approved at</dt><dd>{}</dd>\n<dt>Note</dt><dd>{}</dd></dl>",
            esc(&a.approver),
            esc(&a.method),
            esc(&a.digest),
            esc(&a.approved_at),
            esc(&a.note)
        ),
        None => String::new(),
    };
    let execution = match &receipt.execution {
        Some(e) => format!(
            "<h3>Execution</h3><dl class=\"facts\">\n<dt>Outcome</dt><dd>{}</dd>\n<dt>Transaction id</dt><dd><code>{}</code></dd>\n<dt>Transaction time</dt><dd>{}</dd>\n<dt>Learned from</dt><dd>{}</dd>\n<dt>Rows read back</dt><dd>{}</dd></dl>",
            esc(&e.outcome),
            esc(&e.transaction_id),
            esc(&e.transaction_time),
            esc(&e.learned_from),
            e.row_digests.iter().map(|r| format!("<div>{}: <code>{}</code></div>", key_markup(&r.key), esc(&r.digest))).collect::<String>()
        ),
        None => "<h3>Execution</h3><p class=\"meta\">No execution record: the change did not commit, or its outcome is not yet known.</p>".into(),
    };
    format!("<section class=\"receipt\"><h2>Receipt</h2>\n{authorisation}\n{execution}\n</section>")
}

/// "This change deletes 3 rows from public.customers." (design section 23, D8), and the
/// approve button's words, "Approve and apply: delete 3 rows".
fn action_words(view: &ChangeView) -> (String, String) {
    let n = view.counts.rows;
    let rows = if n == 1 { "row" } else { "rows" };
    let this = if view.kind == "undo" { "This undo" } else { "This change" };
    let table = &view.table;
    let (sentence, verb) = match view.action {
        Action::Update => (format!("{this} updates {n} {rows} of {table}."), "update"),
        Action::Insert => (format!("{this} inserts {n} {rows} into {table}."), "insert"),
        Action::Delete => (format!("{this} deletes {n} {rows} from {table}."), "delete"),
    };
    (sentence, format!("Approve and apply: {verb} {n} {rows}"))
}

/// The heading of a change page. An undo says what it undoes and on which table (design
/// section 23.16, S8).
fn heading(view: &ChangeView) -> String {
    let table = shown_markup(&view.table);
    match (&view.undo_of, view.kind == "undo") {
        (Some(of), true) => {
            let short: String = of.chars().take(8).collect();
            let of = esc(&short);
            match view.action {
                Action::Update => format!("Undo of change {of}: puts back the values it changed in {table}"),
                Action::Delete => format!("Undo of change {of}: deletes the rows it inserted into {table}"),
                Action::Insert => format!("Undo of change {of}: puts back the rows it deleted from {table}"),
            }
        }
        _ => format!("Change to {table}"),
    }
}

/// The flags of a table's schema and name when they hold characters that do not show
/// (design section 23.16, S5).
fn table_flags(view: &ChangeView) -> String {
    let (schema, name) = &view.table_parts;
    let mut hidden = name_unseen(schema);
    hidden.extend(name_unseen(name).into_iter().filter(|c| !name_unseen(schema).contains(c)).collect::<Vec<_>>());
    if hidden.is_empty() {
        return String::new();
    }
    let names: Vec<String> = hidden.iter().map(|c| format!("U+{:04X}", *c as u32)).collect();
    format!("<span class=\"note flag\" data-unseen=\"{}\">This name holds characters that do not show: {}.</span>", names.join(" "), names.join(", "))
}

pub fn change_page(view: &ChangeView, csrf: &str, error: Option<&str>, root: &str) -> String {
    let (sentence, button) = action_words(view);
    // The table's name in it keeps its spaces (design section 23.17, T7).
    let sentence_markup = match sentence.rfind(view.table.as_str()) {
        Some(at) => format!("{}{}{}", esc(&sentence[..at]), shown_markup(&view.table), esc(&sentence[at + view.table.len()..])),
        None => esc(&sentence),
    };
    // The action, in words, before anything else (design section 23, D8).
    let mut body = format!(
        "<p class=\"action\" data-action=\"{}\">{}</p>\n<h1>{}</h1>{}\n{}\n<p class=\"reason\">{}</p>\n",
        view.action.as_str(),
        sentence_markup,
        heading(view),
        table_flags(view),
        status_line(view),
        esc(&view.reason)
    );
    if let Some(e) = error {
        body.push_str(&format!("<p class=\"error\" role=\"alert\">{}</p>", esc(e)));
    }
    // A delete Chopmark could not undo says so before approval (design section 23.15, R10),
    // in one short sentence; the agent and the change's JSON view keep the full one (design
    // section 23.16, S8).
    if let Some(note) = view.undo_summary.as_ref().or(view.undo_note.as_ref()) {
        body.push_str(&format!("<p class=\"note flag\" data-undo=\"none\">{} {}.</p>", esc(crate::view::UNDO_NOTE), esc(note)));
    }
    body.push('\n');
    if let Some(undo_of) = &view.undo_of {
        body.push_str(&format!("<p class=\"meta\">This undoes change <a href=\"{root}changes/{id}\">{id}</a>.</p>", root = esc(root), id = esc(undo_of)));
    }
    body.push_str(&format!(
        "\n<dl class=\"facts\">\n<dt>Database</dt><dd>{}<span class=\"note\">system identifier {} · database oid {} · Postgres {}</span></dd>\n<dt>Table</dt><dd>{}</dd>\n<dt>Rows</dt><dd>{}</dd>\n<dt>Cells asked</dt><dd>{}</dd>\n<dt>Stored differently than asked</dt><dd>{}</dd>\n<dt>{}</dt><dd>{}</dd>\n<dt>Change id</dt><dd><code>{}</code></dd>\n<dt>Digest</dt><dd><code>{}</code></dd>\n</dl>\n",
        esc(&view.database),
        esc(view.database_identity.system_identifier.as_deref().unwrap_or("not readable")),
        esc(&view.database_identity.database_oid),
        esc(&view.database_identity.server_version),
        shown_markup(&view.table),
        view.counts.rows,
        view.counts.asked_cells,
        view.counts.stored_differently,
        if view.action == Action::Insert { "Filled by the database with a value" } else { "Changed by the database" },
        view.counts.changed_by_database,
        esc(&view.change_id),
        esc(&view.digest)
    ));
    if view.rows.iter().any(|r| r.changed.iter().any(|c| c.filled == Some("sequence"))) {
        body.push_str("<p class=\"note\" data-sequence=\"true\">Previewing this insert took numbers from the table's own sequence, as any rolled-back insert in Postgres does; Postgres does not give them back. Nothing was written to the table before approval.</p>\n");
    }
    body.push_str(&view.rows.iter().enumerate().map(|(i, r)| row_section(r, i, view.action)).collect::<String>());
    body.push('\n');
    if view.status == Status::Pending {
        body.push_str(&format!(
            "<form class=\"decide\" method=\"post\" action=\"{root}changes/{id}/approve\">\n<h2>Decide</h2>\n<input type=\"hidden\" name=\"csrf\" value=\"{csrf}\">\n<input type=\"hidden\" name=\"digest\" value=\"{digest}\">\n<label for=\"passphrase\">Passphrase</label>\n<input type=\"password\" id=\"passphrase\" name=\"passphrase\" autocomplete=\"current-password\" required>\n<p class=\"note\">Approval by passphrase is the weaker mode: anyone who knows the passphrase can approve, including a script. Approving applies the change now, and only if every row still holds the text shown above.</p>\n<div class=\"actions\"><button class=\"approve\" type=\"submit\">{button}</button><button type=\"submit\" formaction=\"{root}changes/{id}/reject\">Reject</button></div>\n</form>",
            button = esc(&button),
            root = esc(root),
            id = esc(&view.change_id),
            csrf = esc(csrf),
            digest = esc(&view.digest)
        ));
    }
    body.push('\n');
    body.push_str(&receipt_markup(view));
    page(&format!("Chopmark: {} to {}", if view.kind == "undo" { "undo" } else { "change" }, view.table), &top(&view.database, root), &body)
}

pub fn index_page(database: &str, changes: &[ChangeSummary]) -> String {
    let item = |c: &ChangeSummary| {
        format!(
            "<li><a href=\"changes/{id}\">{what} to {table}</a><div>{reason}</div>\n<div class=\"meta\">{status}<span>{n} {rows} · {action} · proposed {at}</span></div></li>",
            id = esc(&c.id),
            what = if c.kind == "undo" { "Undo" } else { "Change" },
            action = c.action.unwrap_or_default().as_str(),
            table = shown_markup(&crate::catalog::table_label(&c.table.schema, &c.table.name)),
            reason = esc(&c.reason),
            status = badge(c.status),
            n = c.row_count,
            rows = if c.row_count == 1 { "row" } else { "rows" },
            at = esc(&c.created_at)
        )
    };
    let pending: Vec<&ChangeSummary> = changes.iter().filter(|c| c.status == Status::Pending).collect();
    let others: Vec<&ChangeSummary> = changes.iter().filter(|c| c.status != Status::Pending).take(50).collect();
    let mut body = String::from("<h1>Changes waiting for review</h1>\n");
    if pending.is_empty() {
        body.push_str("<p class=\"meta\">Nothing is waiting. The agent proposes changes with its propose tool.</p>");
    } else {
        body.push_str(&format!("<ul class=\"plain\" data-list=\"pending\">{}</ul>", pending.iter().map(|c| item(c)).collect::<String>()));
    }
    body.push('\n');
    if !others.is_empty() {
        body.push_str(&format!(
            "<section><h2>Decided</h2><ul class=\"plain\" data-list=\"decided\">{}</ul></section>",
            others.iter().map(|c| item(c)).collect::<String>()
        ));
    }
    page("Chopmark: changes", &top(database, "./"), &body)
}

pub fn message_page(database: &str, title: &str, message: &str, root: &str) -> String {
    page(
        &format!("Chopmark: {title}"),
        &top(database, root),
        &format!("<h1>{}</h1><p>{}</p><p><a href=\"{}\">Back to the changes</a></p>", esc(title), esc(message), esc(root)),
    )
}

/// The page shown before the passphrase is given: it shows no change data at all.
pub fn unlock_page(database: &str, csrf: &str, next: &str, error: Option<&str>) -> String {
    let mut body = String::from("<h1>Enter the passphrase to see the changes</h1>\n");
    if let Some(e) = error {
        body.push_str(&format!("<p class=\"error\" role=\"alert\">{}</p>\n", esc(e)));
    }
    body.push_str(&format!(
        "<p>Chopmark shows proposed changes only after the approval passphrase is given in this browser. The session lasts 12 hours. Approving or rejecting a change asks for the passphrase again.</p>\n<form class=\"decide unlock\" method=\"post\" action=\"/unlock\">\n<input type=\"hidden\" name=\"csrf\" value=\"{}\">\n<input type=\"hidden\" name=\"next\" value=\"{}\">\n<label for=\"passphrase\">Passphrase</label>\n<input type=\"password\" id=\"passphrase\" name=\"passphrase\" autocomplete=\"current-password\" required>\n<div class=\"actions\"><button class=\"approve\" type=\"submit\">Show the changes</button></div>\n</form>",
        esc(csrf),
        esc(next)
    ));
    page("Chopmark: enter the passphrase", &top(database, "/"), &body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escapes_every_special_character() {
        assert_eq!(esc(r#"<script>alert("x") & 'y'</script>"#), "&lt;script&gt;alert(&quot;x&quot;) &amp; &#39;y&#39;&lt;/script&gt;");
        assert_eq!(esc("&amp; already escaped?"), "&amp;amp; already escaped?");
        assert_eq!(esc("Zürich 東京 😀"), "Zürich 東京 😀");
    }

    #[test]
    fn cells_show_null_empty_and_text_differently_and_exactly() {
        assert_eq!(cell_markup(&None), "<code class=\"null\" data-null=\"true\"></code>");
        assert_eq!(cell_markup(&Some(String::new())), "<code class=\"empty\" data-text=\"\"></code>");
        assert_eq!(cell_markup(&Some("x  ".into())), "<code data-text=\"\">x  </code>");
        assert_eq!(cell_markup(&Some("\"><img src=x>".into())), "<code data-text=\"\">&quot;&gt;&lt;img src=x&gt;</code>");
    }

    #[test]
    fn white_space_at_the_ends_and_in_names_is_told() {
        // Design section 23.16, S6 and S5.
        let s = |t: &str| Some(t.to_string());
        assert!(edge_space_note(&s("viewer"), &s("viewer ")).contains("at the end"));
        assert!(edge_space_note(&s(" viewer"), &s("viewer\t")).contains("at the start and at the end"));
        assert_eq!(edge_space_note(&s("viewer"), &s("admin")), "");
        assert_eq!(edge_space_note(&s("viewer"), &s("viewer")), "");
        assert_eq!(edge_space_note(&s("a b"), &s("a  b")), "", "inner white space is not this note's");
        assert_eq!(edge_space_note(&None, &s(" ")), "");
        assert_eq!(name_unseen("accounts "), vec![' ']);
        assert_eq!(name_unseen("role\u{200b}"), vec!['\u{200b}']);
        assert!(name_unseen("accounts").is_empty());
        assert!(name_markup("accounts ").starts_with("<span class=\"name\">&quot;accounts &quot;</span><span class=\"note flag\" data-unseen=\"U+0020\">"));
    }

    #[test]
    fn unseen_characters_are_named_beside_the_exact_text() {
        assert_eq!(unseen_characters("pro"), Vec::<char>::new());
        assert_eq!(unseen_characters("line one\nline two\tend Zürich 東京 😀"), Vec::<char>::new());
        assert_eq!(unseen_characters("pro\u{200b}"), vec!['\u{200b}']);
        assert_eq!(unseen_characters("\u{202e}gnp.exe\u{a0}\u{202e}\r"), vec!['\u{202e}', '\u{a0}', '\r']);
        assert_eq!(
            cell_markup(&Some("pro\u{200b}".into())),
            "<code data-text=\"\">pro\u{200b}</code><span class=\"note flag\" data-unseen=\"U+200B\">This text holds characters that do not show, or look like others: U+200B.</span>"
        );
    }

    #[test]
    fn what_does_not_show_comes_from_unicode_data() {
        // Design section 22.7: samples that must be flagged.
        let mut flagged: Vec<u32> = (0xFFF0..=0xFFF8).chain(0x1BCA0..=0x1BCA3).chain([0x2800, 0x3164]).collect();
        // Each entry of the hand-kept list these tables replaced.
        flagged.extend((0..0x20).filter(|u| *u != 0x09 && *u != 0x0A));
        flagged.extend(0x7F..=0x9F);
        flagged.extend([0xA0, 0xAD, 0x34F, 0x61C, 0x115F, 0x1160, 0x1680, 0x17B4, 0x17B5, 0x202F, 0x205F, 0x3000, 0x3164, 0xFEFF, 0xFFA0]);
        for (a, b) in [(0x180B, 0x180F), (0x2000, 0x200F), (0x2028, 0x202E), (0x2060, 0x206F), (0xFE00, 0xFE0F), (0xFFF9, 0xFFFB), (0x1D173, 0x1D17A), (0xE0000, 0xE0FFF)] {
            flagged.extend(a..=b);
        }
        // Private use, and line and paragraph separators.
        flagged.extend([0xE000, 0xF8FF, 0xF0000, 0x10FFFD, 0x2028, 0x2029]);
        for u in flagged {
            let c = char::from_u32(u).unwrap();
            assert_eq!(unseen_characters(&format!("a{c}b")), vec![c], "U+{u:04X} must be flagged");
        }
        // Samples that must not be: ASCII (tab and line feed show as themselves), accented
        // Latin, a wholly Cyrillic word, CJK text.
        let ascii: String = (0x20..0x7F).map(|u| char::from_u32(u).unwrap()).chain(['\t', '\n']).collect();
        for text in [ascii.as_str(), "Zürich, São Paulo, Ærøskøbing, naïve café", "привет мир", "東京都 漢字 かな カナ 한국어"] {
            assert_eq!(unseen_characters(text), Vec::<char>::new(), "{text:?}");
            assert_eq!(mixed_alphabet_letters(text), Vec::<char>::new(), "{text:?}");
        }
        assert!(include_str!("unicode_tables.rs").starts_with("// Generated by tools/unicode-tables.py from Unicode 17.0 "));
    }

    #[test]
    fn a_word_that_mixes_latin_with_cyrillic_or_greek_is_flagged() {
        // "pаypal" with a Cyrillic а (U+0430); "Αdmin" with a Greek Alpha (U+0391).
        assert_eq!(mixed_alphabet_letters("p\u{430}ypal"), vec!['\u{430}']);
        assert_eq!(mixed_alphabet_letters("\u{391}dmin and admin"), vec!['\u{391}']);
        // Two alphabets in two words is not a mixed word.
        assert_eq!(mixed_alphabet_letters("admin привет"), Vec::<char>::new());
        // A combining mark does not end the word.
        assert_eq!(mixed_alphabet_letters("e\u{301}\u{435}"), vec!['\u{435}']);
        assert_eq!(
            cell_markup(&Some("p\u{430}ypal".into())),
            "<code data-text=\"\">p\u{430}ypal</code><span class=\"note flag\" data-mixed=\"U+0430\">This text has a word that mixes letters from two alphabets (Latin with Cyrillic or Greek): U+0430.</span>"
        );
    }

    #[test]
    fn the_unlock_page_shows_no_change_data_and_has_no_script() {
        let html = unlock_page("app on 127.0.0.1:5432", "tok\"en", "/changes/x", Some("Wrong passphrase."));
        assert!(html.contains("action=\"/unlock\""));
        assert!(html.contains("value=\"tok&quot;en\""));
        assert!(!html.to_ascii_lowercase().contains("<script"));
        assert!(!html.contains("name=\"digest\""));
    }

    #[test]
    fn a_cell_the_database_changed_is_shown_and_no_notice_of_a_removed_option_remains() {
        // Design section 21: a generated column is what the database can still change in a
        // supported table. There are no acknowledged triggers, automatic columns or unseen
        // effects to announce.
        use crate::model::{ChangeColumn, OrderedMap, RowImages};
        let mut change = crate::store::tests::sample("00000000-0000-4000-8000-000000000012", Status::Pending, "2026-12-12T00:00:00.000Z");
        change.columns = ["id", "v", "v_length"].iter().map(|n| ChangeColumn { name: n.to_string(), type_name: "text".into() }).collect();
        let s = |v: &str| Some(v.to_string());
        change.rows = vec![RowImages {
            key: OrderedMap(vec![("id".into(), "1".into())]),
            after_key: OrderedMap(vec![("id".into(), "1".into())]),
            asked: OrderedMap(vec![("v".into(), s("yy"))]),
            before: vec![s("1"), s("x"), s("1")],
            after: vec![s("1"), s("yy"), s("2")],
            filled: OrderedMap::default(),
        }];
        let view = crate::view::change_view(&change, "http://localhost:7420/changes/x".into());
        assert_eq!((view.counts.asked_cells, view.counts.changed_by_database), (1, 1));
        let html = change_page(&view, "token", None, "../");
        assert!(html.contains("<tr data-col=\"v_length\" data-kind=\"database\">"));
        assert!(html.contains("Not asked: changed by the database."));
        for gone in ["Accept unseen effects", "acknowledged", "data-covers", "data-unlogged", "automatic", "data-written", "write time"] {
            assert!(!html.contains(gone), "{gone}");
        }
        let json = serde_json::to_string(&view).unwrap();
        for gone in ["accept_unseen_effects", "unseen_code", "unlogged", "automatic_columns", "acknowledged_triggers", "set_at_write_time", "written"] {
            assert!(!json.contains(gone), "{gone} in {json}");
        }
    }

    #[test]
    fn a_new_row_and_a_row_to_delete_are_shown_with_the_action_first() {
        // Design section 23, D8 and A9.
        use crate::model::{Action, ChangeColumn, OrderedMap, RowImages};
        let mut change = crate::store::tests::sample("00000000-0000-4000-8000-000000000013", Status::Pending, "2026-12-12T00:00:00.000Z");
        change.columns = ["id", "v", "made"].iter().map(|n| ChangeColumn { name: n.to_string(), type_name: "text".into() }).collect();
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
        let html = change_page(&crate::view::change_view(&change, "u".into()), "token", None, "../");
        assert!(html.contains("<div class=\"sheet\"><p class=\"action\" data-action=\"insert\">This change inserts 1 row into <span class=\"name\">public.t</span>.</p>"), "{html}");
        assert!(html.contains("<h2>New row: <span class=\"name\">id</span> = <code data-text=\"\">7</code></h2>"));
        assert!(html.contains("<code data-text=\"\">&lt;b&gt;</code><span class=\"note\">Stored as asked.</span>"));
        assert!(html.contains("data-filled=\"time\">Not asked: the database set it when the change was proposed. Approving stores this same text, not the time of approval.</span>"));
        assert!(html.contains("data-sequence=\"true\""));
        assert!(html.contains(">Approve and apply: insert 1 row</button>"));
        assert!(!html.contains("class=\"before\""));
        change.action = Some(Action::Delete);
        change.rows[0].before = change.rows[0].after.clone();
        change.rows[0].after = vec![];
        change.rows[0].asked = OrderedMap::default();
        change.rows[0].filled = OrderedMap::default();
        change.rows.push(change.rows[0].clone());
        let html = change_page(&crate::view::change_view(&change, "u".into()), "token", None, "../");
        assert!(html.contains("This change deletes 2 rows from <span class=\"name\">public.t</span>."));
        assert!(html.contains("<h2>Row to delete: <span class=\"name\">id</span> = <code data-text=\"\">7</code></h2>"));
        assert!(html.contains("<tr data-col=\"v\" data-kind=\"deleted\">"));
        assert!(html.contains(">Approve and apply: delete 2 rows</button>"));
        assert!(!html.contains("class=\"after\""));
        let json = serde_json::to_value(crate::view::change_view(&change, "u".into())).unwrap();
        assert_eq!(json["action"], "delete");
        assert!(json["rows"][0]["changed"][0].get("after").is_none() && json["rows"][0]["changed"][0]["before"] == "7");
    }

    #[test]
    fn the_style_hash_is_stable() {
        assert_eq!(css_hash().len(), 44);
        assert!(css_hash().ends_with('='));
    }
}
