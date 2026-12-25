// What Chopmark prints in the terminal, and how (design section 25).
//
// One layout, with or without styling: structure comes from words, blank lines
// and two-space indents. Styling (bold, and one green) is added only when the
// stream is a terminal, NO_COLOR is not set, and TERM names a terminal that is
// not "dumb"; each stream decides for itself, once.
//
// Every line goes out through a Printer. Its text is passed through `visible`
// before it is written, so a name, a message or a path from the database or from a
// file cannot move the cursor, clear the screen or start a line of its own: a
// control character, or a character that reorders text or does not show, is written as
// a token such as <U+001B>. In a line that is not prose (a command, a path or SQL to
// copy) a character that only does not show is kept, so that what is copied is what was
// meant. Prose is wrapped when it is written, to the width of that stream.
// Escape codes are added last, and only by this module.

use std::io::{IsTerminal, Write};
use std::path::Path;
use std::sync::OnceLock;

/// The widest a terminal is taken to be: prose wraps at the smaller of the
/// terminal's width and this, less 2.
pub const MAX_WIDTH: usize = 80;

const BOLD: &str = "\x1b[1m";
const GREEN: &str = "\x1b[32m";
const RESET: &str = "\x1b[0m";

/// How one stream is written: with styling or without, whether the locale can show
/// the check mark, and how wide prose may be.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Style {
    pub styled: bool,
    pub utf8: bool,
    pub width: usize,
}

impl Style {
    /// No styling, the check mark as it is, and the width of a pipe.
    #[cfg(test)]
    pub const PLAIN: Style = Style { styled: false, utf8: true, width: MAX_WIDTH - 2 };

    /// The style of standard output, decided once.
    pub fn out() -> Style {
        static OUT: OnceLock<Style> = OnceLock::new();
        *OUT.get_or_init(|| for_stream(std::io::stdout().is_terminal(), 1))
    }

    /// The style of an open terminal that is neither.
    #[cfg_attr(not(feature = "mysql"), allow(dead_code))]
    pub fn of_terminal(fd: i32) -> Style {
        for_stream(true, fd)
    }

    /// The style of standard error, decided once, apart from standard output.
    pub fn err() -> Style {
        static ERR: OnceLock<Style> = OnceLock::new();
        *ERR.get_or_init(|| for_stream(std::io::stderr().is_terminal(), 2))
    }
}

fn for_stream(is_terminal: bool, fd: i32) -> Style {
    let columns = if is_terminal { terminal_columns(fd) } else { None };
    Style { styled: decide_for(is_terminal), utf8: locale_is_utf8(), width: prose_width(columns) }
}

/// The width prose wraps at: the smaller of the terminal's width and 80, less 2. A
/// stream that is not a terminal counts as 80 columns.
pub fn prose_width(columns: Option<usize>) -> usize {
    columns.unwrap_or(MAX_WIDTH).min(MAX_WIDTH).saturating_sub(2).max(20)
}

#[cfg(unix)]
fn terminal_columns(fd: i32) -> Option<usize> {
    // SAFETY: TIOCGWINSZ fills a winsize struct for a descriptor that is a terminal; zeroed is valid.
    let mut size: libc::winsize = unsafe { std::mem::zeroed() };
    let ok = unsafe { libc::ioctl(fd, libc::TIOCGWINSZ, &mut size) } == 0;
    (ok && size.ws_col > 0).then_some(size.ws_col as usize)
}

#[cfg(not(unix))]
fn terminal_columns(_fd: i32) -> Option<usize> {
    None
}

fn env(name: &str) -> Option<String> {
    std::env::var_os(name).map(|v| v.to_string_lossy().into_owned())
}

fn decide_for(is_terminal: bool) -> bool {
    decide(is_terminal, env("NO_COLOR").as_deref(), env("TERM").as_deref())
}

/// Whether a stream is styled: it is a terminal, NO_COLOR is unset or empty (as the
/// NO_COLOR convention says), and TERM is set, not empty and not "dumb".
pub fn decide(is_terminal: bool, no_color: Option<&str>, term: Option<&str>) -> bool {
    is_terminal && no_color.is_none_or(str::is_empty) && term.is_some_and(|t| !t.is_empty() && t != "dumb")
}

fn locale_is_utf8() -> bool {
    utf8_locale(env("LC_ALL").as_deref(), env("LC_CTYPE").as_deref(), env("LANG").as_deref())
}

/// Whether the locale's characters are UTF-8: the first of LC_ALL, LC_CTYPE and LANG
/// that is set and not empty decides, as POSIX says. None set: not UTF-8.
pub fn utf8_locale(lc_all: Option<&str>, lc_ctype: Option<&str>, lang: Option<&str>) -> bool {
    [lc_all, lc_ctype, lang].into_iter().flatten().find(|v| !v.is_empty()).is_some_and(|v| {
        let v = v.to_ascii_lowercase();
        v.contains("utf-8") || v.contains("utf8")
    })
}

/// Characters that are written as a token: every control character (line breaks,
/// tabs and escapes included), the characters that reorder text on screen, and the
/// Unicode line and paragraph separators. The review page and the SQL quoting use this
/// set; what the terminal shows of a name or a sentence uses the wider `hidden`.
pub fn needs_token(c: char) -> bool {
    c.is_control() || matches!(c, '\u{061C}' | '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}' | '\u{2028}' | '\u{2029}')
}

/// Characters a person cannot see for what they are: those of `needs_token`, and those that
/// show as blank or not at all (`page::is_unseen`). With them a name could read as a sentence
/// with gaps, or as another name (ruling R6-17).
pub fn hidden(c: char) -> bool {
    needs_token(c) || crate::page::is_unseen(c)
}

/// The one function every text passes through on its way to the terminal: each character that
/// is `hidden` becomes `<U+XXXX>`. A text that holds no such character is unchanged, so
/// applying it twice is the same as once, and a message built with `quoted` (for the agent and
/// for the terminal alike) passes as it is.
pub fn visible(text: &str) -> String {
    tokens(text, hidden)
}

/// A text that holds names, made visible once and for all: as `visible`, and where a name itself
/// holds the text of a token, its `<` is written as a token too, so that `<U+000A>` always stands for
/// a line break and two names never show the same (ruling R7-TOKEN-1). Applied to a name as it is, and
/// only once; what it gives passes `visible` unchanged.
pub fn once(text: &str) -> String {
    visible(&own_tokens(text))
}

/// The first token `once` writes for a text, if it writes any.
#[cfg_attr(not(feature = "mysql"), allow(dead_code))]
pub fn first_token(text: &str) -> Option<String> {
    let found = text.char_indices().find(|(at, c)| hidden(*c) || token_text(&text[*at..]))?.1;
    Some(format!("<U+{:04X}>", found as u32))
}

/// Whether a text begins with what reads as a token.
fn token_text(text: &str) -> bool {
    text.strip_prefix("<U+").and_then(|t| t.split_once('>')).is_some_and(|(code, _)| (4..=6).contains(&code.len()) && code.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// `<U+XXXX>` as text, its `<` written as the token of `<`. Every other `<` stays.
fn own_tokens(text: &str) -> String {
    text.char_indices().map(|(at, c)| if token_text(&text[at..]) { "<U+003C>".to_string() } else { c.to_string() }).collect()
}

fn tokens(text: &str, as_token: fn(char) -> bool) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if as_token(c) {
            out.push_str(&format!("<U+{:04X}>", c as u32));
        } else {
            out.push(c);
        }
    }
    out
}

/// A name from the database as a message shows it, to a person or to the agent: in
/// double quotes, inner double quotes doubled, and every `hidden` character as its token.
pub fn quoted(name: &str) -> String {
    format!("\"{}\"", once(name).replace('"', "\"\""))
}

/// The name of a user, a database or a table that the server gave, in a sentence `wrap` lays out:
/// as it is, and in double quotes (inner ones doubled) when it holds a space or a quote mark, so
/// that the sentence is never broken inside it and no run of its spaces is folded (design section
/// 35). Characters that do not show are written as tokens by the line itself.
pub fn name(text: &str) -> String {
    let shown = own_tokens(text);
    if text.is_empty() || text.contains([' ', '"', '`', '\'']) { format!("\"{}\"", shown.replace('"', "\"\"")) } else { shown }
}

/// For each character of a sentence, whether it stands inside quotes, the marks included: double
/// quotes, the backquotes MySQL's names are written in, and the single quotes a server's message
/// puts around a name. A mark with no other to close it is an ordinary character. A single quote
/// is also an apostrophe: it opens only after a character that is no letter or digit, and closes
/// only before one.
fn in_quotes(chars: &[char]) -> Vec<bool> {
    let word = |c: Option<&char>| c.is_some_and(|c| c.is_alphanumeric());
    let mut inside = vec![false; chars.len()];
    let mut i = 0;
    while i < chars.len() {
        let mark = chars[i];
        let opens = matches!(mark, '"' | '`') || (mark == '\'' && !(i > 0 && word(chars.get(i - 1))));
        let end = if opens { (i + 1..chars.len()).find(|&j| chars[j] == mark && (mark != '\'' || !word(chars.get(j + 1)))) } else { None };
        if let Some(end) = end {
            inside[i..=end].fill(true);
            i = end;
        }
        i += 1;
    }
    inside
}

/// Whether a value can stand in a sentence without quotes: it cannot read as more than one word.
fn ordinary(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|b| b.is_ascii_alphanumeric() || b"_-.:/@".contains(&b))
}

/// A value from `config.json`, the marker or a record, in a sentence for the terminal: as it is
/// when it is ordinary, else `quoted`. Such a file can come with a cloned repository, so its text
/// is never shown as words of Chopmark's own (ruling R6-17).
pub fn value(text: &str) -> String {
    if ordinary(text) { text.to_string() } else { quoted(text) }
}

/// The label of a database, `<name> on <host>:<port>`, by the same rule: it stays without quotes
/// when it has the form Chopmark gives it and each of its values is ordinary.
pub fn label(text: &str) -> String {
    let address = |place: &str| place.strip_prefix('[').and_then(|p| p.split_once("]:")).is_some_and(|(ip, port)| ordinary(ip) && ordinary(port));
    let own_form = |(name, place): (&str, &str)| ordinary(name) && (ordinary(place) || address(place) || place == "localhost (socket)");
    if text.split_once(" on ").is_some_and(own_form) { text.to_string() } else { value(text) }
}

/// How many columns a text takes once it is visible (one per character).
pub fn width(text: &str) -> usize {
    visible(text).chars().count()
}

/// What a piece of a line is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Plain,
    /// A section's heading, or an error's first line: bold.
    Heading,
    /// A command or a value the person should copy: bold.
    Command,
    /// SQL shown to be read before it runs, not to be copied: every `hidden` character in it is
    /// written as its token, as in prose (design section 35).
    #[cfg_attr(not(feature = "mysql"), allow(dead_code))]
    Sql,
    /// The done mark: a green check, or "ok" where the locale is not UTF-8.
    Mark,
}

/// One line of output as it is built: a lead that is never broken (an indent, a
/// label and its padding), then pieces of text, each of one kind. The text is as it
/// came, from Chopmark or from the database; it is made visible when it is written.
/// When `hang` is set the pieces are prose: they wrap to the stream's width, each
/// further line starting with `hang` spaces.
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct Line {
    pub lead: String,
    pub pieces: Vec<(Kind, String)>,
    pub hang: Option<usize>,
}

impl Line {
    pub fn blank() -> Line {
        Line::default()
    }

    pub fn of(kind: Kind, text: impl Into<String>) -> Line {
        Line { lead: String::new(), pieces: vec![(kind, text.into())], hang: None }
    }

    pub fn plain(text: impl Into<String>) -> Line {
        Line::of(Kind::Plain, text)
    }

    pub fn heading(text: impl Into<String>) -> Line {
        Line::of(Kind::Heading, text)
    }

    /// A line that says something is done: the mark, a space, the sentence.
    pub fn done(text: impl Into<String>) -> Line {
        Line { lead: String::new(), pieces: vec![(Kind::Mark, String::new()), (Kind::Plain, format!(" {}", text.into()))], hang: None }
    }

    /// `indent` spaces, then a command or value to copy, alone on its line, never broken.
    pub fn command(indent: usize, text: impl Into<String>) -> Line {
        Line { lead: " ".repeat(indent), pieces: vec![(Kind::Command, text.into())], hang: None }
    }

    /// The line as it is written, as one or more lines without their line breaks:
    /// wrapped when it is prose, every piece made visible, then styled.
    pub fn render_lines(&self, style: Style) -> Vec<String> {
        // A line that is not prose can be there to be copied (a command, SQL, JSON): a character
        // that only does not show stays in it, or the copy would name something else.
        let shown = |kind: Kind, text: &str| if kind == Kind::Sql { once(text) } else { tokens(text, if self.hang.is_some() { hidden } else { needs_token }) };
        let visible = |text: &str| shown(Kind::Plain, text);
        let lead = visible(&self.lead);
        let Some(hang) = self.hang.filter(|_| lead.chars().count() + 20 <= style.width) else {
            let mut out = lead;
            for (kind, text) in &self.pieces {
                out.push_str(&styled(*kind, &shown(*kind, text), style));
            }
            return vec![out];
        };
        // Words, each with its kind, split at spaces outside quotes.
        let mut words: Vec<(Kind, String)> = Vec::new();
        let mut start_word = true;
        let (kinds, chars): (Vec<Kind>, Vec<char>) = self.pieces.iter().flat_map(|(kind, text)| visible(text).chars().map(|c| (*kind, c)).collect::<Vec<_>>()).unzip();
        for ((kind, c), quoted) in kinds.into_iter().zip(&chars).zip(in_quotes(&chars)) {
            if *c == ' ' && !quoted {
                start_word = true;
                continue;
            }
            if start_word || words.is_empty() {
                words.push((kind, String::new()));
                start_word = false;
            }
            words.last_mut().expect("a word").1.push(*c);
        }
        let mut lines: Vec<Vec<(Kind, String)>> = vec![Vec::new()];
        let mut indents = vec![lead];
        let mut used = indents[0].chars().count();
        for (kind, word) in words {
            let w = word.chars().count();
            let first_on_line = lines.last().expect("a line").is_empty();
            if !first_on_line && used + 1 + w > style.width {
                lines.push(Vec::new());
                indents.push(" ".repeat(hang));
                used = hang;
            }
            let line = lines.last_mut().expect("a line");
            if !line.is_empty() {
                used += 1;
            }
            used += w;
            line.push((kind, word));
        }
        // No short last line: where a paragraph has more than one line, its last line holds
        // at least two words and eight characters. Words of the line before are carried
        // down, one at a time, while they fit and that line keeps two words (design section
        // 25, rule 8). An address stands alone, as anything to copy does (rule 4).
        let length = |line: &Vec<(Kind, String)>| line.iter().map(|(_, w)| w.chars().count()).sum::<usize>() + line.len().saturating_sub(1);
        let short = |line: &Vec<(Kind, String)>| line.len() < 2 || length(line) < 8;
        let n = lines.len();
        if n >= 2 && !(lines[n - 1].len() == 1 && lines[n - 1][0].1.contains("://")) {
            while short(&lines[n - 1]) && lines[n - 2].len() > 2 {
                let carried = lines[n - 2].last().expect("a word").1.chars().count();
                if hang + carried + 1 + length(&lines[n - 1]) > style.width {
                    break;
                }
                let word = lines[n - 2].pop().expect("a word");
                lines[n - 1].insert(0, word);
            }
        }
        lines
            .into_iter()
            .zip(indents)
            .map(|(words, indent)| {
                // Words of one kind next to each other are styled together, spaces included.
                let mut out = indent;
                let mut run: Option<(Kind, String)> = None;
                for (kind, word) in words {
                    match &mut run {
                        Some((k, text)) if *k == kind => {
                            text.push(' ');
                            text.push_str(&word);
                        }
                        _ => {
                            if let Some((k, text)) = run.take() {
                                out.push_str(&styled(k, &text, style));
                                out.push(' ');
                            }
                            run = Some((kind, word));
                        }
                    }
                }
                if let Some((k, text)) = run {
                    out.push_str(&styled(k, &text, style));
                }
                out
            })
            .collect()
    }

    /// The line as written, with a line break after each line it became.
    pub fn render(&self, style: Style) -> String {
        self.render_lines(style).into_iter().map(|l| l + "\n").collect()
    }
}

/// A visible text with its kind's style.
fn styled(kind: Kind, text: &str, style: Style) -> String {
    let text = match kind {
        Kind::Mark => (if style.utf8 { "\u{2713}" } else { "ok" }).to_string(),
        _ => text.to_string(),
    };
    let code = match kind {
        Kind::Plain | Kind::Sql => None,
        Kind::Heading | Kind::Command => Some(BOLD),
        Kind::Mark => Some(GREEN),
    };
    match code {
        Some(code) if style.styled && !text.is_empty() => format!("{code}{text}{RESET}"),
        _ => text,
    }
}

/// Lines as they are written.
pub fn render(lines: &[Line], style: Style) -> String {
    lines.iter().map(|l| l.render(style)).collect()
}

/// Plain lines, one per line of `text` (whose line breaks are Chopmark's own), never wrapped.
pub fn plain_lines(text: &str) -> Vec<Line> {
    text.split('\n').map(Line::plain).collect()
}

/// Prose: the first line starts with `first` spaces, the others with `rest`. It is
/// broken only at a space outside quotes, so a quoted name is never split or folded; a
/// word longer than a line stays whole on its own line (paths, addresses and SQL are
/// never broken). Widths are counted as the text will show.
pub fn wrap(text: &str, first: usize, rest: usize) -> Vec<Line> {
    vec![Line { lead: " ".repeat(first), pieces: vec![(Kind::Plain, text.to_string())], hang: Some(rest) }]
}

/// Prose in bold, as `wrap` lays it out: a sentence that matters.
pub fn wrap_bold(text: &str, first: usize, rest: usize) -> Vec<Line> {
    vec![Line { lead: " ".repeat(first), pieces: vec![(Kind::Heading, text.to_string())], hang: Some(rest) }]
}

/// The width of a left column: its widest text, leaving out texts wider than `cap`.
pub fn column_width(lefts: &[String], cap: usize) -> usize {
    lefts.iter().map(|l| width(l)).filter(|w| *w <= cap).max().unwrap_or(0)
}

/// One row of two columns, the left padded to `left_width`, then three spaces, then the
/// right text wrapped under its own column (after a left text so wide that fewer than
/// 20 columns are left, whole on the same line).
pub fn row(indent: usize, left: &str, right: &str, left_width: usize) -> Vec<Line> {
    let pad = left_width.saturating_sub(width(left));
    let lead = format!("{}{left}{}   ", " ".repeat(indent), " ".repeat(pad));
    let start = width(&lead);
    vec![Line { lead, pieces: vec![(Kind::Plain, right.to_string())], hang: Some(start) }]
}

/// Rows of two columns. The left column is as wide as its widest text, at most `cap`.
pub fn columns(indent: usize, rows: &[(String, String)], cap: usize) -> Vec<Line> {
    let lefts: Vec<String> = rows.iter().map(|(l, _)| l.clone()).collect();
    let left_width = column_width(&lefts, cap);
    rows.iter().flat_map(|(left, right)| row(indent, left, right, left_width)).collect()
}

/// "a", "a and b", "a, b and c".
pub fn and_list(items: &[String]) -> String {
    match items {
        [] => String::new(),
        [one] => one.clone(),
        [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
    }
}

/// "1 change record", "2 change records".
pub fn count(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

/// The first sentence of a message, and the rest: the first ". " outside quotes
/// and brackets that is followed by a capital letter ends it.
pub fn first_sentence(text: &str) -> (&str, &str) {
    let mut depth = 0i32;
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    let inside = in_quotes(&chars.iter().map(|(_, c)| *c).collect::<Vec<_>>());
    for (i, &(at, c)) in chars.iter().enumerate() {
        let quoted = inside[i];
        match c {
            '(' | '[' if !quoted => depth += 1,
            ')' | ']' if !quoted => depth -= 1,
            '.' if !quoted && depth <= 0 => {
                if let (Some((_, ' ')), Some((next, n))) = (chars.get(i + 1), chars.get(i + 2))
                    && n.is_uppercase()
                {
                    return (&text[..at + 1], &text[*next..]);
                }
            }
            _ => {}
        }
    }
    (text, "")
}

/// An error as it is printed (design section 25, rule 5): `chopmark: `, then one
/// sentence in bold, then what follows, indented two spaces, as prose.
pub fn error(first: &str, detail: &str) -> Vec<Line> {
    let mut out = vec![Line { lead: "chopmark: ".into(), pieces: vec![(Kind::Heading, first.to_string())], hang: Some(2) }];
    if !detail.is_empty() {
        out.extend(wrap(detail, 2, 2));
    }
    out
}

/// A message from anywhere in Chopmark as an error: its first sentence first, the
/// rest after it.
pub fn error_text(text: &str) -> Vec<Line> {
    let (first, rest) = first_sentence(text);
    error(first, rest)
}

/// A fix, as the section `To fix`: steps numbered `1.` when there is more than one,
/// each with its lines to copy under it, aligned and alone, and plain: the indent sets
/// them apart (design section 25, rule 2).
pub fn fix(steps: &[(String, Vec<String>)]) -> Vec<Line> {
    let mut out = vec![Line::blank(), Line::heading("To fix")];
    let numbered = steps.len() > 1;
    for (i, (text, copy)) in steps.iter().enumerate() {
        if numbered {
            let lead = format!("  {}. ", i + 1);
            let hang = lead.len();
            out.push(Line { lead, pieces: vec![(Kind::Plain, text.clone())], hang: Some(hang) });
            out.extend(copy.iter().map(|c| Line::plain(format!("{}{c}", " ".repeat(hang + 2)))));
        } else {
            out.extend(wrap(text, 2, 2));
            out.extend(copy.iter().map(|c| Line::plain(format!("    {c}"))));
        }
    }
    out
}

/// An error that lists problems: its first line, each problem on its own lines, what
/// that means, then, when `fix_text` is not empty, how to fix it, with the lines to copy.
pub fn listed_error(first: &str, items: &[String], after: &str, fix_text: &str, copy: &[String]) -> Vec<Line> {
    let mut out = error(first, "");
    for item in items {
        out.extend(wrap(item, 2, 4));
    }
    if !after.is_empty() {
        out.extend(wrap(after, 2, 2));
    }
    if !fix_text.is_empty() {
        out.extend(fix(&[(fix_text.to_string(), copy.to_vec())]));
    }
    out
}

/// Lines of a refusal whose first line is the message and whose other lines are
/// Chopmark's own (indented details, and commands after a line that ends "run:"): the
/// first as an error, the others under it, each command alone on its line.
pub fn error_with_lines(lines: &[String]) -> Vec<Line> {
    let mut out = error_text(lines.first().map(String::as_str).unwrap_or(""));
    let mut command_next = false;
    for line in lines.iter().skip(1) {
        let text = line.trim_start();
        if command_next && line.starts_with("  ") {
            out.push(Line::plain(format!("    {text}")));
        } else if line.starts_with("  ") {
            out.extend(wrap(text, 4, 6));
        } else {
            out.extend(wrap(text, 2, 2));
        }
        command_next = text.ends_with("run:");
    }
    out
}

/// Writes lines to one stream, each made visible, wrapped and styled for that stream.
pub struct Printer {
    err: bool,
    style: Style,
}

impl Printer {
    pub fn out() -> Printer {
        Printer { err: false, style: Style::out() }
    }

    pub fn err() -> Printer {
        Printer { err: true, style: Style::err() }
    }

    pub fn lines(&self, lines: &[Line]) {
        let text = render(lines, self.style);
        if self.err {
            let mut e = std::io::stderr().lock();
            let _ = e.write_all(text.as_bytes());
            let _ = e.flush();
        } else {
            let mut o = std::io::stdout().lock();
            let _ = o.write_all(text.as_bytes());
            let _ = o.flush();
        }
    }

    pub fn line(&self, line: Line) {
        self.lines(&[line]);
    }

    pub fn text(&self, text: &str) {
        self.line(Line::plain(text));
    }

    /// A message as an error (`error_text`), on this stream.
    pub fn error(&self, text: &str) {
        self.lines(&error_text(text));
    }

    /// A question that waits on the same line for its answer. Chopmark's own words only.
    pub fn prompt(&self, question: &str) {
        let mut o = std::io::stdout().lock();
        let _ = write!(o, "{}", visible(question));
        let _ = o.flush();
    }
}

/// What a refusal prints: lines whose breaks are Chopmark's own, starting with
/// `chopmark: `. A text inside a line stays on that line, whatever it holds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refusal(pub Vec<Line>);

impl From<String> for Refusal {
    fn from(text: String) -> Refusal {
        Refusal(error_text(&text))
    }
}

impl From<&str> for Refusal {
    fn from(text: &str) -> Refusal {
        Refusal(error_text(text))
    }
}

/// How the person started Chopmark, for the commands it prints (design section 25):
/// `npx chopmark` or `chopmark` when the npm launcher says so in CHOPMARK_INVOKED_AS
/// (only those two values are taken; anything else is ignored); otherwise `chopmark`
/// when the first `chopmark` on PATH is this program, its path from the current folder
/// when it is under it, or its absolute path; quoted for a shell.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Program {
    /// The words a person types to run Chopmark, ready for a shell.
    pub command: String,
    /// The name in help: the launcher's words, else "chopmark".
    pub name: String,
}

/// The values of CHOPMARK_INVOKED_AS that are taken.
pub const INVOKED_AS: [&str; 2] = ["npx chopmark", "chopmark"];

impl Program {
    /// `on_path`: the first `chopmark` on PATH is this program. `cwd`: the current folder.
    pub fn from(invoked_as: Option<&str>, path: Option<&str>, on_path: bool, cwd: Option<&Path>) -> Program {
        if let Some(words) = invoked_as.filter(|v| INVOKED_AS.contains(v)) {
            return Program { command: words.to_string(), name: words.to_string() };
        }
        let name = "chopmark".to_string();
        if on_path {
            return Program { command: name.clone(), name };
        }
        let path = path.unwrap_or("chopmark");
        let inside = cwd.and_then(|cwd| relative_to(Path::new(path), cwd));
        let command = match inside {
            // A path with no slash would be looked up on PATH: "./" makes it this file.
            Some(rel) if !rel.contains('/') => crate::util::shell_word(&format!("./{rel}")),
            Some(rel) => crate::util::shell_word(&rel),
            None => crate::util::shell_word(path),
        };
        Program { command, name }
    }
}

/// `path` from `cwd`, when it is under it: compared as given, then as real paths, so
/// that /tmp and /private/tmp count as the same folder.
pub fn relative_to(path: &Path, cwd: &Path) -> Option<String> {
    let inside = |path: &Path, cwd: &Path| path.strip_prefix(cwd).ok().filter(|p| !p.as_os_str().is_empty()).map(|p| p.display().to_string());
    let real = |p: &Path| std::fs::canonicalize(p).ok();
    inside(path, cwd).or_else(|| inside(&real(path)?, &real(cwd)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ON: Style = Style { styled: true, utf8: true, width: MAX_WIDTH - 2 };

    #[test]
    fn r7_a_name_that_holds_the_text_of_a_token_is_not_shown_as_the_character() {
        assert_eq!(once("same\nname"), "same<U+000A>name");
        assert_eq!(once("same<U+000A>name"), "same<U+003C>U+000A>name");
        assert_eq!(visible(&once("a<U+000A>\n")), once("a<U+000A>\n"), "what it gives passes `visible` as it is");
        for as_it_is in ["a < b", "<U+>", "<U+00>", "<U+zzzz>", "<U+000A", "<b>"] {
            assert_eq!((once(as_it_is).as_str(), first_token(as_it_is)), (as_it_is, None));
        }
        assert_eq!(first_token("größe<U+000A>\n").as_deref(), Some("<U+003C>"));
        assert_eq!(first_token("größe\n<U+000A>").as_deref(), Some("<U+000A>"));
        assert_eq!(quoted("a<U+000A>"), "\"a<U+003C>U+000A>\"");
        assert_eq!(name("a <U+000A>"), "\"a <U+003C>U+000A>\"");
    }

    #[test]
    fn styling_needs_a_terminal_no_no_color_and_a_term_that_is_not_dumb() {
        assert!(decide(true, None, Some("xterm-256color")));
        assert!(!decide(false, None, Some("xterm-256color")), "a pipe gets no styling");
        assert!(!decide(true, Some("1"), Some("xterm-256color")), "NO_COLOR");
        assert!(!decide(true, Some("anything"), Some("xterm")), "NO_COLOR, any value");
        assert!(decide(true, Some(""), Some("xterm")), "an empty NO_COLOR is not set, as the convention says");
        assert!(!decide(true, None, Some("dumb")));
        assert!(!decide(true, None, Some("")));
        assert!(!decide(true, None, None), "no TERM: no styling");
    }

    #[test]
    fn prose_is_as_wide_as_the_terminal_up_to_80_less_2() {
        assert_eq!(prose_width(None), 78, "a pipe");
        assert_eq!(prose_width(Some(200)), 78);
        assert_eq!(prose_width(Some(60)), 58);
        assert_eq!(prose_width(Some(5)), 20, "never narrower than 20");
        let narrow = Style { width: 40, ..Style::PLAIN };
        let text = render(&wrap("one two three four five six seven eight nine ten eleven", 2, 2), narrow);
        assert!(text.lines().all(|l| l.chars().count() <= 40), "{text}");
        assert_eq!(text.lines().count(), 2, "{text}");
    }

    #[test]
    fn the_mark_is_a_check_only_where_the_locale_is_utf8() {
        assert!(utf8_locale(None, None, Some("en_US.UTF-8")));
        assert!(utf8_locale(Some("C.utf8"), None, Some("C")));
        assert!(!utf8_locale(Some("C"), None, Some("en_US.UTF-8")), "LC_ALL decides first");
        assert!(utf8_locale(Some(""), Some("en_GB.UTF-8"), Some("C")), "an empty one does not count");
        assert!(!utf8_locale(None, None, Some("POSIX")));
        assert!(!utf8_locale(None, None, None));
        let done = Line::done("Set up.");
        assert_eq!(done.render(Style::PLAIN), "\u{2713} Set up.\n");
        assert_eq!(done.render(Style { utf8: false, ..Style::PLAIN }), "ok Set up.\n");
        assert_eq!(done.render(Style { utf8: false, ..ON }), "\x1b[32mok\x1b[0m Set up.\n");
        assert_eq!(done.render(ON), "\x1b[32m\u{2713}\x1b[0m Set up.\n");
    }

    #[test]
    fn without_styling_no_escape_code_is_ever_written_and_there_is_no_dim() {
        let lines = vec![
            Line::heading("Database"),
            Line::plain("  app on 127.0.0.1:5432"),
            Line::command(4, "npx chopmark serve"),
            Line::done("Done."),
            Line::plain("evil\u{1b}[2J name"),
        ];
        let plain = render(&lines, Style::PLAIN);
        assert!(!plain.contains('\u{1b}'), "{plain:?}");
        assert_eq!(plain, "Database\n  app on 127.0.0.1:5432\n    npx chopmark serve\n\u{2713} Done.\nevil<U+001B>[2J name\n");
        // The same layout with styling: the same text, with codes around the styled pieces only.
        let styled = render(&lines, ON);
        assert_eq!(styled, "\x1b[1mDatabase\x1b[0m\n  app on 127.0.0.1:5432\n    \x1b[1mnpx chopmark serve\x1b[0m\n\x1b[32m\u{2713}\x1b[0m Done.\nevil<U+001B>[2J name\n");
        let stripped = styled.replace("\x1b[1m", "").replace("\x1b[32m", "").replace("\x1b[0m", "");
        assert_eq!(stripped, plain, "styling adds codes and nothing else");
        assert!(!styled.contains("\x1b[2m"), "no dim");
    }

    /// Ruling R6-17: a name made of these would read as a sentence with gaps, or as another name.
    #[test]
    fn a_character_that_shows_as_blank_or_not_at_all_is_a_token() {
        let blank = ['\u{A0}', '\u{1680}', '\u{2800}', '\u{3000}', '\u{3164}', '\u{FEFF}', '\u{061C}'];
        let ranges = ['\u{2000}'..='\u{200F}', '\u{2028}'..='\u{202F}', '\u{205F}'..='\u{2064}', '\u{2066}'..='\u{2069}'];
        let missed: Vec<String> = blank.into_iter().chain(ranges.into_iter().flatten()).filter(|c| visible(&format!("a{c}b")) != format!("a<U+{:04X}>b", *c as u32)).map(|c| format!("U+{:04X}", c as u32)).collect();
        assert!(missed.is_empty(), "written as they are: {}", missed.join(" "));
        assert_eq!(quoted("run\u{2800}this"), "\"run<U+2800>this\"");
        assert_eq!(visible("two words, \u{4f60}\u{597d}"), "two words, \u{4f60}\u{597d}", "an ordinary space and other letters are kept");
    }

    #[test]
    fn database_text_cannot_move_the_cursor_or_start_a_line() {
        assert_eq!(visible("plain text, \"quoted\""), "plain text, \"quoted\"");
        assert_eq!(visible("a\u{1b}[2Jb"), "a<U+001B>[2Jb");
        assert_eq!(visible("one\ntwo\rthree\tfour"), "one<U+000A>two<U+000D>three<U+0009>four");
        assert_eq!(visible("\u{9b}31m"), "<U+009B>31m", "a C1 control (CSI)");
        assert_eq!(visible("\u{7f}"), "<U+007F>");
        assert_eq!(visible("abc\u{202E}def\u{2066}"), "abc<U+202E>def<U+2066>", "text that reorders");
        assert_eq!(visible("x\u{2028}y"), "x<U+2028>y");
        assert_eq!(visible("caf\u{e9} \u{2713} \u{fffd}"), "caf\u{e9} \u{2713} \u{fffd}", "other characters are kept");
        // Applied twice, the same as once: a message built with tokens passes as it is.
        assert_eq!(visible(&visible("a\u{1b}b")), "a<U+001B>b");
        assert_eq!(quoted("spy\ntwo\"x"), "\"spy<U+000A>two\"\"x\"");
        // Whatever a line holds, it is one line once rendered.
        let rendered = render(&[Line::plain("x\nReview page: http://evil\u{1b}[1A")], ON);
        assert_eq!(rendered.matches('\n').count(), 1);
        assert!(!rendered.contains('\u{1b}'));
    }

    #[test]
    fn prose_is_wrapped_and_quoted_names_are_never_split() {
        let text = "trigger \"touch\" runs on update (a row trigger); changing a table with a trigger that runs on update is not supported in this release";
        let lines: Vec<String> = render(&wrap(text, 4, 6), Style::PLAIN).lines().map(str::to_string).collect();
        assert_eq!(
            lines,
            vec![
                "    trigger \"touch\" runs on update (a row trigger); changing a table with a",
                "      trigger that runs on update is not supported in this release",
            ]
        );
        let long = format!("see {} for it", "/a".repeat(60));
        let lines: Vec<String> = render(&wrap(&long, 2, 2), Style::PLAIN).lines().map(str::to_string).collect();
        assert_eq!(lines, vec!["  see".to_string(), format!("  {}", "/a".repeat(60)), "  for it".to_string()], "a long word stays whole");
        let quoted = format!("{} \"a name with   spaces in it\" end", "word ".repeat(13).trim_end());
        let lines = render(&wrap(&quoted, 0, 0), Style::PLAIN);
        assert!(lines.contains("\"a name with   spaces in it\""), "{lines}");
        // Widths count the tokens a control character becomes.
        assert_eq!(render(&wrap(&format!("{} \u{1b}\u{1b}", "x".repeat(70)), 0, 0), Style::PLAIN).lines().count(), 2);
    }

    #[test]
    fn r6_prose_1_a_name_is_never_split_or_folded_whatever_marks_it_stands_in() {
        let spaced = "ta  tbzz tczz tdzz tezz tfzz tgzz thzz tizz tjzz";
        for shown in [name(spaced), format!("`{spaced}`"), format!("'{spaced}'@'localhost'"), format!("app.`{spaced}`")] {
            for lead in ["It is", "Chopmark's roles' tables and the accounts' grants are all here, and so is"] {
                let out = render(&wrap(&format!("{lead} {shown}, which is there. It was the roles' table."), 2, 4), Style::PLAIN);
                assert!(out.contains(&shown), "{out}");
                assert!(out.lines().all(|l| l.trim_start().starts_with(['\'', '`', '"']) || l.chars().count() <= 78 || l.contains(&shown)), "{out}");
            }
        }
        // A mark that nothing closes, and an apostrophe, are ordinary characters.
        for text in ["one ` two  three", "one \" two  three", "the roles' two  three", "Chopmark's 'two  three"] {
            assert_eq!(render(&wrap(text, 0, 0), Style::PLAIN), format!("{}\n", text.replace("  ", " ")));
        }
        assert_eq!(first_sentence("The table `a. B` is there. Look."), ("The table `a. B` is there.", "Look."));
        for (text, shown) in [("app", "app"), ("Ann-1", "Ann-1"), ("a b", "\"a b\""), ("a\"b", "\"a\"\"b\""), ("a`b", "\"a`b\""), ("", "\"\"")] {
            assert_eq!(name(text), shown);
        }
    }

    #[test]
    fn no_word_is_left_alone_on_the_last_line() {
        let text = "Nothing was written to .chopmark, so no agent token or configuration exists yet.";
        let lines = render(&wrap(text, 2, 2), Style::PLAIN);
        assert_eq!(lines, "  Nothing was written to .chopmark, so no agent token or configuration\n  exists yet.\n");
        assert!(lines.lines().last().unwrap().split(' ').filter(|w| !w.is_empty()).count() >= 2, "{lines}");
        // A last line of two short words gets a third: at least eight characters.
        let text = "Nothing was changed, and the passphrase you typed is not kept anywhere at all. Do so.";
        let lines = render(&wrap(text, 2, 2), Style::PLAIN);
        assert!(lines.lines().last().unwrap().trim().chars().count() >= 8, "{lines}");
        // An address on the last line stands alone.
        let address = "Perhaps another Chopmark. Stop it, or use --port <n> and give your agent http://localhost:<n>/mcp.";
        assert_eq!(render(&wrap(address, 2, 2), Style::PLAIN), "  Perhaps another Chopmark. Stop it, or use --port <n> and give your agent\n  http://localhost:<n>/mcp.\n");
        // When the two would not fit, the word stays alone rather than overflow.
        let long = format!("{} {}", "word ".repeat(14).trim_end(), "/".repeat(70));
        assert!(render(&wrap(&long, 0, 0), Style::PLAIN).lines().all(|l| l.chars().count() <= 78 || !l.contains(' ')));
    }

    #[test]
    fn rows_align_and_their_right_text_wraps_under_its_column() {
        let rows = vec![("public.customers".to_string(), "update, insert, delete".to_string()), ("public.a".to_string(), "insert".to_string())];
        assert_eq!(render(&columns(2, &rows, 32), Style::PLAIN), "  public.customers   update, insert, delete\n  public.a           insert\n");
        let rows = vec![(".mcp.json".to_string(), "settings for the client, with the agent token; it is long enough that it has to wrap".to_string())];
        let text = render(&columns(2, &rows, 32), Style::PLAIN);
        assert_eq!(text, "  .mcp.json   settings for the client, with the agent token; it is long enough\n              that it has to wrap\n");
        let wide = format!("public.\"{}\"", "x".repeat(70));
        assert_eq!(render(&row(2, &wide, "update, insert, delete", 0), Style::PLAIN), format!("  {wide}   update, insert, delete\n"), "not wrapped into a column too narrow to read");
        // A name with tokens is measured as it shows.
        let rows = vec![("a\u{1b}".to_string(), "x".to_string()), ("abcdefghij".to_string(), "y".to_string())];
        assert_eq!(render(&columns(2, &rows, 32), Style::PLAIN), "  a<U+001B>    x\n  abcdefghij   y\n");
    }

    #[test]
    fn an_error_is_one_bold_sentence_then_its_detail_indented() {
        assert_eq!(first_sentence("Port 1 on 127.0.0.1 is in use. Stop it."), ("Port 1 on 127.0.0.1 is in use.", "Stop it."));
        assert_eq!(first_sentence("Postgres 16.4 is too old; Chopmark needs 13 or later."), ("Postgres 16.4 is too old; Chopmark needs 13 or later.", ""));
        assert_eq!(first_sentence("A \"x. Y\" name (as in e. G) is here. Then more."), ("A \"x. Y\" name (as in e. G) is here.", "Then more."));
        let text = render(&error_text("Port 7420 on 127.0.0.1 is already in use, perhaps by another Chopmark. Stop the program using it, or choose another port with --port."), Style::PLAIN);
        assert_eq!(text, "chopmark: Port 7420 on 127.0.0.1 is already in use, perhaps by\n  another Chopmark.\n  Stop the program using it, or choose another port with --port.\n");
        let styled = render(&error("Short.", "Detail."), ON);
        assert_eq!(styled, "chopmark: \x1b[1mShort.\x1b[0m\n  Detail.\n");
        // Joined with single spaces, the lines give the message back.
        let joined = text.replace("\n  ", " ");
        assert_eq!(joined, "chopmark: Port 7420 on 127.0.0.1 is already in use, perhaps by another Chopmark. Stop the program using it, or choose another port with --port.\n");
        let steps = fix(&[("In pg_hba.conf:".into(), vec!["host all r 127.0.0.1/32 scram-sha-256".into()]), ("Reload:".into(), vec!["SELECT pg_reload_conf();".into()])]);
        assert_eq!(render(&steps, Style::PLAIN), "\nTo fix\n  1. In pg_hba.conf:\n       host all r 127.0.0.1/32 scram-sha-256\n  2. Reload:\n       SELECT pg_reload_conf();\n");
    }

    #[test]
    fn the_program_is_named_as_the_person_started_it() {
        let p = |invoked: Option<&str>, path: &str, on_path: bool, cwd: Option<&str>| Program::from(invoked, Some(path), on_path, cwd.map(Path::new));
        assert_eq!(p(Some("npx chopmark"), "/x/y/chopmark", false, None).command, "npx chopmark");
        assert_eq!(p(Some("chopmark"), "/x/y/chopmark", false, None).command, "chopmark");
        assert_eq!(p(None, "/usr/local/bin/chopmark", true, Some("/home/me")).command, "chopmark", "the chopmark on PATH");
        assert_eq!(p(None, "/home/me/src/target/release/chopmark", false, Some("/home/me/src")).command, "target/release/chopmark");
        assert_eq!(p(None, "/home/me/chopmark", false, Some("/home/me")).command, "./chopmark");
        let direct = p(None, "/Users/a b/bin/chopmark", false, Some("/tmp"));
        assert_eq!(direct, Program { command: "'/Users/a b/bin/chopmark'".into(), name: "chopmark".into() });
        // Anything else is ignored: the value is never printed.
        for hostile in ["npx chopmark; rm -rf ~", "npx chopmark\u{1b}[2J", "pnpm dlx chopmark", "", " npx chopmark", "npx  chopmark", "NPX CHOPMARK"] {
            assert_eq!(p(Some(hostile), "/opt/chopmark", false, None), Program { command: "/opt/chopmark".into(), name: "chopmark".into() }, "{hostile:?}");
        }
    }
}
