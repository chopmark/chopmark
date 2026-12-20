// What every page of the review app writes values with (design sections 24.3 and 26): the
// escaping, the token for what cannot be seen, the notes on a value, names, statuses and
// times. The pages themselves are in app.rs (the shell, Unlock, the lists) and detail.rs (a
// change and its decision bar). Every value placed in the markup goes through `esc`, which
// escapes & < > " and ', or through `text_markup`. Database values are never trusted.

use crate::flags::Side;
use crate::model::{Action, Status};
use crate::model::Cell;
use crate::util::{LocalTime, local_time, ms_from_iso};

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


/// The code points of `chars` as chips, joined as a sentence lists them ("U+200B and U+202E"),
/// with no bracket or comma around a chip (design section 26.14, craft S6). `end` (a full stop)
/// stays on one line with the last chip, so it never starts a line of its own.
pub fn listed_tokens(chars: &[char], end: &str) -> String {
    let n = chars.len();
    chars
        .iter()
        .enumerate()
        .map(|(i, c)| {
            let chip = format!("<span class=\"tok\">{}</span>", code_point(*c));
            let joint = if i + 2 == n { " and " } else if i + 1 < n { ", " } else { "" };
            if i + 1 == n && !end.is_empty() { format!("<span class=\"nw\">{chip}{end}</span>") } else { format!("{chip}{joint}") }
        })
        .collect()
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
pub fn script(c: char) -> &'static str {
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

/// The first `limit` characters of a text that is meant to be one line (the agent's name,
/// design section 26.13), marked as `text_markup` marks them, with a line break shown as its
/// token too.
pub fn line_markup_to(text: &str, limit: usize) -> String {
    markup_to(text, limit, false)
}

/// The first `limit` characters of `text`, marked as `text_markup` marks them in the whole
/// text (white space at the cut is not the end of the value).
fn text_markup_to(text: &str, limit: usize) -> String {
    markup_to(text, limit, true)
}

/// `lines`: a line break stays a line break; otherwise it is a token like any control character.
fn markup_to(text: &str, limit: usize, lines: bool) -> String {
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
        if (c != '\n' || !lines) && in_table(crate::unicode_tables::UNSEEN, c) {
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

/// "This text holds a character that does not show: U+200B." for the text, the text
/// before, or both (design sections 22.7 and 24.12).
pub fn unseen_words(chars: &[char], side: Side) -> String {
    let what = if chars.len() == 1 { "a character that does not show" } else { "characters that do not show" };
    let who = match side {
        Side::This => "This text holds",
        Side::Before => "The text before holds",
        Side::Both => "Before and after hold",
    };
    format!("{who} {what}: {}", listed_tokens(chars, "."))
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

/// "`pаypal` mixes Latin and Cyrillic letters: the `а` is the Cyrillic letter U+0430." for the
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
    // "the а is the Cyrillic letter U+0430": no bracket or comma around a chip (craft S6).
    let n = chars.len();
    let letters: Vec<String> = chars
        .iter()
        .enumerate()
        .map(|(i, c)| format!("the {} is the {} letter {}", glyph_token(*c), script(*c), listed_tokens(&[*c], if i + 1 == n { "." } else { "" })))
        .collect();
    let verb = if words.len() == 1 { "mixes" } else { "mix" };
    let what = format!("{verb} Latin and {} letters: {}", scripts.join(" and "), listed(&letters));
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
#[cfg(test)]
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

/// The same markup with a place to break the line after each "." and "_" of its text, so a
/// long name wraps at its parts rather than mid-word (craft S9 and S13). `<wbr>` adds no
/// character: the element's text is still exactly the name. Tags are left as they are; a token
/// holds no "." or "_" in its attributes.
pub fn with_breaks(markup: &str) -> String {
    let mut out = String::with_capacity(markup.len() + 16);
    let mut in_tag = false;
    for c in markup.chars() {
        out.push(c);
        match c {
            '<' => in_tag = true,
            '>' => in_tag = false,
            '.' | '_' if !in_tag => out.push_str("<wbr>"),
            _ => {}
        }
    }
    out
}

/// A name, already as Chopmark shows it, in one element that keeps its spaces as they
/// are, as a value's does (design section 23.17, T7), with the token in place for what
/// does not show.
pub fn shown_markup(shown: &str) -> String {
    format!("<span class=\"name\">{}</span>", text_markup(shown))
}

/// Text that goes where no token can be drawn (design section 26.14): a page's title, an
/// `aria-label` or `title`, the live region, a text the Copy buttons put on the clipboard, a
/// command to paste into a terminal. Each control character (a line break and a tab
/// included), each character that does not show, each character that changes the direction
/// of text and each look-alike letter inside a Latin word is written as a text token,
/// `<U+202E>`, as the terminal output writes it (`term::visible`). Everything else is kept.
/// The result is plain text: it is escaped where it is placed. Applying it twice is the same
/// as once.
pub fn plain_tokens(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mixed = mixed_positions(&chars);
    let mut out = String::with_capacity(text.len());
    for (i, c) in chars.iter().enumerate() {
        if crate::term::needs_token(*c) {
            out.push_str(&crate::term::visible(&c.to_string()));
        } else if in_table(crate::unicode_tables::UNSEEN, *c) || mixed[i] {
            out.push_str(&format!("<U+{:04X}>", *c as u32));
        } else {
            out.push(*c);
        }
    }
    out
}

/// Whether `plain_tokens` would change a text.
pub fn needs_plain_tokens(text: &str) -> bool {
    plain_tokens(text) != text
}




/// The characters of a name that do not show (design section 23.16, S5): those a value is
/// flagged for, and a space or other white space at either end of the name.
pub fn name_unseen(name: &str) -> Vec<char> {
    let mut out = unseen_characters(name);
    // A set beside the list, so that the work is not quadratic in the number of names (the
    // order, and so the page, is the list's).
    let mut listed: std::collections::HashSet<char> = out.iter().copied().collect();
    for c in name.chars().take_while(|c| c.is_whitespace()).chain(name.chars().rev().take_while(|c| c.is_whitespace())) {
        if listed.insert(c) {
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

/// Whether one character is of those `unseen_characters` lists (tab and line feed are not; the
/// terminal writes them as tokens anyway).
pub fn is_unseen(c: char) -> bool {
    c != '\t' && c != '\n' && in_table(crate::unicode_tables::UNSEEN, c)
}

/// A text for the terminal with each character that does not show (`is_unseen`) written as its
/// token, `<U+XXXX>`, as the terminal writes a control character (ruling C8 of round P3). Every
/// other character is kept; `term::visible` still writes the controls as tokens when the line is
/// written. Applying it twice is the same as once.
pub fn unseen_tokens(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if is_unseen(c) && !crate::term::needs_token(c) {
            out.push_str(&format!("<U+{:04X}>", c as u32));
        } else {
            out.push(c);
        }
    }
    out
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



/// "14:02" in local time.
pub fn hour_minute(iso: &str) -> String {
    match local(iso) {
        Some(t) => format!("{:02}:{:02}", t.hour, t.minute),
        None => esc(iso),
    }
}

/// "just now", "4 min ago", "2 h ago", "3 d ago": the list's own short form, with "ago"
/// (design section 26.14, craft S15).
pub fn ago(iso: &str, now_ms: i64) -> String {
    let Some(then) = ms_from_iso(iso) else { return String::new() };
    let s = (now_ms - then).max(0) / 1000;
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

/// The heading of a day in History: "Today", "Yesterday", "Monday 14 December".
pub fn day_label(t: &LocalTime, today: &LocalTime) -> String {
    match today.days - t.days {
        0 => "Today".into(),
        1 => "Yesterday".into(),
        _ if t.year == today.year => format!("{} {} {}", DAYS[t.weekday as usize], t.day, MONTHS[(t.month - 1) as usize]),
        _ => format!("{} {} {} {}", DAYS[t.weekday as usize], t.day, MONTHS[(t.month - 1) as usize], t.year),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn r3_7_a_names_unseen_characters_keep_their_order_and_come_once() {
        assert_eq!(name_unseen(" a\u{200B}b \u{200B}"), vec!['\u{200B}', ' ']);
        assert_eq!(name_unseen("\u{2003}x\u{00A0}"), vec!['\u{2003}', '\u{00A0}']);
        assert_eq!(name_unseen("plain"), Vec::<char>::new());
        let long: String = std::iter::repeat_n("\u{200B} ", 5000).collect();
        assert_eq!(name_unseen(&long), vec!['\u{200B}', ' ']);
    }

    #[test]
    fn text_where_no_token_can_be_drawn_writes_text_tokens_as_the_terminal_does() {
        // Design section 26.14: control, hidden, direction-changing and look-alike characters.
        assert_eq!(plain_tokens("a\u{202E}b"), "a<U+202E>b");
        assert_eq!(plain_tokens("acme\u{E0049}\u{1b}[201~\necho"), "acme<U+E0049><U+001B>[201~<U+000A>echo");
        assert_eq!(plain_tokens("z\u{200B}w\tq\r"), "z<U+200B>w<U+0009>q<U+000D>");
        assert_eq!(plain_tokens("p\u{0430}ypal"), "p<U+0430>ypal", "a Cyrillic letter in a Latin word");
        assert_eq!(plain_tokens("Москва"), "Москва", "a word wholly in one alphabet is kept");
        assert_eq!(plain_tokens("public.customers 東京 😀"), "public.customers 東京 😀");
        for t in ["a\u{202E}b", "x\u{2066}y\u{2069}", "n\u{00A0}b"] {
            assert_eq!(plain_tokens(&plain_tokens(t)), plain_tokens(t), "twice is once");
            assert!(needs_plain_tokens(t));
        }
        // The same token as the terminal writes for what both cover.
        assert_eq!(plain_tokens("\u{1b}\u{202E}\u{2028}"), crate::term::visible("\u{1b}\u{202E}\u{2028}"));
    }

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
        // The name as shown keeps its quotes and its space; its flag is in the flagged values
        // (detail.rs, design section 26.6).
        assert_eq!(shown_markup(&crate::sql::shown_name("accounts ")), "<span class=\"name\">&quot;accounts &quot;</span>");
    }

    #[test]
    fn unseen_characters_are_named_beside_the_exact_text() {
        assert_eq!(unseen_characters("pro"), Vec::<char>::new());
        assert_eq!(unseen_characters("line one\nline two\tend Zürich 東京 😀"), Vec::<char>::new());
        assert_eq!(unseen_characters("pro\u{200b}"), vec!['\u{200b}']);
        assert_eq!(unseen_characters("\u{202e}gnp.exe\u{a0}\u{202e}\r"), vec!['\u{202e}', '\u{a0}', '\r']);
        assert_eq!(
            cell_markup(&Some("pro\u{200b}".into())),
            "<code data-text=\"\">pro<span class=\"tok\" data-u=\"U+200B\" title=\"a character that does not show\"><span class=\"vh\">\u{200b}</span></span></code><span class=\"note flag\" data-unseen=\"U+200B\">This text holds a character that does not show: <span class=\"nw\"><span class=\"tok\">U+200B</span>.</span></span>"
        );
        // The chips are listed as a sentence lists words, with no bracket or comma around a
        // chip, and the full stop never comes loose from the last one (design section 26.14,
        // craft S6); a line may still break between chips, so a long list fits a phone.
        assert_eq!(
            unseen_words(&['\u{200b}', '\u{202e}', '\u{2060}'], Side::This),
            "This text holds characters that do not show: <span class=\"tok\">U+200B</span>, <span class=\"tok\">U+202E</span> and <span class=\"nw\"><span class=\"tok\">U+2060</span>.</span>"
        );
        assert!(!unseen_words(&['\u{200b}', '\u{202e}'], Side::Both).contains('('), "no bracket around a chip");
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
            "<span class=\"note flag\" data-mixed=\"U+0430\"><code>p{glyph}ypal</code> mixes Latin and Cyrillic letters: the {glyph} is the Cyrillic letter <span class=\"nw\"><span class=\"tok\">U+0430</span>.</span></span>"
        )));
        let both = mixed_words(&["p\u{430}ypal and \u{391}dmin"], &['\u{430}', '\u{391}'], Side::Before);
        assert!(both.starts_with("The value before holds <code>p"), "{both}");
        assert!(both.contains("dmin</code>, which mix Latin and Cyrillic and Greek letters: the "), "{both}");
        assert!(both.contains("is the Cyrillic letter <span class=\"tok\">U+0430</span> and the "), "{both}");
        assert!(both.ends_with("is the Greek letter <span class=\"nw\"><span class=\"tok\">U+0391</span>.</span>"), "{both}");
        let many = mixed_words(&["p\u{430}y b\u{430}y c\u{430}y d\u{430}y e\u{430}y"], &['\u{430}'], Side::This);
        assert!(many.contains("</code> and 2 more words mix Latin and Cyrillic letters"), "{many}");
        assert!(mixed_words(&["p\u{430}y"], &['\u{430}'], Side::This).starts_with("<code>p<span class=\"tokg\""));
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
    fn a_carriage_return_is_written_as_a_character_reference() {
        // Design section 24.12: a literal CR would be read as a line feed by the parser.
        assert_eq!(esc("a\rb"), "a&#13;b");
        assert!(text_markup("a\rb").contains("<span class=\"vh\">&#13;</span>"));
        assert!(!cell_markup(&Some("x\r\ny".into())).contains('\r'));
        assert!(!shown_markup("odd\rname").contains('\r'));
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
        assert_eq!(ago("2026-12-16T14:02:00.000Z", now), "4 min ago");
        assert_eq!(ago("2026-12-16T12:31:00.000Z", now), "1 h ago");
        assert_eq!(ago("2026-12-16T14:05:30.000Z", now), "just now");
        assert_eq!(ago("2026-12-13T14:06:00.000Z", now), "3 d ago");
    }
}
