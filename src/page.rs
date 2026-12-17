// The review app's pages (design section 24): the shell every page shares, Unlock, the
// Inbox and History; the change sheet is in sheet.rs. Plain HTML and CSS, no script, no
// external assets: the one stylesheet is in style.rs, the typefaces are served from this
// origin. Every value placed in the markup goes through `esc`, which escapes & < > " and
// '. Database values are never trusted.

use crate::catalog::DatabaseIdentity;
use crate::flags::Side;
use crate::model::{Action, Status};
use crate::pg::Cell;
use crate::store::{ATTENTION_SHOWN, ChangeSummary, Listing};
use crate::util::{LocalTime, local_time, ms_from_iso};

pub use crate::style::css_hash;

pub fn esc(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for c in value.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            // A literal carriage return would reach the page as a line feed: the HTML parser
            // turns CR and CR LF into LF (design section 24.12).
            '\r' => out.push_str("&#13;"),
            c => out.push(c),
        }
    }
    out
}

// ---- what cannot be seen ---------------------------------------------------------

/// "U+200B" for a code point.
pub fn code_point(c: char) -> String {
    format!("U+{:04X}", c as u32)
}

/// Code points named in a sentence, each the same dashed token as inside a value
/// (design section 24.4, revision 2, R14).
pub fn code_point_tokens(chars: &[char]) -> String {
    chars.iter().map(|c| format!("<span class=\"tok\">{}</span>", code_point(*c))).collect::<Vec<_>>().join(", ")
}

/// The same list in brackets, "(U+200B, U+202E)", that never comes loose from them: each
/// token is kept on one line with the bracket or the comma beside it (design section 24.15,
/// S11). A line may still break between two tokens, so a long list fits a phone.
pub fn bracketed_tokens(chars: &[char]) -> String {
    let n = chars.len();
    chars
        .iter()
        .enumerate()
        .map(|(i, c)| {
            let open = if i == 0 { "(" } else { "" };
            let close = if i + 1 == n { ")" } else { "," };
            format!("<span class=\"nw\">{open}<span class=\"tok\">{}</span>{close}</span>", code_point(*c))
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// The label of a run of `n` white space characters `c`, as its token shows it.
fn white_label(c: char, n: usize) -> String {
    let (one, many) = match c {
        ' ' => ("space", "spaces"),
        '\t' => ("tab", "tabs"),
        '\n' => ("line break", "line breaks"),
        _ => return if n == 1 { code_point(c) } else { format!("{} ×{n}", code_point(c)) },
    };
    if n == 1 { one.to_string() } else { format!("{n} {many}") }
}

/// The one token for what cannot be seen (design section 24.4): a dashed box, in place,
/// that shows `label` and holds the characters themselves, visually hidden, so that the
/// text of the element around it stays exactly the value.
fn token(label: &str, title: &str, chars: &str) -> String {
    format!("<span class=\"tok\" data-u=\"{}\" title=\"{}\"><span class=\"vh\">{}</span></span>", esc(label), esc(title), esc(chars))
}

/// The positions of the Cyrillic and Greek letters of words that also hold Latin
/// letters (design section 22.7).
fn mixed_positions(chars: &[char]) -> Vec<bool> {
    use crate::unicode_tables::{CYRILLIC, GREEK, LATIN, WORD};
    let mut out = vec![false; chars.len()];
    let mut start = 0;
    let finish = |from: usize, to: usize, out: &mut Vec<bool>| {
        if chars[from..to].iter().any(|c| in_table(LATIN, *c)) {
            for i in from..to {
                if in_table(CYRILLIC, chars[i]) || in_table(GREEK, chars[i]) {
                    out[i] = true;
                }
            }
        }
    };
    for (i, c) in chars.iter().enumerate() {
        if !in_table(WORD, *c) {
            finish(start, i, &mut out);
            start = i + 1;
        }
    }
    finish(start, chars.len(), &mut out);
    out
}

/// The name of the alphabet of a Cyrillic or Greek letter.
fn script(c: char) -> &'static str {
    if in_table(crate::unicode_tables::CYRILLIC, c) { "Cyrillic" } else { "Greek" }
}

/// A Cyrillic or Greek letter inside a Latin word: the letter itself, in the same dashed
/// mark as the token, so the person sees the word as a customer would (design section
/// 24.13, S2). Its code point is named in the flag line.
fn glyph_token(c: char) -> String {
    format!("<span class=\"tokg\" title=\"a {} letter inside a Latin word\">{}</span>", script(c), esc(&c.to_string()))
}

/// Which characters of a text are drawn marked: white space at either end, a tab, a
/// character that does not show, a Cyrillic or Greek letter inside a Latin word.
struct Marks {
    chars: Vec<char>,
    lead: usize,
    trail: usize,
    mixed: Vec<bool>,
}

impl Marks {
    fn of(text: &str) -> Marks {
        let chars: Vec<char> = text.chars().collect();
        let n = chars.len();
        let lead = chars.iter().take_while(|c| c.is_whitespace()).count();
        let trail = if lead == n { 0 } else { chars.iter().rev().take_while(|c| c.is_whitespace()).count() };
        let mixed = mixed_positions(&chars);
        Marks { chars, lead, trail, mixed }
    }

    fn at_edge(&self, i: usize) -> bool {
        i < self.lead || i >= self.chars.len() - self.trail
    }

    fn marked(&self, i: usize) -> bool {
        let c = self.chars[i];
        self.at_edge(i) || c == '\t' || (c != '\n' && in_table(crate::unicode_tables::UNSEEN, c)) || self.mixed[i]
    }
}

/// Values longer than this many characters show this many, then fold the rest (design
/// section 24.13, M2).
pub const FOLD_AT: usize = 120;

/// Where a long value is folded: after FOLD_AT characters, when nothing from there on is
/// drawn marked. A value with a token or a marked letter in the part that would be folded
/// is shown whole, so nothing flagged is folded away.
pub fn fold_point(text: &str) -> Option<usize> {
    if text.chars().count() <= FOLD_AT {
        return None;
    }
    let marks = Marks::of(text);
    (FOLD_AT..marks.chars.len()).all(|i| !marks.marked(i)).then_some(FOLD_AT)
}

/// Whether anything in a text is drawn marked: a token, or a letter of a mixed word.
pub fn anything_marked(text: &str) -> bool {
    let marks = Marks::of(text);
    (0..marks.chars.len()).any(|i| marks.marked(i))
}

/// "3,000": a count with thousands separated by commas.
pub fn thousands(n: usize) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (i, d) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(d);
    }
    out
}

/// A text, escaped, with each thing that cannot be seen shown as the token, in place: a
/// character that does not show, a tab, and white space at either end; a Cyrillic or Greek
/// letter inside a Latin word is drawn as itself in the same dashed mark. The element's
/// text is still exactly `text`.
pub fn text_markup(text: &str) -> String {
    text_markup_to(text, usize::MAX)
}

/// The first `limit` characters of `text`, marked as `text_markup` marks them in the whole
/// text (white space at the cut is not the end of the value).
fn text_markup_to(text: &str, limit: usize) -> String {
    let marks = Marks::of(text);
    let chars = &marks.chars;
    let n = chars.len().min(limit);
    let at_edge = |i: usize| marks.at_edge(i);
    let mixed = &marks.mixed;
    let (lead, total) = (marks.lead, chars.len());
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < n {
        let c = chars[i];
        if at_edge(i) || c == '\t' {
            let mut j = i + 1;
            while j < n && chars[j] == c && at_edge(j) == at_edge(i) {
                j += 1;
            }
            let run: String = chars[i..j].iter().collect();
            let title = if !at_edge(i) {
                "a tab"
            } else if i < lead && lead < total {
                "white space at the start"
            } else {
                "white space at the end"
            };
            out.push_str(&token(&white_label(c, j - i), title, &run));
            i = j;
            continue;
        }
        if c != '\n' && in_table(crate::unicode_tables::UNSEEN, c) {
            out.push_str(&token(&code_point(c), "a character that does not show", &c.to_string()));
        } else if mixed[i] {
            out.push_str(&glyph_token(c));
        } else {
            out.push_str(&esc(&c.to_string()));
        }
        i += 1;
    }
    out
}

/// "This text holds a character that does not show (U+200B)." for the text, the text
/// before, or both (design sections 22.7 and 24.12).
pub fn unseen_words(chars: &[char], side: Side) -> String {
    let what = if chars.len() == 1 { "a character that does not show" } else { "characters that do not show" };
    let who = match side {
        Side::This => "This text holds",
        Side::Before => "The text before holds",
        Side::Both => "Before and after hold",
    };
    format!("{who} {what} {}.", bracketed_tokens(chars))
}

/// Joins words as a sentence lists them: "a", "a and b", "a, b and c".
fn listed(items: &[String]) -> String {
    match items {
        [] => String::new(),
        [one] => one.clone(),
        [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
    }
}

/// The words of `texts` (runs of letters and marks) that mix Latin with one of `chars`,
/// each once, in order.
fn mixed_words_of(texts: &[&str], chars: &[char]) -> Vec<String> {
    use crate::unicode_tables::WORD;
    let mut out: Vec<String> = Vec::new();
    for text in texts {
        let all: Vec<char> = text.chars().collect();
        let mixed = mixed_positions(&all);
        let mut start = 0;
        for end in 0..=all.len() {
            if end < all.len() && in_table(WORD, all[end]) {
                continue;
            }
            if (start..end).any(|i| mixed[i] && chars.contains(&all[i])) {
                let word: String = all[start..end].iter().collect();
                if !out.contains(&word) {
                    out.push(word);
                }
            }
            start = end + 1;
        }
    }
    out
}

/// "`pаypal` mixes Latin and Cyrillic letters: the `а` is Cyrillic (U+0430)." for the
/// words of `texts` that hold the letters `chars` (design section 24.13, S2): the words as
/// the page draws them, each letter in its dashed mark, its alphabet and its code point.
pub fn mixed_words(texts: &[&str], chars: &[char], side: Side) -> String {
    const SHOWN: usize = 3;
    let words = mixed_words_of(texts, chars);
    let mut shown: Vec<String> = words.iter().take(SHOWN).map(|w| format!("<code>{}</code>", text_markup(w))).collect();
    if words.len() > SHOWN {
        let more = words.len() - SHOWN;
        shown.push(format!("{more} more {}", if more == 1 { "word" } else { "words" }));
    }
    let mut scripts: Vec<&str> = chars.iter().map(|c| script(*c)).collect();
    scripts.dedup();
    if scripts.len() > 1 {
        scripts = vec!["Cyrillic", "Greek"];
    }
    let letters: Vec<String> = chars.iter().map(|c| format!("the {} is {} {}", glyph_token(*c), script(*c), bracketed_tokens(&[*c]))).collect();
    let verb = if words.len() == 1 { "mixes" } else { "mix" };
    let what = format!("{verb} Latin and {} letters: {}.", scripts.join(" and "), letters.join(", "));
    let words = if shown.is_empty() { "A word".to_string() } else { listed(&shown) };
    match side {
        Side::This => format!("{words} {what}"),
        Side::Before => format!("The value before holds {words}, which {what}"),
        Side::Both => format!("Before and after hold {words}, which {what}"),
    }
}

fn codes(chars: &[char]) -> String {
    chars.iter().map(|c| code_point(*c)).collect::<Vec<_>>().join(" ")
}

/// The note on a value that holds characters that do not show.
pub fn unseen_note(chars: &[char], side: Side) -> String {
    format!("<span class=\"note flag\" data-unseen=\"{}\">{}</span>", codes(chars), unseen_words(chars, side))
}

/// The note on a value with a word that mixes alphabets; `texts` are the values it is about.
pub fn mixed_note(texts: &[&str], chars: &[char], side: Side) -> String {
    format!("<span class=\"note flag\" data-mixed=\"{}\">{}</span>", codes(chars), mixed_words(texts, chars, side))
}

/// The notes that follow a text holding characters that do not show, or a word that mixes
/// alphabets (design section 22.7).
pub fn value_notes(text: &str) -> String {
    let mut out = String::new();
    let hidden = unseen_characters(text);
    if !hidden.is_empty() {
        out.push_str(&unseen_note(&hidden, Side::This));
    }
    let mixed = mixed_alphabet_letters(text);
    if !mixed.is_empty() {
        out.push_str(&mixed_note(&[text], &mixed, Side::This));
    }
    out
}

/// A text the agent or the person wrote (the agent's reason, the person's message), with
/// the token in place, in an element that keeps its white space (design section 24.12).
pub fn prose_markup(text: &str) -> String {
    format!("<span class=\"v\">{}</span>", text_markup(text))
}

/// A cell's value as a code element, without notes. Null and empty text are the token
/// (drawn by the stylesheet, so the element's text stays exactly the cell); `class` is
/// added to the element.
pub fn code_markup(value: &Cell, class: &str) -> String {
    let class_attr = |base: &str| {
        let both = format!("{base} {class}");
        let both = both.trim();
        if both.is_empty() { String::new() } else { format!(" class=\"{both}\"") }
    };
    match value {
        None => format!("<code{} data-null=\"true\"></code>", class_attr("null")),
        Some(t) if t.is_empty() => format!("<code{} data-text=\"\"></code>", class_attr("empty")),
        Some(t) => {
            let extra = if class.is_empty() { String::new() } else { format!(" class=\"{class}\"") };
            format!("<code data-text=\"\"{extra}>{}</code>", text_markup(t))
        }
    }
}

/// A cell's value as `code_markup` writes it, folded when it is long (design section 24.13,
/// M2): the first FOLD_AT characters and an ellipsis, then a disclosure, "Show all 3,000
/// characters", that holds the whole value as its exact code element. `whole` keeps a
/// flagged cell's value whole, and a value with anything marked in the part that would be
/// folded is never folded (`fold_point`). While the disclosure is open, the stylesheet hides
/// the first part and the summary says "Show less" (design section 24.15, M3).
pub fn value_markup(value: &Cell, class: &str, whole: bool) -> String {
    if let (Some(t), false) = (value, whole)
        && let Some(at) = fold_point(t)
    {
        return format!(
            "<code class=\"{}\">{}<span class=\"ell\" aria-hidden=\"true\">…</span></code><details class=\"more\"><summary class=\"disc\"><span class=\"dbox\" aria-hidden=\"true\"></span><span class=\"o\">Show all {} characters</span><span class=\"c\">Show less</span></summary><div class=\"disc-body\">{}</div></details>",
            format!("cut {class}").trim(),
            text_markup_to(t, at),
            thousands(t.chars().count()),
            code_markup(value, class)
        );
    }
    code_markup(value, class)
}

/// A cell's value with the notes that name what does not show; folded when long.
pub fn cell_markup(value: &Cell) -> String {
    let mut out = value_markup(value, "", false);
    if let Some(t) = value {
        out.push_str(&value_notes(t));
    }
    out
}

/// A value in a pattern or a heading line: the token in place, no notes, no data-text
/// (the cells below are the values the tests and the person read).
pub fn plain_value(value: &Cell, class: &str) -> String {
    let c = if class.is_empty() { String::new() } else { format!(" class=\"{class}\"") };
    match value {
        None => format!("<code{c}>{}</code>", token("null", "null: no value", "")),
        Some(t) if t.is_empty() => format!("<code{c}>{}</code>", token("empty text", "empty text", "")),
        Some(t) => format!("<code{c}>{}</code>", text_markup(t)),
    }
}

/// A value in a pattern, cut when long (design section 24.13, M2): its first FOLD_AT
/// characters, an ellipsis and its length, "3,000 characters". The cut is display only:
/// patterns are grouped by the whole value. `whole` keeps a flagged value whole, as does
/// anything marked in the part that would be cut.
pub fn cut_value(value: &Cell, class: &str, whole: bool) -> String {
    if let (Some(t), false) = (value, whole)
        && let Some(at) = fold_point(t)
    {
        let c = if class.is_empty() { String::new() } else { format!(" class=\"{class}\"") };
        return format!(
            "<code{c}>{}<span class=\"ell\" aria-hidden=\"true\">…</span></code><span class=\"len\">{} characters</span>",
            text_markup_to(t, at),
            thousands(t.chars().count())
        );
    }
    plain_value(value, class)
}

/// When two texts differ only in white space at their start or end, where (design
/// section 23.16, S6). Texts that differ in look-alike or differently composed
/// characters are not compared here.
pub fn edge_space(before: &Cell, after: &Cell) -> Option<&'static str> {
    let (Some(b), Some(a)) = (before, after) else { return None };
    if a == b || a.trim() != b.trim() {
        return None;
    }
    let edge = |t: &str| (t.len() - t.trim_start().len(), t.len() - t.trim_end().len());
    let ((bs, be), (as_, ae)) = (edge(b), edge(a));
    Some(match (bs != as_, be != ae) {
        (true, true) => "at the start and at the end",
        (true, false) => "at the start",
        _ => "at the end",
    })
}

/// The note on a cell whose before and after differ only in white space at an end.
pub fn edge_space_note(where_: &str) -> String {
    format!("<span class=\"note flag\" data-space=\"edge\">Before and after differ only in white space {where_}: the change adds or removes spaces, tabs or line breaks there.</span>")
}

/// A name, already as Chopmark shows it, in one element that keeps its spaces as they
/// are, as a value's does (design section 23.17, T7), with the token in place for what
/// does not show.
pub fn shown_markup(shown: &str) -> String {
    format!("<span class=\"name\">{}</span>", text_markup(shown))
}

/// A table's name as shown. Where it sits in a sentence or a line, the stylesheet keeps
/// it from breaking at its dot (design section 24.2).
pub fn table_markup(shown: &str) -> String {
    shown_markup(shown)
}

/// A schema, table or column name as the page shows it (design section 23.16, S5): quoted
/// unless it is a plain lower-case identifier, and flagged, as a value is, when it holds
/// characters that do not show or a word that mixes alphabets.
pub fn name_markup(name: &str) -> String {
    let mut out = shown_markup(&crate::sql::shown_name(name));
    out.push_str(&name_notes(name));
    out
}

/// The notes on a name that holds characters that do not show, or a mixed word.
pub fn name_notes(name: &str) -> String {
    let mut out = String::new();
    let hidden = name_unseen(name);
    if !hidden.is_empty() {
        let codes: Vec<String> = hidden.iter().map(|c| code_point(*c)).collect();
        out.push_str(&format!(
            "<span class=\"note flag\" data-unseen=\"{}\">This name holds characters that do not show: {}.</span>",
            codes.join(" "),
            code_point_tokens(&hidden)
        ));
    }
    let mixed = mixed_alphabet_letters(name);
    if !mixed.is_empty() {
        out.push_str(&format!("<span class=\"note flag\" data-mixed=\"{}\">In this name, {}</span>", codes(&mixed), mixed_words(&[name], &mixed, Side::This)));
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
    name_unseen(name).iter().map(|c| code_point(*c)).collect()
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
/// blank symbols U+2800 and U+3164. Tab and line feed are not listed: the page shows a
/// line feed as itself, and a tab as the token.
pub fn unseen_characters(text: &str) -> Vec<char> {
    let mut out: Vec<char> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for c in text.chars() {
        if c != '\t' && c != '\n' && in_table(crate::unicode_tables::UNSEEN, c) && seen.insert(c) {
            out.push(c);
        }
    }
    out
}

/// The Cyrillic and Greek letters of every word (a run of letters and marks) that also
/// holds a Latin letter (design section 22.7). A word wholly in one alphabet is not
/// listed, even when it looks like a Latin word.
pub fn mixed_alphabet_letters(text: &str) -> Vec<char> {
    let chars: Vec<char> = text.chars().collect();
    let mut out: Vec<char> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for (i, mixed) in mixed_positions(&chars).into_iter().enumerate() {
        if mixed && seen.insert(chars[i]) {
            out.push(chars[i]);
        }
    }
    out
}

// ---- status -------------------------------------------------------------------

/// The status as the person and the agent both say it.
pub fn status_word(status: Status) -> &'static str {
    match status {
        Status::Pending => "Pending",
        Status::Approved => "Approved",
        Status::Applied => "Applied",
        Status::Rejected => "Rejected",
        Status::Stale => "Stale",
        Status::NotApplied => "Not applied",
        Status::Unknown => "Unknown",
    }
}

/// The glyph beside the word in a badge, hidden from screen readers.
fn glyph(status: Status) -> &'static str {
    match status {
        Status::Applied => "\u{2713}",
        Status::Unknown => "?",
        Status::NotApplied => "\u{00d7}",
        _ => "",
    }
}

pub fn status_class(status: Status) -> String {
    status.as_str().replacen(' ', "-", 1)
}

/// A badge: one geometry, a shape of its own per status, the word as text and the glyph,
/// where the status has one, hidden from screen readers (design section 24.2).
pub fn badge(status: Status) -> String {
    let g = glyph(status);
    let g = if g.is_empty() { String::new() } else { format!("<span class=\"g\" aria-hidden=\"true\">{g}</span>") };
    format!("<span class=\"badge badge-{}\">{g}{}</span>", status_class(status), status_word(status))
}

/// "Update 40 rows", "Insert 1 row"; an undo says so first.
pub fn action_words(action: Action, kind: &str, rows: usize) -> String {
    let verb = match action {
        Action::Update => "Update",
        Action::Insert => "Insert",
        Action::Delete => "Delete",
    };
    let rows = format!("{rows} {}", if rows == 1 { "row" } else { "rows" });
    if kind == "undo" { format!("Undo: {} {rows}", verb.to_lowercase()) } else { format!("{verb} {rows}") }
}

// ---- time ---------------------------------------------------------------------

const MONTHS: [&str; 12] = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS: [&str; 7] = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

fn local(iso: &str) -> Option<LocalTime> {
    ms_from_iso(iso).map(local_time)
}

/// "14:02:11" in local time, with the date before it when it is not today.
pub fn clock(iso: &str, now_ms: i64) -> String {
    match ms_from_iso(iso) {
        Some(ms) => clock_ms(ms, now_ms),
        None => esc(iso),
    }
}

/// The same for a moment in milliseconds.
pub fn clock_ms(ms: i64, now_ms: i64) -> String {
    let t = local_time(ms);
    let today = local_time(now_ms);
    let hms = format!("{:02}:{:02}:{:02}", t.hour, t.minute, t.second);
    if t.days == today.days { hms } else { format!("{} {} {hms}", t.day, &MONTHS[(t.month - 1) as usize][..3]) }
}

/// "14:02" in local time.
pub fn hour_minute(iso: &str) -> String {
    match local(iso) {
        Some(t) => format!("{:02}:{:02}", t.hour, t.minute),
        None => esc(iso),
    }
}

/// "4 minutes ago", "1 hour 35 minutes ago", "3 days ago".
pub fn ago(iso: &str, now_ms: i64) -> String {
    let Some(then) = ms_from_iso(iso) else { return String::new() };
    let s = (now_ms - then).max(0) / 1000;
    let unit = |n: i64, one: &str| format!("{n} {one}{}", if n == 1 { "" } else { "s" });
    if s < 60 {
        "just now".into()
    } else if s < 3600 {
        format!("{} ago", unit(s / 60, "minute"))
    } else if s < 86_400 {
        let (h, m) = (s / 3600, (s % 3600) / 60);
        if m == 0 { format!("{} ago", unit(h, "hour")) } else { format!("{} {} ago", unit(h, "hour"), unit(m, "minute")) }
    } else {
        format!("{} ago", unit(s / 86_400, "day"))
    }
}

/// "4 minutes ago · 14:02", with the date when it is not today.
pub fn when(iso: &str, now_ms: i64) -> String {
    let Some(t) = local(iso) else { return esc(iso) };
    let today = local_time(now_ms);
    let time = if t.days == today.days {
        format!("{:02}:{:02}", t.hour, t.minute)
    } else {
        format!("{} {} {:02}:{:02}", t.day, &MONTHS[(t.month - 1) as usize][..3], t.hour, t.minute)
    };
    format!("{} · {time}", ago(iso, now_ms))
}

/// The heading of a day in History: "Today", "Yesterday", "Monday 14 December".
pub fn day_label(t: &LocalTime, today: &LocalTime) -> String {
    match today.days - t.days {
        0 => "Today".into(),
        1 => "Yesterday".into(),
        _ if t.year == today.year => format!("{} {} {}", DAYS[t.weekday as usize], t.day, MONTHS[(t.month - 1) as usize]),
        _ => format!("{} {} {} {}", DAYS[t.weekday as usize], t.day, MONTHS[(t.month - 1) as usize], t.year),
    }
}

// ---- the shell ----------------------------------------------------------------

const MARK: &str = "<svg class=\"mark\" viewBox=\"0 0 10 10\" aria-hidden=\"true\" focusable=\"false\"><path d=\"M0.9 0H9.1A0.9 0.9 0 0 1 10 0.9V4H5V6H10V9.1A0.9 0.9 0 0 1 9.1 10H0.9A0.9 0.9 0 0 1 0 9.1V0.9A0.9 0.9 0 0 1 0.9 0Z\"/></svg>";

/// The place a page belongs to, marked in the top bar.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Place {
    Inbox,
    History,
    None,
}

/// What every page of an unlocked session shares: the way back to the session's root (a
/// relative link, so no page spells out its private path), the anti-forgery token for
/// Lock, the database, the number waiting, and where the page belongs.
pub struct Shell<'a> {
    pub root: &'a str,
    pub csrf: &'a str,
    pub database: &'a DatabaseIdentity,
    pub waiting: usize,
    pub place: Place,
}

/// `shop` on `127.0.0.1:5432`: the literals in mono, the word "on" not.
pub fn database_markup(db: &DatabaseIdentity) -> String {
    database_words(&db.database, &db.host, &db.port)
}

pub fn database_words(database: &str, host: &str, port: &str) -> String {
    format!("<code>{}</code> on <code>{}:{}</code>", text_markup(database), esc(host), esc(port))
}

fn bar(shell: Option<&Shell>) -> String {
    // Before a browser is unlocked the page says only "Chopmark": not even which database
    // (design section 24.12).
    let Some(shell) = shell else {
        return format!("<header class=\"bar\"><div class=\"bar-in\"><a class=\"brand\" href=\"/\">{MARK}Chopmark</a></div></header>");
    };
    let current = |p: Place| if shell.place == p { " aria-current=\"page\"" } else { "" };
    let count = if shell.waiting > 0 {
        format!(" <span class=\"count\">{}<span class=\"vh\"> waiting</span></span>", shell.waiting)
    } else {
        String::new()
    };
    format!(
        "<header class=\"bar\"><div class=\"bar-in\"><a class=\"brand\" href=\"{root}\">{MARK}Chopmark</a><span class=\"dbl\">{db}</span><nav class=\"nav\" aria-label=\"Places\"><a href=\"{root}\"{inbox}>Inbox{count}</a><a href=\"{root}history\"{history}>History</a></nav><form class=\"lock\" method=\"post\" action=\"{root}lock\"><input type=\"hidden\" name=\"csrf\" value=\"{csrf}\"><button class=\"btn sm\" type=\"submit\">Lock</button></form></div></header>",
        root = esc(shell.root),
        db = database_markup(shell.database),
        inbox = current(Place::Inbox),
        history = current(Place::History),
        csrf = esc(shell.csrf),
    )
}

/// A whole page: the bar, a skip link, one main.
pub fn document(title: &str, shell: Option<&Shell>, main: &str) -> String {
    format!(
        "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><meta name=\"color-scheme\" content=\"dark\"><meta name=\"referrer\" content=\"strict-origin\"><title>{} · Chopmark</title><style>{}</style></head><body><a class=\"skip\" href=\"#main\">Skip to the content</a>{}<main id=\"main\" tabindex=\"-1\">{main}</main></body></html>",
        esc(title),
        crate::style::CSS,
        bar(shell)
    )
}

// ---- Unlock -------------------------------------------------------------------

/// The page shown before the passphrase is given: it shows no change data at all.
pub fn unlock_page(csrf: &str, next: &str, error: Option<&str>) -> String {
    let (err, field) = match error {
        Some(e) => (format!("<p class=\"err\" id=\"unlock-err\" role=\"alert\">{}</p>", esc(e)), " aria-invalid=\"true\" aria-describedby=\"unlock-err\" autofocus"),
        None => (String::new(), ""),
    };
    let main = format!(
        "<div class=\"unlock\"><div class=\"unlock-in\"><div class=\"unlock-col\"><h1 class=\"h1\">Unlock this browser</h1><p class=\"lede\">Chopmark shows the changes your agent proposes. Type your passphrase to see them.</p><form method=\"post\" action=\"/unlock\">{err}<input type=\"hidden\" name=\"csrf\" value=\"{csrf}\"><input type=\"hidden\" name=\"next\" value=\"{next}\"><label class=\"lab\" for=\"passphrase\">Passphrase</label><input class=\"field\" type=\"password\" id=\"passphrase\" name=\"passphrase\" autocomplete=\"current-password\" required{field}><button class=\"btn primary\" type=\"submit\">Unlock</button></form><p class=\"help\">You stay unlocked for 12 hours. Approving or rejecting a change asks again.</p><p class=\"help\">Anyone who has the passphrase can approve a change, a script included. Keep it from the agent.</p></div></div><div class=\"glow\" aria-hidden=\"true\"></div></div>",
        csrf = esc(csrf),
        next = esc(next),
    );
    let title = if error.is_some() { "Wrong passphrase · Unlock" } else { "Unlock" };
    document(title, None, &main)
}

/// An address that is not there, outside an unlocked session's private path (design
/// section 24.13, S10): the Unlock page's shell, a heading and one way back. It names no
/// database and no private path.
pub fn not_found_page() -> String {
    document(
        "Not found",
        None,
        "<div class=\"page\"><div class=\"head\"><h1 class=\"h1\">Not found</h1></div><p class=\"line\">There is nothing at this address.</p><p class=\"line\"><a href=\"/\">Back to Chopmark</a></p></div>",
    )
}

// ---- Inbox --------------------------------------------------------------------

/// Why a change needs attention, in one sentence (design section 24.6).
/// What a stale change says in the Inbox and in History.
const STALE_LINE: &str = "A row or the table changed after the agent proposed this. Nothing was written.";

fn attention_sentence(c: &ChangeSummary) -> String {
    let table = table_markup(&crate::catalog::table_label(&c.table.schema, &c.table.name));
    match c.status {
        Status::Unknown => format!("Chopmark does not know if this change was saved. Open it before you approve anything that touches {table}."),
        Status::Approved => "Approved. Chopmark is applying it now.".into(),
        // The same sentence as History's (design section 24.15, S5).
        Status::Stale => STALE_LINE.into(),
        Status::NotApplied => "Not applied. Nothing was written.".into(),
        _ => prose_markup(&c.reason),
    }
}

/// When the change took its present status (for an unknown one, when it was approved),
/// else when it was last updated.
fn decided_at(c: &ChangeSummary) -> &str {
    c.decided_at.as_deref().unwrap_or(&c.updated_at)
}

fn inbox_row(root: &str, c: &ChangeSummary, now_ms: i64, attention: bool) -> String {
    let table = table_markup(&crate::catalog::table_label(&c.table.schema, &c.table.name));
    let action = c.action.unwrap_or_default();
    let mut l1 = format!("<span class=\"act\">{}</span>{table}", action_words(action, &c.kind, c.row_count));
    if !attention && let Some(f) = c.flags {
        let mut parts = Vec::new();
        if f.cannot_undo {
            parts.push("<b>cannot be undone</b>".to_string());
        }
        if f.flags > 0 {
            parts.push(format!("{} {}", f.flags, if f.flags == 1 { "flag" } else { "flags" }));
        }
        if !parts.is_empty() {
            l1.push_str(&format!(" <span class=\"dot\" aria-hidden=\"true\">·</span> <span class=\"flags\">{}</span>", parts.join(" <span class=\"dot\" aria-hidden=\"true\">·</span> ")));
        }
    }
    let (l2, at, said) = if attention {
        let verb = if matches!(c.status, Status::Unknown | Status::Approved) { "approved" } else { "decided" };
        (attention_sentence(c), decided_at(c), verb)
    } else {
        (prose_markup(&c.reason), c.created_at.as_str(), "")
    };
    let when_text = if said.is_empty() { when(at, now_ms) } else { format!("{said} {}", when(at, now_ms)) };
    // No badge in the Waiting list: every row there is Pending, and its heading says so once.
    // Needs attention keeps one per row, where the statuses differ (design section 24.14, D4).
    let (class, badge) = if attention { ("irow", badge(c.status)) } else { ("irow wait", String::new()) };
    format!(
        "<li><a class=\"{class}\" href=\"{root}changes/{id}\">{badge}<span class=\"l1\">{l1}</span><span class=\"l2\">{l2}</span><span class=\"when meta\">{when_text}<span class=\"go\" aria-hidden=\"true\">→</span></span></a></li>",
        root = esc(root),
        id = esc(&c.id),
    )
}

/// The Inbox, at the session's root (design section 24.6): what waits for review, and
/// what needs attention (unknown, being applied, and stale or not applied in the last
/// 24 hours).
/// `needing` is how many need attention in all; `attention` holds the first of them, and at
/// most ATTENTION_SHOWN are listed (design section 24.12).
pub fn inbox_page(shell: &Shell, waiting: &[ChangeSummary], attention: &[ChangeSummary], needing: usize, now_ms: i64) -> String {
    let attention = &attention[..attention.len().min(ATTENTION_SHOWN)];
    let needing = needing.max(attention.len());
    let updated = format!(
        "<p class=\"meta\">Updated <time>{}</time> <span class=\"dot\" aria-hidden=\"true\">·</span> <a href=\"{}\">Refresh</a></p>",
        clock(&crate::util::iso_from_ms(now_ms), now_ms),
        esc(shell.root)
    );
    let mut main = String::from("<div class=\"page\">");
    if waiting.is_empty() && attention.is_empty() {
        main.push_str(&format!(
            "<div class=\"empty\"><h1 class=\"h1\">Nothing is waiting for review.</h1><p class=\"lede\">A change the agent proposes shows here when you refresh.</p>{updated}<p class=\"links\"><a href=\"{}history\">History</a></p></div></div>",
            esc(shell.root)
        ));
        return document("Inbox, nothing waiting", Some(shell), &main);
    }
    // One heading when the waiting list is the only list: "Newest first" sits beside it
    // (design section 24.13, S5). The count of what needs attention is text, not a link.
    if attention.is_empty() {
        main.push_str(&format!(
            "<div class=\"head\"><div class=\"hg\"><h1 class=\"h1\">{} waiting for review</h1><span class=\"meta\">Newest first</span></div>{updated}</div><ul class=\"ilist only\" data-list=\"pending\">{}</ul></div>",
            waiting.len(),
            waiting.iter().map(|c| inbox_row(shell.root, c, now_ms, false)).collect::<String>()
        ));
        return document(&format!("Inbox, {} waiting", waiting.len()), Some(shell), &main);
    }
    let needs = format!(" <span class=\"dot\" aria-hidden=\"true\">·</span> {needing} {}", if needing == 1 { "needs attention" } else { "need attention" });
    main.push_str(&format!("<div class=\"head\"><h1 class=\"h1\">{} waiting for review{needs}</h1>{updated}</div>", waiting.len()));
    if !attention.is_empty() {
        let more = needing - attention.len();
        let more = if more == 0 {
            String::new()
        } else {
            format!(
                "<p class=\"line\">{more} more {}. <a href=\"{}history?status=attention\">See them in History</a></p>",
                if more == 1 { "needs attention" } else { "need attention" },
                esc(shell.root)
            )
        };
        main.push_str(&format!(
            "<section class=\"dsec\" aria-labelledby=\"needs-h\" id=\"needs\" tabindex=\"-1\"><div class=\"dh\"><h2 id=\"needs-h\">Needs attention</h2></div><ul class=\"ilist\">{}</ul>{more}</section>",
            attention.iter().map(|c| inbox_row(shell.root, c, now_ms, true)).collect::<String>()
        ));
    }
    main.push_str("<section class=\"dsec\" aria-labelledby=\"wait-h\"><div class=\"dh\"><h2 id=\"wait-h\">Waiting for review</h2>");
    if waiting.is_empty() {
        main.push_str("</div><p class=\"line\">Nothing is waiting for review.</p></section>");
    } else {
        main.push_str(&format!(
            "<span class=\"meta\">Newest first</span></div><ul class=\"ilist\" data-list=\"pending\">{}</ul></section>",
            waiting.iter().map(|c| inbox_row(shell.root, c, now_ms, false)).collect::<String>()
        ));
    }
    main.push_str("</div>");
    document(&format!("Inbox, {} waiting", waiting.len()), Some(shell), &main)
}

// ---- History ------------------------------------------------------------------

/// The statuses History filters by, as they appear in its links and its query.
pub const HISTORY_FILTERS: [Status; 6] = [Status::Pending, Status::Applied, Status::Rejected, Status::Stale, Status::NotApplied, Status::Unknown];

pub const HISTORY_PAGE: usize = 50;

/// What History shows of a change under its first line.
fn history_line(c: &ChangeSummary) -> String {
    match c.status {
        Status::Rejected => match &c.reject_message {
            Some(m) => format!("You rejected it: “{}”", prose_markup(m)),
            None => "You rejected it, with no message to the agent.".into(),
        },
        Status::Stale => STALE_LINE.into(),
        Status::NotApplied => "Not applied. Nothing was written.".into(),
        Status::Unknown => "Chopmark does not know if this change was saved.".into(),
        _ => prose_markup(&c.reason),
    }
}

/// A row of History. `undo` is true for an undo listed under the change it undoes; an undo
/// listed on its own says which change it undoes (design section 24.12).
fn history_row(root: &str, c: &ChangeSummary, undo: bool, has_undo: bool) -> String {
    let table = table_markup(&crate::catalog::table_label(&c.table.schema, &c.table.name));
    let class = if undo { "r undo" } else if has_undo { "r has-undo" } else { "r" };
    let short: String = c.id.chars().take(8).collect();
    let undoes = match (&c.undo_of, undo) {
        (Some(of), false) => format!(" <span class=\"meta\">undoes <code class=\"v\">{}</code></span>", esc(&of.chars().take(8).collect::<String>())),
        _ => String::new(),
    };
    let inner = format!(
        "<span class=\"l1\"><a class=\"stretch\" href=\"{root}changes/{id}\"><span class=\"act\">{act}</span></a>{table}{undoes}</span><span class=\"l2\">{line}</span>",
        root = esc(root),
        id = esc(&c.id),
        act = action_words(c.action.unwrap_or_default(), &c.kind, c.row_count),
        line = history_line(c)
    );
    let inner = if undo || has_undo { format!("<span class=\"nest\">{inner}</span>") } else { inner };
    format!(
        "<tr class=\"{class}\" role=\"row\"><td class=\"t\" role=\"cell\">{time}</td><td class=\"st\" role=\"cell\">{badge}</td><td class=\"c\" role=\"cell\">{inner}</td><td class=\"id\" role=\"cell\"><code>{short}</code><span class=\"go\" aria-hidden=\"true\">→</span></td></tr>",
        time = hour_minute(&c.updated_at),
        badge = badge(c.status),
        short = esc(&short),
    )
}

/// History (design section 24.7): every change, newest first, status filter links, pages
/// of 50, day groups, an undo under the change it undoes, and the retention sentence.
pub fn history_page(shell: &Shell, listing: Listing, page: usize, total: usize, items: &[ChangeSummary], retention_days: u64, now_ms: i64) -> String {
    let root = esc(shell.root);
    let filter = match listing {
        Listing::Status(s) => Some(s),
        _ => None,
    };
    let query = |listing: Listing, page: usize| {
        let mut q = Vec::new();
        match listing {
            Listing::Status(s) => q.push(format!("status={}", status_class(s))),
            Listing::Attention => q.push("status=attention".to_string()),
            Listing::All => {}
        }
        if page > 1 {
            q.push(format!("page={page}"));
        }
        if q.is_empty() { format!("{root}history") } else { format!("{root}history?{}", q.join("&amp;")) }
    };
    let mut links = format!("<a href=\"{}\"{}>All</a>", query(Listing::All, 1), if listing == Listing::All { " aria-current=\"page\"" } else { "" });
    for s in HISTORY_FILTERS {
        links.push_str(&format!("<a href=\"{}\"{}>{}</a>", query(Listing::Status(s), 1), if filter == Some(s) { " aria-current=\"page\"" } else { "" }, status_word(s)));
    }
    let pages = total.div_ceil(HISTORY_PAGE).max(1);
    let first = (page - 1) * HISTORY_PAGE + 1;
    let last = (first + items.len()).saturating_sub(1);
    let prev = if page > 1 {
        format!("<a class=\"btn sm\" href=\"{}\">Previous</a>", query(listing, page - 1))
    } else {
        "<span class=\"btn sm\" aria-disabled=\"true\">Previous</span>".into()
    };
    let next = if page < pages {
        format!("<a class=\"btn sm\" href=\"{}\">Next</a>", query(listing, page + 1))
    } else {
        "<span class=\"btn sm\" aria-disabled=\"true\">Next</span>".into()
    };
    // Filtered to what needs attention, which no status link marks, the count says so and
    // leads back to all (design section 24.15, S13).
    let attention = if listing == Listing::Attention {
        format!(" {} <span class=\"dot\" aria-hidden=\"true\">·</span> <a href=\"{root}history\">Show all</a>", if total == 1 { "needs attention" } else { "need attention" })
    } else {
        String::new()
    };
    // One page: only the count, no buttons that do nothing (design section 24.13, S9).
    let paging = if items.is_empty() {
        String::new()
    } else if pages == 1 && page == 1 {
        format!("<p class=\"paging meta\">{total} {}{attention}</p>", if total == 1 { "change" } else { "changes" })
    } else {
        format!("<nav class=\"paging\" aria-label=\"Pages of History\"><span>{first} to {last} of {total}{attention}</span>{prev}{next}</nav>")
    };
    let mut main = format!(
        "<div class=\"page\"><div class=\"head\"><h1 class=\"h1\" id=\"history-h\">History</h1></div><div class=\"toolbar\"><nav class=\"status-links\" aria-label=\"Status\">{links}</nav>{paging}</div>"
    );
    if items.is_empty() {
        if listing != Listing::All || page > 1 {
            main.push_str(&format!("<div class=\"nomatch\"><p class=\"h1\">Nothing matches.</p><p class=\"sub\"><a href=\"{root}history\">Clear the filters</a></p></div>"));
        } else {
            main.push_str("<div class=\"nomatch\"><p class=\"h1\">No change has been proposed yet.</p></div>");
        }
    } else {
        // An undo is listed under the change it undoes when that change is on the page and is
        // not itself listed under another; every other entry has its own row. So every entry
        // is shown exactly once, an undo of an undo included (design section 24.12).
        let by_id: std::collections::HashMap<&str, &ChangeSummary> = items.iter().map(|c| (c.id.as_str(), c)).collect();
        let on_page = |id: Option<&str>| id.is_some_and(|o| by_id.contains_key(o));
        let nested = |c: &ChangeSummary| on_page(c.undo_of.as_deref()) && !on_page(by_id[c.undo_of.as_deref().unwrap()].undo_of.as_deref());
        let mut children: std::collections::HashMap<&str, Vec<&ChangeSummary>> = std::collections::HashMap::new();
        for c in items.iter().filter(|c| nested(c)) {
            children.entry(c.undo_of.as_deref().unwrap()).or_default().push(c);
        }
        let today = local_time(now_ms);
        let mut body = String::new();
        let mut day: Option<i64> = None;
        for c in items {
            if nested(c) {
                continue;
            }
            let t = ms_from_iso(&c.updated_at).map(local_time).unwrap_or(today);
            if day != Some(t.days) {
                if day.is_some() {
                    body.push_str("</tbody>");
                }
                body.push_str(&format!("<tbody><tr class=\"day\" role=\"row\"><th scope=\"rowgroup\" colspan=\"4\" role=\"rowheader\">{}</th></tr>", day_label(&t, &today)));
                day = Some(t.days);
            }
            let undos = children.get(c.id.as_str()).cloned().unwrap_or_default();
            body.push_str(&history_row(shell.root, c, false, !undos.is_empty()));
            for u in undos {
                body.push_str(&history_row(shell.root, u, true, false));
            }
        }
        body.push_str("</tbody>");
        main.push_str(&format!(
            "<table class=\"tbl ht\" aria-labelledby=\"history-h\" role=\"table\"><thead><tr role=\"row\"><th scope=\"col\" role=\"columnheader\">Updated</th><th scope=\"col\" role=\"columnheader\">Status</th><th scope=\"col\" role=\"columnheader\">Change</th><th scope=\"col\" class=\"num\" role=\"columnheader\">Id</th></tr></thead>{body}</table>"
        ));
    }
    main.push_str(&format!(
        "<p class=\"keep meta\">Decided changes are kept for {retention_days} {}.</p></div>",
        if retention_days == 1 { "day" } else { "days" }
    ));
    let mut title = String::from("History");
    match listing {
        Listing::Status(s) => title.push_str(&format!(", {}", status_word(s))),
        Listing::Attention => title.push_str(", needs attention"),
        Listing::All => {}
    }
    if page > 1 {
        title.push_str(&format!(", page {page}"));
    }
    document(&title, Some(shell), &main)
}

// ---- other pages --------------------------------------------------------------

pub fn message_page(shell: &Shell, title: &str, message: &str) -> String {
    let main = format!(
        "<div class=\"page\"><div class=\"head\"><h1 class=\"h1\">{}</h1></div><p class=\"line\">{}</p><p class=\"line\"><a href=\"{}\">Back to the Inbox</a></p></div>",
        esc(title),
        esc(message),
        esc(shell.root)
    );
    document(title, Some(shell), &main)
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

    /// The text of markup, as a browser reads it: tags removed, entities decoded.
    fn text_of(html: &str) -> String {
        let mut out = String::new();
        let mut in_tag = false;
        for c in html.chars() {
            match c {
                '<' => in_tag = true,
                '>' => in_tag = false,
                c if !in_tag => out.push(c),
                _ => {}
            }
        }
        // As the parser reads it: a literal CR (alone or before LF) becomes LF, then the
        // character references are decoded.
        out.replace("\r\n", "\n").replace('\r', "\n").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&#39;", "'").replace("&#13;", "\r").replace("&amp;", "&")
    }

    #[test]
    fn cells_show_null_empty_and_text_differently_and_exactly() {
        assert_eq!(cell_markup(&None), "<code class=\"null\" data-null=\"true\"></code>");
        assert_eq!(cell_markup(&Some(String::new())), "<code class=\"empty\" data-text=\"\"></code>");
        assert_eq!(cell_markup(&Some("\"><img src=x>".into())), "<code data-text=\"\">&quot;&gt;&lt;img src=x&gt;</code>");
        // White space at the end is the token, holding the spaces themselves.
        assert_eq!(
            cell_markup(&Some("x  ".into())),
            "<code data-text=\"\">x<span class=\"tok\" data-u=\"2 spaces\" title=\"white space at the end\"><span class=\"vh\">  </span></span></code>"
        );
    }

    #[test]
    fn the_one_token_sits_in_place_and_the_text_stays_exact() {
        // Design section 24.4: a character that does not show, a letter from another
        // alphabet in a Latin word, a tab, white space at an end.
        for text in ["pro\u{200b}", "p\u{430}ypal", "a\tb", "  lead", "trail \n", "   ", "plain text", "line one\nline two", "\u{202e}gnp.exe\u{a0}", "a\rb", "x\r\ny"] {
            let markup = text_markup(text);
            assert_eq!(text_of(&markup), text, "{markup}");
        }
        assert!(text_markup("pro\u{200b}").contains("data-u=\"U+200B\""));
        // A letter from another alphabet keeps its glyph in the dashed mark (design section
        // 24.13, S2); a character that does not show keeps its code point.
        assert_eq!(text_markup("p\u{430}ypal"), "p<span class=\"tokg\" title=\"a Cyrillic letter inside a Latin word\">\u{430}</span>ypal");
        assert!(text_markup("\u{391}dmin").starts_with("<span class=\"tokg\" title=\"a Greek letter inside a Latin word\">\u{391}</span>"));
        assert!(text_markup("a\tb").contains("data-u=\"tab\""));
        assert!(text_markup("  lead").contains("data-u=\"2 spaces\" title=\"white space at the start\""));
        assert!(!text_markup("line one\nline two").contains("tok"), "a line feed inside a text shows as itself");
        assert!(!text_markup("привет мир").contains("tok"), "a word wholly in another alphabet is not marked");
        assert!(text_markup("<b>").contains("&lt;b&gt;"));
    }

    #[test]
    fn white_space_at_the_ends_and_in_names_is_told() {
        // Design section 23.16, S6 and S5.
        let s = |t: &str| Some(t.to_string());
        assert_eq!(edge_space(&s("viewer"), &s("viewer ")), Some("at the end"));
        assert_eq!(edge_space(&s(" viewer"), &s("viewer\t")), Some("at the start and at the end"));
        assert!(edge_space_note("at the end").contains("differ only in white space at the end"));
        assert_eq!(edge_space(&s("viewer"), &s("admin")), None);
        assert_eq!(edge_space(&s("viewer"), &s("viewer")), None);
        assert_eq!(edge_space(&s("a b"), &s("a  b")), None, "inner white space is not this note's: the page keeps it as it is");
        assert_eq!(edge_space(&None, &s(" ")), None);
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
            "<code data-text=\"\">pro<span class=\"tok\" data-u=\"U+200B\" title=\"a character that does not show\"><span class=\"vh\">\u{200b}</span></span></code><span class=\"note flag\" data-unseen=\"U+200B\">This text holds a character that does not show <span class=\"nw\">(<span class=\"tok\">U+200B</span>)</span>.</span>"
        );
        // A list in brackets never comes loose from them, and may still break between tokens
        // (design section 24.15, S11).
        assert_eq!(
            unseen_words(&['\u{200b}', '\u{202e}', '\u{2060}'], Side::This),
            "This text holds characters that do not show <span class=\"nw\">(<span class=\"tok\">U+200B</span>,</span> <span class=\"nw\"><span class=\"tok\">U+202E</span>,</span> <span class=\"nw\"><span class=\"tok\">U+2060</span>)</span>."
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
        // The flag line names the word as the page draws it, the letter, its alphabet and its
        // code point (design section 24.13, S2).
        let glyph = "<span class=\"tokg\" title=\"a Cyrillic letter inside a Latin word\">\u{430}</span>";
        assert!(cell_markup(&Some("p\u{430}ypal".into())).ends_with(&format!(
            "<span class=\"note flag\" data-mixed=\"U+0430\"><code>p{glyph}ypal</code> mixes Latin and Cyrillic letters: the {glyph} is Cyrillic <span class=\"nw\">(<span class=\"tok\">U+0430</span>)</span>.</span>"
        )));
        let both = mixed_words(&["p\u{430}ypal and \u{391}dmin"], &['\u{430}', '\u{391}'], Side::Before);
        assert!(both.starts_with("The value before holds <code>p"), "{both}");
        assert!(both.contains("dmin</code>, which mix Latin and Cyrillic and Greek letters: the "), "{both}");
        assert!(both.ends_with("is Greek <span class=\"nw\">(<span class=\"tok\">U+0391</span>)</span>."), "{both}");
        let many = mixed_words(&["p\u{430}y b\u{430}y c\u{430}y d\u{430}y e\u{430}y"], &['\u{430}'], Side::This);
        assert!(many.contains("</code> and 2 more words mix Latin and Cyrillic letters"), "{many}");
        assert!(name_markup("p\u{430}y").contains("data-mixed=\"U+0430\">In this name, <code>p"));
    }

    #[test]
    fn a_long_value_folds_after_120_characters_unless_something_marked_is_in_the_fold() {
        // Design section 24.13, M2 and rule 4.
        let long = "a".repeat(3000);
        assert_eq!(fold_point(&long), Some(FOLD_AT));
        assert_eq!(fold_point(&"a".repeat(120)), None, "120 characters are shown whole");
        assert_eq!(fold_point(&"a".repeat(121)), Some(120));
        let html = value_markup(&Some(long.clone()), "b", false);
        assert!(html.starts_with(&format!("<code class=\"cut b\">{}<span class=\"ell\" aria-hidden=\"true\">…</span></code><details class=\"more\"><summary class=\"disc\"><span class=\"dbox\" aria-hidden=\"true\"></span><span class=\"o\">Show all 3,000 characters</span><span class=\"c\">Show less</span></summary>", "a".repeat(120))), "{}", &html[..300]);
        assert!(html.contains(&format!("<code data-text=\"\" class=\"b\">{long}</code></div></details>")), "the whole value, exact, in the fold");
        assert_eq!(html.matches("data-text").count(), 1, "only the whole value is the cell's exact text");
        // Flagged, or marked past the cut: whole.
        assert_eq!(value_markup(&Some(long.clone()), "b", true), code_markup(&Some(long.clone()), "b"));
        for marked in [format!("{}\u{200b}{}", "a".repeat(200), "a".repeat(100)), format!("{}\ta", "a".repeat(200)), format!("{} ", "a".repeat(200)), format!("{} p\u{430}ypal", "a".repeat(200))] {
            assert_eq!(fold_point(&marked), None, "{marked:?}");
            assert!(!value_markup(&Some(marked.clone()), "", false).contains("<details"));
        }
        // Marked before the cut: folded, and the token is in the part shown.
        let early = format!("a\u{200b}{}", "a".repeat(300));
        assert_eq!(fold_point(&early), Some(120));
        assert!(value_markup(&Some(early), "", false).starts_with("<code class=\"cut\">a<span class=\"tok\" data-u=\"U+200B\""));
        // White space at the cut is not the end of the value.
        let spaced = format!("{} {}", "a".repeat(119), "b".repeat(200));
        assert!(!text_markup_to(&spaced, 120).contains("tok"), "{}", text_markup_to(&spaced, 120));
        // In a pattern, the cut side says its length.
        assert_eq!(cut_value(&Some(long.clone()), "a", false), format!("<code class=\"a\">{}<span class=\"ell\" aria-hidden=\"true\">…</span></code><span class=\"len\">3,000 characters</span>", "a".repeat(120)));
        assert_eq!(cut_value(&Some(long.clone()), "a", true), plain_value(&Some(long), "a"));
        assert_eq!((thousands(7), thousands(1000), thousands(1_234_567)), ("7".into(), "1,000".into(), "1,234,567".into()));
    }

    #[test]
    fn the_unlock_page_shows_no_change_data_and_has_no_script() {
        let html = unlock_page("tok\"en", "/changes/x", Some("That passphrase is not right."));
        assert_eq!(html.matches("class=\"mark\"").count(), 1, "one mark, in the bar (design section 24.13, S15)");
        assert!(html.contains("action=\"/unlock\""));
        assert!(html.contains("value=\"tok&quot;en\""));
        assert!(!html.to_ascii_lowercase().contains("<script"));
        assert!(!html.contains("name=\"digest\""));
        assert!(html.contains("<title>Wrong passphrase · Unlock · Chopmark</title>"));
        assert_eq!(html.matches("<h1").count(), 1);
        assert_eq!(html.matches("<main").count(), 1);
    }

    #[test]
    fn an_address_that_is_not_there_has_the_unlock_shell_and_names_nothing_private() {
        // Design section 24.13, S10.
        let html = not_found_page();
        assert!(html.starts_with("<!doctype html>\n<html lang=\"en\">"));
        assert!(html.contains("<title>Not found · Chopmark</title>"));
        assert!(html.contains("<h1 class=\"h1\">Not found</h1>"));
        assert!(html.contains("<a class=\"brand\" href=\"/\">"));
        assert_eq!(html.matches("<a ").count(), 3, "the skip link, the brand and one way back");
        assert!(html.contains("<a href=\"/\">Back to Chopmark</a>"));
        for private in ["class=\"dbl\"", "class=\"nav\"", "/s/", "Lock"] {
            assert!(!html.contains(private), "{private}");
        }
    }

    #[test]
    fn the_inbox_has_one_heading_when_it_has_one_list_and_history_one_count_on_one_page() {
        // Design section 24.13, S5 and S9.
        let db = crate::store::tests::sample("00000000-0000-4000-8000-000000000001", Status::Pending, "2026-12-12T00:00:00.000Z").database;
        let shell = Shell { root: "./", csrf: "t", database: &db, waiting: 2, place: Place::Inbox };
        let now = ms_from_iso("2026-12-16T12:00:00.000Z").unwrap();
        let waiting = vec![summary("00000000-0000-4000-8000-000000000002", None, Status::Pending, "2026-12-16T10:00:00.000Z")];
        let html = inbox_page(&shell, &waiting, &[], 0, now);
        assert!(html.contains("<div class=\"hg\"><h1 class=\"h1\">1 waiting for review</h1><span class=\"meta\">Newest first</span></div>"), "{html}");
        assert!(!html.contains("<h2"), "no second heading that says the same");
        let attention = vec![summary("00000000-0000-4000-8000-000000000003", None, Status::Stale, "2026-12-16T10:00:00.000Z")];
        let html = inbox_page(&shell, &waiting, &attention, 1, now);
        assert!(html.contains("<h1 class=\"h1\">1 waiting for review <span class=\"dot\" aria-hidden=\"true\">·</span> 1 needs attention</h1>"), "{html}");
        let html = history_page(&shell, Listing::All, 1, 1, &waiting, 30, now);
        assert!(html.contains("<p class=\"paging meta\">1 change</p>"));
        assert!(!html.contains("Previous") && !html.contains("Next"));
        assert!(html.contains("<table class=\"tbl ht\" aria-labelledby=\"history-h\" role=\"table\">"));
        assert!(html.contains("<td class=\"id\" role=\"cell\"><code>00000000</code>"));
        assert!(html.contains("<td class=\"st\" role=\"cell\"><span class=\"badge badge-pending\">Pending</span></td>"), "no empty glyph");
    }

    #[test]
    fn the_waiting_list_has_no_badge_and_needs_attention_and_history_have_one_per_row() {
        // Design section 24.14, D4: every row of the Waiting list is Pending and its heading says
        // so once; the statuses differ in Needs attention and History.
        let db = crate::store::tests::sample("00000000-0000-4000-8000-000000000001", Status::Pending, "2026-12-12T00:00:00.000Z").database;
        let shell = Shell { root: "./", csrf: "t", database: &db, waiting: 3, place: Place::Inbox };
        let now = ms_from_iso("2026-12-16T12:00:00.000Z").unwrap();
        let waiting: Vec<ChangeSummary> = (2..5).map(|i| summary(&format!("00000000-0000-4000-8000-00000000000{i}"), None, Status::Pending, "2026-12-16T10:00:00.000Z")).collect();
        let attention = vec![
            summary("00000000-0000-4000-8000-000000000006", None, Status::Stale, "2026-12-16T10:00:00.000Z"),
            summary("00000000-0000-4000-8000-000000000007", None, Status::Unknown, "2026-12-16T10:00:00.000Z"),
        ];
        for attention in [&attention[..0], &attention[..]] {
            let html = inbox_page(&shell, &waiting, attention, attention.len(), now);
            let list = &html[html.find("data-list=\"pending\"").unwrap()..];
            let list = &list[..list.find("</ul>").unwrap()];
            assert_eq!(list.matches("<a class=\"irow wait\"").count(), 3, "{list}");
            assert!(!list.contains("class=\"badge"), "no badge in the Waiting list: {list}");
            if !attention.is_empty() {
                let needs = &html[html.find("id=\"needs\"").unwrap()..];
                let needs = &needs[..needs.find("</section>").unwrap()];
                assert_eq!(needs.matches("<a class=\"irow\" ").count(), 2);
                assert_eq!(needs.matches("<span class=\"badge ").count(), 2, "one badge per row in Needs attention: {needs}");
                assert!(needs.contains("<span class=\"badge badge-stale\">Stale</span>") && needs.contains(">?</span>Unknown</span>"));
            }
        }
        let all: Vec<ChangeSummary> = waiting.iter().chain(attention.iter()).cloned().collect();
        let html = history_page(&shell, Listing::All, 1, all.len(), &all, 30, now);
        assert_eq!(html.matches("<tr class=\"r\" role=\"row\">").count(), 5);
        assert_eq!(html.matches("<td class=\"st\" role=\"cell\"><span class=\"badge ").count(), 5, "one badge per row in History");
    }

    #[test]
    fn a_carriage_return_is_written_as_a_character_reference() {
        // Design section 24.12: a literal CR would be read as a line feed by the parser.
        assert_eq!(esc("a\rb"), "a&#13;b");
        assert!(text_markup("a\rb").contains("<span class=\"vh\">&#13;</span>"));
        assert!(!cell_markup(&Some("x\r\ny".into())).contains('\r'));
        assert!(!name_markup("odd\rname").contains('\r'));
    }

    #[test]
    fn a_stale_change_says_one_sentence_and_history_filtered_to_attention_says_so() {
        // Design section 24.15, S5 and S13.
        let db = crate::store::tests::sample("00000000-0000-4000-8000-000000000001", Status::Pending, "2026-12-12T00:00:00.000Z").database;
        let now = ms_from_iso("2026-12-16T12:00:00.000Z").unwrap();
        let stale = vec![summary("00000000-0000-4000-8000-000000000006", None, Status::Stale, "2026-12-16T10:00:00.000Z")];
        let said = "A row or the table changed after the agent proposed this. Nothing was written.";
        let inbox = inbox_page(&Shell { root: "./", csrf: "t", database: &db, waiting: 0, place: Place::Inbox }, &[], &stale, 1, now);
        let shell = Shell { root: "./", csrf: "t", database: &db, waiting: 0, place: Place::History };
        let history = history_page(&shell, Listing::All, 1, 1, &stale, 30, now);
        for html in [&inbox, &history] {
            assert_eq!(html.matches(said).count(), 1, "{html}");
            assert!(!html.contains("Stale: not applied"));
        }
        // Filtered to what needs attention: the count says so and leads back to all.
        let attention = history_page(&shell, Listing::Attention, 1, 1, &stale, 30, now);
        assert!(attention.contains("<p class=\"paging meta\">1 change needs attention <span class=\"dot\" aria-hidden=\"true\">·</span> <a href=\"./history\">Show all</a></p>"), "{attention}");
        let two: Vec<ChangeSummary> = (6..8).map(|i| summary(&format!("00000000-0000-4000-8000-00000000000{i}"), None, Status::Stale, "2026-12-16T10:00:00.000Z")).collect();
        assert!(history_page(&shell, Listing::Attention, 1, 2, &two, 30, now).contains(">2 changes need attention <span class=\"dot\" aria-hidden=\"true\">·</span> <a href=\"./history\">Show all</a></p>"));
        assert!(history_page(&shell, Listing::Attention, 1, 60, &two, 30, now).contains("<span>1 to 2 of 60 need attention <span class=\"dot\" aria-hidden=\"true\">·</span> <a href=\"./history\">Show all</a></span>"));
        assert!(!history.contains("need attention") && !history.contains("Show all"), "not on the unfiltered list");
    }

    fn summary(id: &str, undo_of: Option<&str>, status: Status, at: &str) -> ChangeSummary {
        let mut change = crate::store::tests::sample(id, status, at);
        change.kind = if undo_of.is_some() { "undo" } else { "change" }.into();
        change.undo_of = undo_of.map(str::to_string);
        change.reason = format!("Reason of {id}.");
        ChangeSummary::of(&change, 0)
    }

    #[test]
    fn history_shows_every_change_once_and_an_undo_of_an_undo_as_its_own_row() {
        // Design section 24.12: A, B an undo of A, C an undo of B, all on one page.
        let db = crate::store::tests::sample("00000000-0000-4000-8000-000000000001", Status::Pending, "2026-12-12T00:00:00.000Z").database;
        let shell = Shell { root: "./", csrf: "t", database: &db, waiting: 0, place: Place::History };
        let a = "aaaaaaaa-0000-4000-8000-000000000001";
        let b = "bbbbbbbb-0000-4000-8000-000000000002";
        let c = "cccccccc-0000-4000-8000-000000000003";
        let items = vec![
            summary(c, Some(b), Status::Pending, "2026-12-16T10:03:00.000Z"),
            summary(b, Some(a), Status::Applied, "2026-12-16T10:02:00.000Z"),
            summary(a, None, Status::Applied, "2026-12-16T10:01:00.000Z"),
        ];
        let html = history_page(&shell, Listing::All, 1, 3, &items, 30, ms_from_iso("2026-12-16T12:00:00.000Z").unwrap());
        for id in [a, b, c] {
            assert_eq!(html.matches(&format!("href=\"./changes/{id}\"")).count(), 1, "{id} once: {html}");
        }
        assert!(html.contains("undoes <code class=\"v\">bbbbbbbb</code>"), "{html}");
    }

    #[test]
    fn needs_attention_shows_at_most_50_and_says_how_many_more() {
        let db = crate::store::tests::sample("00000000-0000-4000-8000-000000000001", Status::Pending, "2026-12-12T00:00:00.000Z").database;
        let shell = Shell { root: "./", csrf: "t", database: &db, waiting: 0, place: Place::Inbox };
        let attention: Vec<ChangeSummary> = (0..60).map(|i| summary(&format!("00000000-0000-4000-8000-{i:012}"), None, Status::Stale, "2026-12-16T10:00:00.000Z")).collect();
        let html = inbox_page(&shell, &[], &attention, attention.len(), ms_from_iso("2026-12-16T12:00:00.000Z").unwrap());
        assert_eq!(html.matches("<a class=\"irow\"").count(), 50);
        assert!(html.contains("10 more need attention."), "{html}");
        assert!(html.contains("<a href=\"./history?status=attention\">See them in History</a>"));
    }

    #[test]
    fn local_times_and_ages_read_plainly() {
        use crate::util::local_time_with_offset;
        let t = local_time_with_offset(ms_from_iso("2026-12-14T08:30:00.000Z").unwrap(), 19_800);
        assert_eq!((t.year, t.month, t.day, t.hour, t.minute, t.weekday), (2026, 12, 14, 14, 0, 1));
        let today = local_time_with_offset(ms_from_iso("2026-12-16T08:30:00.000Z").unwrap(), 19_800);
        assert_eq!(day_label(&t, &today), "Monday 14 December");
        assert_eq!(day_label(&today, &today), "Today");
        let now = ms_from_iso("2026-12-16T14:06:00.000Z").unwrap();
        assert_eq!(ago("2026-12-16T14:02:00.000Z", now), "4 minutes ago");
        assert_eq!(ago("2026-12-16T12:31:00.000Z", now), "1 hour 35 minutes ago");
        assert_eq!(ago("2026-12-16T14:05:30.000Z", now), "just now");
        assert_eq!(ago("2026-12-13T14:06:00.000Z", now), "3 days ago");
    }
}
