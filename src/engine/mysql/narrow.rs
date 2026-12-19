// The read tool on MySQL is a narrow read (ruling R3-1, fix round 3; rulings R4-1, R4-2, R4-6 and
// their addenda B4, B5, C2 to C5, fix round 4; audits M5-40, M5-41, M5-88, M6-30 to M6-32, M6-50).
//
// The tool keeps its name and its one `sql` argument, but Chopmark does not forward the agent's
// text. A strict parser (this file) turns the text into a small structure, and Chopmark writes
// the statement itself from fixed text, as sql.rs does for writes: every name in backticks,
// every literal written by Chopmark (a number as its checked digits, a text as the hex of its
// UTF-8 bytes). Anything the parser does not know is refused before any connection is opened.
// The shape:
//
//   SELECT [DISTINCT] <items> FROM <table> [[AS] alias]
//   [[INNER] JOIN <table> [[AS] alias] ON <a.col> = <b.col>]
//   [WHERE <condition>] [GROUP BY <columns>] [ORDER BY <columns> [ASC | DESC]] [LIMIT <n>]
//
//   - tables: only the ones init chose (the configuration, never the server's grants), each a
//     base table; at most one JOIN, an inner join on one equality of a column of each table,
//     where at least one of the two columns is alone a whole primary or unique key of a visible
//     index, and the two columns have one type family and, for texts, one collation (B4, C5);
//   - items: `*` alone (expanded by Chopmark into the table's columns), or at most 32 of: plain
//     columns, COUNT(*), COUNT(col), COUNT(DISTINCT col), MIN, MAX, SUM, AVG of one plain column,
//     each with an optional AS name; no column twice and no aggregate of a column twice; with an
//     aggregate or GROUP BY, every plain column is in GROUP BY (R4-1);
//   - one distinct operation: SELECT DISTINCT (with at most 4 items), or one COUNT(DISTINCT col);
//   - WHERE: a column compared with a literal (=, <>, !=, <, <=, >, >=, BETWEEN, [NOT] IN of at
//     most 100 literals, IS [NOT] NULL, [NOT] LIKE), with AND, OR, NOT and brackets, at most 50
//     comparisons, brackets and NOT at most 32 deep (R4-2); never a column with a column;
//   - a literal has the kind of its column (C2): a number (or TRUE, FALSE) for a numeric column,
//     a quoted text for any other; NULL only after IS;
//   - LIKE: a literal pattern of at most 100 characters, `%` only first and/or last, no `_`, no
//     escape; a pattern that starts with `%` ("ends with", "contains") holds at most 16
//     characters besides its `%` (addendum A1);
//   - literals: a number (an optional `-`, digits, optionally `.` and digits, at most 65 digits,
//     no exponent), a text in single quotes of at most 1,000 characters, TRUE, FALSE;
//   - GROUP BY: at most 4 columns (C4);
//   - ORDER BY: without GROUP BY, a left prefix of one visible index of the first table (the
//     primary key counts), in one direction; with GROUP BY, the GROUP BY columns in order;
//   - GROUP BY, ORDER BY, WHERE and ON name table columns only, never a name given with AS; a
//     name given with AS is not the name of another column of the read's tables (R4-6, C5); a
//     name given to an item or a table is printable ASCII with no space at either end, and a
//     column is found by its exact name or with its ASCII letters in another case (M7-50, M7-51);
//   - ORDER BY and a JOIN's key count only B-tree indexes (M7-33); COUNT, MIN, MAX and SUM take
//     their bracket at once, as MySQL reads them as aggregates only so (M7-52);
//   - LIMIT at most readMaxRows, no OFFSET; Chopmark always sends one;
//   - the text: at most 4,000 characters, no comment of any kind, no variable, no operator.
//
// What one read may cost (R4-1, C3). Columns of unbounded type are TEXT and BLOB of any size,
// JSON, spatial types, and any type this file does not know. Such a column
//   - is never named by MIN, MAX, SUM, AVG, COUNT, COUNT(DISTINCT), DISTINCT, GROUP BY, ORDER BY
//     or the JOIN's ON (addendum A2: MIN or MAX of one 60 MB value held 744 MiB; C3: COUNT of
//     eight 20 MB values held 916 MiB);
//   - is compared only with IS [NOT] NULL when it is JSON, spatial or unknown (M6-31: every other
//     comparison keeps a text copy of the whole document);
//   - takes at most one comparison in the whole read when it is TEXT or BLOB, all such columns
//     together (M6-32: MySQL looks into the whole stored value for each one, and checks neither
//     its time limit nor KILL inside it);
//   - is named at most twice in the whole read, items and WHERE together, both tables counted,
//     `*` counted by what it expands to (C3: selecting a 20 MB value costs the server 55 MiB).
// So an allowed read scans rows and compares values column by column, which MySQL stops at its
// time limit and at KILL between rows, and holds at most two large values at a time. Each rule
// is proved live at its maximum in round4-read-cost.test.ts.
//
// A virtual generated column is never read (ruling G1, audit M7-30): MySQL computes it on every
// read, and its expression can build values as large as max_allowed_packet whatever its declared
// type and whatever it reads, keep their buffers after the read, and run on inside one row. So it
// is refused wherever a read names it (items, WHERE with IS [NOT] NULL too, aggregates, DISTINCT,
// GROUP BY, ORDER BY, ON), and `*` over a table that has one is refused, listing them. The rule
// looks only at the column's kind in the catalog; Chopmark does not read generation expressions,
// and a refusal does not say what such a column is computed from. A stored generated column is
// read like any column of its type: its value is stored. MySQL computes no virtual column a
// statement does not name (measured on 26.10 under every plan the accepted reads get).
//
// The check runs twice (rulings R4-7, B3). First on the shape Chopmark last read of the tables,
// before any connection: a refusal that rests on that shape says so, and Chopmark looks again
// after it has replied. Then, for a read that passed, on the read's own connection: the tables'
// metadata locks are taken, their shape is read, every rule here is checked against that fresh
// shape, and only then is the statement sent. No statement runs on a shape it was not checked
// against.

use super::sql::{quote, table_label};
use crate::util::hex;

/// The longest text the read takes.
pub const MAX_TEXT: usize = 4000;
/// The longest quoted text.
pub const MAX_LITERAL: usize = 1000;
/// The most literals in one IN list.
pub const MAX_IN: usize = 100;
/// The most comparisons in WHERE.
pub const MAX_COMPARISONS: usize = 50;
/// The longest LIKE pattern.
pub const MAX_PATTERN: usize = 100;
/// The most characters, besides its `%`, of a pattern that starts with `%` (addendum A1).
pub const MAX_INNER_PATTERN: usize = 16;
/// The longest name given with AS.
pub const MAX_ALIAS: usize = 64;
/// The most items as the agent writes them; `*` is one (ruling R4-1).
pub const MAX_ITEMS: usize = 32;
/// How deep brackets and NOT may nest in WHERE (ruling R4-2).
pub const MAX_DEPTH: usize = 32;
/// The most digits of one number, before and after its `.` together (addendum B5).
pub const MAX_DIGITS: usize = 65;
/// The most comparisons on TEXT and BLOB columns in one read, all of them together (R4-1).
pub const MAX_LARGE_COMPARISONS: usize = 1;
/// The most mentions of columns of unbounded type in one read, items and WHERE together (C3).
pub const MAX_UNBOUNDED: usize = 2;
/// The most columns of GROUP BY (C4).
pub const MAX_GROUP: usize = 4;
/// The most aggregate items (COUNT, MIN, MAX, SUM, AVG), COUNT(*) among them (D2).
pub const MAX_AGGREGATES: usize = 8;
/// The most items of SELECT DISTINCT, `*` counted by what it expands to (C4).
pub const MAX_DISTINCT_ITEMS: usize = 4;

/// The sentence every refusal of a text outside the shape carries: what the read takes, one
/// example (`example`), and that the agent can compute on rows itself.
pub fn accepts(example: &str) -> String {
    format!(
        "The read takes one statement of this form: SELECT [DISTINCT] columns, *, or COUNT, MIN, MAX, SUM or AVG of one column, FROM one of this installation's tables, [JOIN one more ON a column = a key column], [WHERE columns compared with literals, with AND, OR, NOT, IN, BETWEEN, IS NULL and LIKE 'abc%'], [GROUP BY columns], [ORDER BY the columns of one index], [LIMIT n]. {example} To work out anything else, fetch the rows you need with such a read and compute on them yourself."
    )
}

/// The example of `accepts`: a read this installation takes now, as far as Chopmark's last look
/// at its tables says. `SELECT *` of the first table that is a base table and holds at most two
/// columns of unbounded type; else two columns of the first table whose columns are known; else
/// a sentence that claims no more than is known.
pub fn example(chosen: &[Chosen<'_>], read_max_rows: u64) -> String {
    let limit = read_max_rows.min(10);
    let usable = |c: &&Chosen<'_>| c.shape.is_some_and(|s| s.base_table && s.columns.iter().any(|col| !col.invisible && !col.virtual_generated));
    let whole = chosen
        .iter()
        .filter(usable)
        .find(|c| c.shape.is_some_and(|s| s.columns.iter().filter(|col| !col.invisible && !class(&col.data_type).bounded()).count() <= MAX_UNBOUNDED && !s.columns.iter().any(|col| !col.invisible && col.virtual_generated)));
    if let Some(c) = whole {
        return format!("For example: SELECT * FROM {} LIMIT {limit}.", table_label(c.schema, c.name));
    }
    if let Some(c) = chosen.iter().find(usable) {
        let shape = c.shape.expect("usable");
        let visible: Vec<&Col> = shape.columns.iter().filter(|col| !col.invisible && !col.virtual_generated).collect();
        let mut picked: Vec<&Col> = visible.iter().copied().filter(|col| class(&col.data_type).bounded()).take(2).collect();
        if picked.is_empty() {
            picked = visible.into_iter().take(2).collect();
        }
        let names: Vec<String> = picked.iter().map(|col| crate::engine::words::mysql_shown_name(&col.name)).collect();
        return format!("For example: SELECT {} FROM {} LIMIT {limit}.", names.join(", "), table_label(c.schema, c.name));
    }
    match chosen.first() {
        Some(c) => format!(
            "For example, once Chopmark can read the columns of {t} (it could not at its last look): SELECT * FROM {t} LIMIT {limit}.",
            t = table_label(c.schema, c.name)
        ),
        None => "This installation reads no table.".to_string(),
    }
}

// ---- the catalog the checks use ----------------------------------------------------------

/// A column as the checks need it.
#[derive(Clone, Debug, PartialEq)]
pub struct Col {
    pub name: String,
    /// information_schema.COLUMNS.DATA_TYPE, lower case.
    pub data_type: String,
    /// COLUMN_TYPE as MySQL writes it (enum('a','b')): what two ENUM or SET columns must share
    /// to be joined.
    pub column_type: String,
    /// COLLATION_NAME; none for a column that is not a text.
    pub collation: Option<String>,
    /// Left out of `*` by MySQL.
    pub invisible: bool,
    /// EXTRA says VIRTUAL GENERATED: MySQL computes its value on every read (ruling G1).
    pub virtual_generated: bool,
}

/// One part of an index that is a whole column.
#[derive(Clone, Debug, PartialEq)]
pub struct Part {
    pub column: String,
    /// Stored in descending order (information_schema.STATISTICS.COLLATION is D).
    pub descending: bool,
}

/// An index as the checks need it: each part a whole column, or None (a prefix of a column, or
/// an expression), which neither orders nor keys a whole column. An index MySQL's optimiser may
/// not use (INVISIBLE) neither orders nor keys (addendum B4).
#[derive(Clone, Debug, PartialEq)]
pub struct Index {
    pub primary: bool,
    pub unique: bool,
    pub visible: bool,
    pub parts: Vec<Option<Part>>,
}

/// What the read needs of one table.
#[derive(Clone, Debug, PartialEq)]
pub struct Shape {
    /// TABLE_TYPE is BASE TABLE: not a view (ruling R4-7, audit M6-54).
    pub base_table: bool,
    pub columns: Vec<Col>,
    pub indexes: Vec<Index>,
}

impl Shape {
    /// The column of this name: exact, else with ASCII letters in another case (audit M7-51:
    /// MySQL folds other letters its own way, so Chopmark does not guess them).
    fn column(&self, name: &str) -> Option<&Col> {
        self.columns.iter().find(|c| c.name == name).or_else(|| self.columns.iter().find(|c| c.name.eq_ignore_ascii_case(name)))
    }

    /// Whether every column's name is ASCII: then MySQL finds a column only as `column` does.
    fn ascii_names(&self) -> bool {
        self.columns.iter().all(|c| c.name.is_ascii())
    }

    /// Whether the column alone is a whole primary or unique key of an index MySQL may use.
    fn keyed(&self, name: &str) -> bool {
        self.indexes.iter().any(|i| i.visible && (i.primary || i.unique) && i.parts.len() == 1 && i.parts[0].as_ref().is_some_and(|p| p.column == name))
    }

    /// Whether the columns, in order, are a left prefix of one index MySQL may use, whose parts
    /// used are all stored in one direction (so one scan of the index, forward or backward,
    /// gives the order asked for; review R6b-9).
    fn prefix_of_index(&self, columns: &[&str]) -> bool {
        !columns.is_empty()
            && self.indexes.iter().any(|i| {
                i.visible
                    && i.parts.len() >= columns.len()
                    && columns.iter().zip(&i.parts).all(|(c, p)| p.as_ref().is_some_and(|p| p.column == *c))
                    && i.parts[..columns.len()].iter().flatten().map(|p| p.descending).collect::<std::collections::HashSet<_>>().len() == 1
            })
    }
}

/// The kinds of column type the rules tell apart.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Class {
    Integer,
    Decimal,
    Float,
    Bit,
    Year,
    Date,
    DateTime,
    Timestamp,
    Time,
    /// CHAR and VARCHAR.
    Chars,
    /// BINARY and VARBINARY.
    Bytes,
    Enum,
    Set,
    /// TINYTEXT, TEXT, MEDIUMTEXT, LONGTEXT.
    Text,
    /// TINYBLOB, BLOB, MEDIUMBLOB, LONGBLOB.
    Blob,
    Json,
    /// Spatial types, VECTOR, and every type this file does not know: treated as unbounded.
    Other,
}

/// The class of a DATA_TYPE.
pub fn class(data_type: &str) -> Class {
    match data_type.to_ascii_lowercase().as_str() {
        "tinyint" | "smallint" | "mediumint" | "int" | "integer" | "bigint" | "bool" | "boolean" => Class::Integer,
        "decimal" | "numeric" => Class::Decimal,
        "float" | "double" | "real" => Class::Float,
        "bit" => Class::Bit,
        "year" => Class::Year,
        "date" => Class::Date,
        "datetime" => Class::DateTime,
        "timestamp" => Class::Timestamp,
        "time" => Class::Time,
        "char" | "varchar" => Class::Chars,
        "binary" | "varbinary" => Class::Bytes,
        "enum" => Class::Enum,
        "set" => Class::Set,
        "tinytext" | "text" | "mediumtext" | "longtext" => Class::Text,
        "tinyblob" | "blob" | "mediumblob" | "longblob" => Class::Blob,
        "json" => Class::Json,
        _ => Class::Other,
    }
}

impl Class {
    /// Values of this type have a bound far below max_allowed_packet (addendum A2).
    pub fn bounded(self) -> bool {
        !matches!(self, Class::Text | Class::Blob | Class::Json | Class::Other)
    }

    /// Compared with a number (C2): integers, DECIMAL, FLOAT, DOUBLE, BIT, YEAR.
    pub fn numeric(self) -> bool {
        matches!(self, Class::Integer | Class::Decimal | Class::Float | Class::Bit | Class::Year)
    }

    /// TEXT and BLOB of any size: one comparison in the whole read (R4-1).
    fn large(self) -> bool {
        matches!(self, Class::Text | Class::Blob)
    }

    /// JSON, spatial and unknown types: only IS [NOT] NULL (R4-1).
    fn null_only(self) -> bool {
        matches!(self, Class::Json | Class::Other)
    }
}

/// Whether values of this type have a bound far below max_allowed_packet (addendum A2).
pub fn bounded(data_type: &str) -> bool {
    class(data_type).bounded()
}

/// What two columns must share to be joined (addendum B4, C5): all whole numbers are one family;
/// DECIMAL is one; FLOAT and DOUBLE are one; each date and time type is its own; texts need the
/// same collation; two ENUM or two SET columns the same definition. None: never joined.
fn join_family(c: &Col) -> Option<String> {
    Some(match class(&c.data_type) {
        Class::Integer => "whole number".into(),
        Class::Decimal => "DECIMAL".into(),
        Class::Float => "FLOAT or DOUBLE".into(),
        Class::Bit => "BIT".into(),
        Class::Year => "YEAR".into(),
        Class::Date => "DATE".into(),
        Class::DateTime => "DATETIME".into(),
        Class::Timestamp => "TIMESTAMP".into(),
        Class::Time => "TIME".into(),
        Class::Chars => format!("text, collation {}", c.collation.as_deref().unwrap_or("unknown")),
        Class::Bytes => "binary".into(),
        Class::Enum | Class::Set => format!("{}, collation {}", c.column_type, c.collation.as_deref().unwrap_or("unknown")),
        Class::Text | Class::Blob | Class::Json | Class::Other => return None,
    })
}

/// A column's type as a refusal names it, with its collation when it is a text.
fn type_shown(c: &Col) -> String {
    match (&c.collation, class(&c.data_type)) {
        (Some(collation), Class::Chars | Class::Enum | Class::Set) => format!("{}, collation {collation}", c.data_type.to_ascii_uppercase()),
        _ => c.data_type.to_ascii_uppercase(),
    }
}

/// A table the read may name.
pub struct Chosen<'a> {
    pub schema: &'a str,
    pub name: &'a str,
    pub shape: Option<&'a Shape>,
}

/// Why a text is refused.
#[derive(Clone, Debug, PartialEq)]
pub struct Refused {
    /// The reason, without the sentence that says what the read takes.
    pub why: String,
    /// The reason rests on the shape of a table (its columns, types, indexes or kind), not on
    /// the text alone or on the configuration (ruling R4-7).
    pub from_shape: bool,
}

fn by_text(why: impl Into<String>) -> Refused {
    Refused { why: why.into(), from_shape: false }
}

fn by_shape(why: impl Into<String>) -> Refused {
    Refused { why: why.into(), from_shape: true }
}

// ---- the lexer -------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq)]
enum Tok {
    /// An unquoted word: a keyword or a name.
    Word(String),
    /// A name in backticks.
    Name(String),
    /// A text in single quotes, as it reads.
    Str(String),
    /// A number's digits, with its `.` if it has one.
    Num(String),
    Sym(&'static str),
    End,
}

/// A token as a refusal shows it. Punctuation that would read as the sentence's own is shown
/// in quotes (ruling R4-8).
fn shown(t: &Tok) -> String {
    match t {
        Tok::Word(w) => clipped(w),
        Tok::Name(n) => format!("`{}`", clipped(&n.replace('`', "``"))),
        Tok::Str(_) => "a quoted text".into(),
        Tok::Num(n) => clipped(n),
        Tok::Sym(s @ ("." | "," | ";")) => format!("\"{s}\""),
        Tok::Sym(s) => (*s).into(),
        Tok::End => "the end of the text".into(),
    }
}

/// A piece of the agent's text as a refusal quotes it: whole up to 80 characters, else its
/// first 60 and how long it is.
fn clipped(text: &str) -> String {
    let n = text.chars().count();
    if n <= 80 { text.to_string() } else { format!("{}... ({} characters)", text.chars().take(60).collect::<String>(), thousands(n)) }
}

/// A character of an unquoted name: as MySQL reads one (letters, digits, `_`, `$`, and
/// characters from U+0080 to U+FFFF), but only letters and digits among the latter, so that no
/// space, control or format character hides inside a name.
fn word_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '$' || (('\u{80}'..='\u{FFFF}').contains(&c) && c.is_alphanumeric())
}

/// MySQL's white space between tokens.
fn white(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\n' | '\r' | '\u{0b}' | '\u{0c}')
}

/// The tokens, and for each whether it stands right after the token before it, with no white
/// space between (what tells `-5` from `- 5`).
fn lex(text: &str) -> Result<(Vec<Tok>, Vec<bool>), String> {
    let chars: Vec<char> = text.chars().collect();
    let mut out: Vec<Tok> = Vec::new();
    let mut glued: Vec<bool> = Vec::new();
    let mut i = 0;
    let mut spaced = true;
    while i < chars.len() {
        let c = chars[i];
        let next = chars.get(i + 1).copied();
        if white(c) {
            i += 1;
            spaced = true;
            continue;
        }
        let before = out.len();
        match c {
            '#' => return Err("the text holds a comment (#), and the read takes no comment".into()),
            // MySQL reads `--` as a comment only before white space, a control character or the
            // end of the text; `1--1` is arithmetic (ruling R4-8, PD-6), which the parser refuses
            // as an operator.
            '-' if next == Some('-') && chars.get(i + 2).is_none_or(|c| white(*c) || c.is_control()) => return Err("the text holds a comment (--), and the read takes no comment".into()),
            '/' if next == Some('*') => return Err("the text holds a comment or an optimiser hint (/* */), and the read takes neither".into()),
            '@' => return Err("the text names a variable (@), and the read takes no variable".into()),
            '"' => return Err("the text holds a double quote: write a text between single quotes, and a name as it is or between backticks".into()),
            '\'' => {
                let mut s = String::new();
                let mut n = 0usize;
                i += 1;
                loop {
                    match chars.get(i) {
                        None => return Err("a quoted text is not closed".into()),
                        Some('\'') if chars.get(i + 1) == Some(&'\'') => {
                            s.push('\'');
                            i += 2;
                        }
                        Some('\'') => {
                            i += 1;
                            break;
                        }
                        Some('\\') => {
                            return Err("a quoted text holds a backslash, which MySQL reads as an escape or as itself, depending on a server setting; the read takes no backslash in a text, so a stored value that holds one cannot be named whole (LIKE with the part before it, such as 'C:%', finds it)".into());
                        }
                        Some(ch) => {
                            s.push(*ch);
                            i += 1;
                        }
                    }
                    n += 1;
                }
                if n > MAX_LITERAL {
                    return Err(format!("a quoted text is {} characters long, and the read takes at most {} in one", thousands(n), thousands(MAX_LITERAL)));
                }
                out.push(Tok::Str(s));
            }
            '`' => {
                let mut s = String::new();
                i += 1;
                loop {
                    match chars.get(i) {
                        None => return Err("a name in backticks is not closed".into()),
                        Some('`') if chars.get(i + 1) == Some(&'`') => {
                            s.push('`');
                            i += 2;
                        }
                        Some('`') => {
                            i += 1;
                            break;
                        }
                        // Audit M7-57: refused here, before any connection, as everything the
                        // read does not take is.
                        Some('\0') => return Err("a name in backticks holds the NUL character (U+0000), which no MySQL name can hold".into()),
                        Some(ch) => {
                            s.push(*ch);
                            i += 1;
                        }
                    }
                }
                if s.is_empty() {
                    return Err("an empty name in backticks is not a name".into());
                }
                out.push(Tok::Name(s));
            }
            '0'..='9' => {
                let start = i;
                while chars.get(i).is_some_and(|c| c.is_ascii_digit()) {
                    i += 1;
                }
                if chars.get(i) == Some(&'.') && chars.get(i + 1).is_some_and(|c| c.is_ascii_digit()) {
                    i += 1;
                    while chars.get(i).is_some_and(|c| c.is_ascii_digit()) {
                        i += 1;
                    }
                }
                if chars.get(i).is_some_and(|c| word_char(*c) || *c == '.') {
                    return Err(not_a_number(&chars, start, i));
                }
                let digits = chars[start..i].iter().filter(|c| c.is_ascii_digit()).count();
                if digits > MAX_DIGITS {
                    return Err(format!("a number has {} digits, and the read takes at most {MAX_DIGITS} in one number (before and after its point together)", thousands(digits)));
                }
                out.push(Tok::Num(chars[start..i].iter().collect()));
            }
            c if word_char(c) => {
                let start = i;
                while chars.get(i).is_some_and(|c| word_char(*c)) {
                    i += 1;
                }
                out.push(Tok::Word(chars[start..i].iter().collect()));
            }
            // `.5`: a number that starts with its point. After a name that it touches, a dot is
            // the qualifier's, and the parser says what it takes there.
            '.' if next.is_some_and(|d| d.is_ascii_digit()) && (spaced || !matches!(out.last(), Some(Tok::Word(_) | Tok::Name(_)))) => {
                let mut end = i + 1;
                while chars.get(end).is_some_and(|c| c.is_ascii_digit()) {
                    end += 1;
                }
                let found: String = chars[i..end].iter().collect();
                // Audit M7-57: "-.5" is told "-0.5", keeping its minus.
                let minus = if i > 0 && chars[i - 1] == '-' { "-" } else { "" };
                return Err(format!("{minus}{} starts with its point, and the read takes a number that starts with a digit (write {minus}0{})", clipped(&found), clipped(&found)));
            }
            '(' => sym(&mut out, &mut i, "(", 1),
            ')' => sym(&mut out, &mut i, ")", 1),
            ',' => sym(&mut out, &mut i, ",", 1),
            '.' => sym(&mut out, &mut i, ".", 1),
            '*' => sym(&mut out, &mut i, "*", 1),
            ';' => sym(&mut out, &mut i, ";", 1),
            '-' => sym(&mut out, &mut i, "-", 1),
            '=' => sym(&mut out, &mut i, "=", 1),
            '!' if next == Some('=') => sym(&mut out, &mut i, "!=", 2),
            '<' if next == Some('=') && chars.get(i + 2) == Some(&'>') => return Err("<=> is not part of the read's shape (it compares with =, <>, !=, <, <=, > and >=)".into()),
            '<' if next == Some('=') => sym(&mut out, &mut i, "<=", 2),
            '<' if next == Some('>') => sym(&mut out, &mut i, "<>", 2),
            '<' => sym(&mut out, &mut i, "<", 1),
            '>' if next == Some('=') => sym(&mut out, &mut i, ">=", 2),
            '>' => sym(&mut out, &mut i, ">", 1),
            '+' if next.is_some_and(|d| d.is_ascii_digit()) && !matches!(out.last(), Some(Tok::Word(_) | Tok::Name(_) | Tok::Num(_) | Tok::Sym(")"))) => {
                return Err("a number is written with a + before it, and the read takes a number as an optional -, digits, and optionally a point and digits (write it without the +); + as an operator is not taken either".into());
            }
            '&' | '|' | '^' | '~' | '+' | '/' | '%' | '!' | ':' => {
                let op: String = if matches!((c, next), ('&', Some('&')) | ('|', Some('|')) | (':', Some('='))) { [c, next.unwrap_or(c)].iter().collect() } else { c.to_string() };
                return Err(format!("{op} is an operator the read does not take (it combines comparisons only with AND, OR and NOT)"));
            }
            other => return Err(format!("the text holds the character {}, which is not part of the read's shape", char_shown(other))),
        }
        for _ in before..out.len() {
            glued.push(!spaced);
        }
        spaced = false;
    }
    out.push(Tok::End);
    glued.push(false);
    Ok((out, glued))
}

/// Why digits followed by more are not a number the read takes: each form with its own, true
/// reason (review R6b-17). `start..digits_end` are the digits read so far.
fn not_a_number(chars: &[char], start: usize, digits_end: usize) -> String {
    let mut end = digits_end;
    while chars.get(end).is_some_and(|c| word_char(*c)) {
        end += 1;
    }
    let after = chars.get(digits_end).copied();
    // An exponent: e or E, an optional sign, a digit.
    let exponent = matches!(after, Some('e' | 'E')) && {
        let mut j = digits_end + 1;
        if matches!(chars.get(j), Some('+' | '-')) {
            j += 1;
        }
        let signed_from = j;
        while chars.get(j).is_some_and(|c| c.is_ascii_digit()) {
            j += 1;
        }
        let whole = j > signed_from && !chars.get(j).is_some_and(|c| word_char(*c));
        if whole {
            end = j;
        }
        whole
    };
    let found = clipped(&chars[start..end.max(digits_end)].iter().collect::<String>());
    if exponent {
        return format!("{found} is a number with an exponent, and the read takes a number as an optional -, digits, and optionally a point and digits (write it out, like 1000 or 0.001)");
    }
    if after == Some('.') {
        return format!("{found}. ends with its point, and the read takes a number whose point has digits on both sides (write {found} or {found}.0)");
    }
    let lead: String = chars[start..end].iter().take(2).collect::<String>().to_ascii_lowercase();
    if lead == "0x" || lead == "0b" {
        return format!("{found} is a hexadecimal or bit literal, and the read takes plain numbers (like 42, -7 or 10.50) and texts between single quotes");
    }
    format!("{found} starts with a digit and goes on with letters: the read takes it neither as a plain number (like 42, -7 or 10.50) nor as a bare name (write a name that starts with a digit between backticks)")
}

fn sym(out: &mut Vec<Tok>, i: &mut usize, s: &'static str, n: usize) {
    out.push(Tok::Sym(s));
    *i += n;
}

/// A character as a refusal names it: itself when it is visible ASCII, else its code point.
fn char_shown(c: char) -> String {
    if c.is_ascii_graphic() { c.to_string() } else { format!("U+{:04X}", c as u32) }
}

/// 4000 as "4,000".
fn thousands(n: usize) -> String {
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

// ---- the parser ------------------------------------------------------------------------

/// Words that end or join clauses: never taken as a name or an alias, so that no text is read
/// with another meaning than MySQL would give it.
const RESERVED: &[&str] = &[
    "ALL", "AND", "AS", "ASC", "BETWEEN", "BY", "COLLATE", "CROSS", "DESC", "DISTINCT", "DISTINCTROW", "ESCAPE", "EXCEPT", "FALSE", "FOR", "FORCE", "FROM", "FULL", "GROUP", "HAVING", "IGNORE", "IN",
    "INNER", "INTERSECT", "INTO", "IS", "JOIN", "LEFT", "LIKE", "LIMIT", "LOCK", "NATURAL", "NOT", "NULL", "OFFSET", "ON", "OR", "ORDER", "OUTER", "OVER", "PARTITION", "REGEXP", "RIGHT", "RLIKE",
    "SELECT", "SOUNDS", "STRAIGHT_JOIN", "TABLESAMPLE", "TRUE", "UNION", "USE", "USING", "WHERE", "WINDOW", "WITH", "XOR",
    // Words MySQL reads as a function with no brackets (audit M7-53): a column of such a name is
    // named in backticks.
    "CURRENT_DATE", "CURRENT_TIME", "CURRENT_TIMESTAMP", "CURRENT_USER", "LOCALTIME", "LOCALTIMESTAMP", "UTC_DATE", "UTC_TIME", "UTC_TIMESTAMP",
];

fn is_kw(t: &Tok, kw: &str) -> bool {
    matches!(t, Tok::Word(w) if w.eq_ignore_ascii_case(kw))
}

fn reserved(w: &str) -> bool {
    RESERVED.iter().any(|r| r.eq_ignore_ascii_case(w))
}

/// Whether a word before a quoted text makes a typed or prefixed literal in MySQL: a character
/// set introducer (_utf8mb4'x'), N'x', X'41', B'1', or DATE, TIME, TIMESTAMP '...'.
fn literal_prefix(w: &str) -> bool {
    w.starts_with('_') || ["N", "X", "B", "DATE", "TIME", "TIMESTAMP"].iter().any(|p| p.eq_ignore_ascii_case(w))
}

#[derive(Clone, Debug, PartialEq)]
struct ColRef {
    qualifier: Option<String>,
    name: String,
}

impl ColRef {
    fn shown(&self) -> String {
        match &self.qualifier {
            Some(q) => format!("{}.{}", crate::engine::words::mysql_shown_name(q), crate::engine::words::mysql_shown_name(&self.name)),
            None => crate::engine::words::mysql_shown_name(&self.name),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Agg {
    Count,
    Min,
    Max,
    Sum,
    Avg,
}

impl Agg {
    fn of(w: &str) -> Option<Agg> {
        match w.to_ascii_uppercase().as_str() {
            "COUNT" => Some(Agg::Count),
            "MIN" => Some(Agg::Min),
            "MAX" => Some(Agg::Max),
            "SUM" => Some(Agg::Sum),
            "AVG" => Some(Agg::Avg),
            _ => None,
        }
    }

    fn sql(self) -> &'static str {
        match self {
            Agg::Count => "COUNT",
            Agg::Min => "MIN",
            Agg::Max => "MAX",
            Agg::Sum => "SUM",
            Agg::Avg => "AVG",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
enum Item {
    /// `*`: every visible column of every table of the read.
    Star,
    Column(ColRef, Option<String>),
    /// arg None: COUNT(*).
    Aggregate { func: Agg, arg: Option<ColRef>, distinct: bool, alias: Option<String> },
}

#[derive(Clone, Debug, PartialEq)]
struct TableRef {
    schema: Option<String>,
    name: String,
    alias: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
enum Lit {
    Num(String),
    Str(String),
    True,
    False,
}

impl Lit {
    /// Compared as a number by MySQL (TRUE is 1, FALSE is 0).
    fn number(&self) -> bool {
        !matches!(self, Lit::Str(_))
    }

    fn shown(&self) -> String {
        match self {
            Lit::Num(n) => n.clone(),
            Lit::Str(_) => "a quoted text".into(),
            Lit::True => "TRUE".into(),
            Lit::False => "FALSE".into(),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
enum Cond {
    And(Vec<Cond>),
    Or(Vec<Cond>),
    Not(Box<Cond>),
    Cmp(ColRef, &'static str, Lit),
    Between(ColRef, bool, Lit, Lit),
    In(ColRef, bool, Vec<Lit>),
    IsNull(ColRef, bool),
    Like(ColRef, bool, String),
}

#[derive(Clone, Debug, PartialEq)]
struct Query {
    distinct: bool,
    items: Vec<Item>,
    from: TableRef,
    join: Option<(TableRef, ColRef, ColRef)>,
    filter: Option<Cond>,
    group: Vec<ColRef>,
    order: Vec<(ColRef, bool)>,
    /// LIMIT's number as the agent wrote it.
    limit: Option<String>,
}

struct Parser {
    toks: Vec<Tok>,
    glued: Vec<bool>,
    at: usize,
}

type Parsed<T> = Result<T, String>;

/// What a read with operators is told (ruling R4-8, PD-6).
const NO_OPERATORS: &str = "the read takes no operators: it compares a column with one literal, and a number's - stands right before its digits";

fn too_deep() -> String {
    format!("the condition nests brackets and NOT more than {MAX_DEPTH} deep, and the read takes at most {MAX_DEPTH} levels")
}

impl Parser {
    fn peek(&self) -> &Tok {
        &self.toks[self.at.min(self.toks.len() - 1)]
    }

    fn peek_at(&self, n: usize) -> &Tok {
        &self.toks[(self.at + n).min(self.toks.len() - 1)]
    }

    /// Whether the token `n` ahead stands right after the one before it.
    fn glued_at(&self, n: usize) -> bool {
        self.glued.get(self.at + n).copied().unwrap_or(false)
    }

    fn bump(&mut self) -> Tok {
        let t = self.peek().clone();
        if self.at < self.toks.len() - 1 {
            self.at += 1;
        }
        t
    }

    fn eat_kw(&mut self, kw: &str) -> bool {
        if is_kw(self.peek(), kw) {
            self.at += 1;
            true
        } else {
            false
        }
    }

    fn eat_sym(&mut self, s: &str) -> bool {
        if matches!(self.peek(), Tok::Sym(x) if *x == s) {
            self.at += 1;
            true
        } else {
            false
        }
    }

    /// What the read takes here, and what it found.
    fn unexpected<T>(&self, expected: &str) -> Parsed<T> {
        let found = self.peek();
        let what = match found {
            Tok::Sym("(") if matches!(self.peek_at(1), Tok::Word(w) if w.eq_ignore_ascii_case("SELECT")) => "a subquery (a SELECT in brackets), which the read does not take".to_string(),
            Tok::Sym("-") => format!("- ({NO_OPERATORS})"),
            Tok::Word(w) if w.eq_ignore_ascii_case("UNION") || w.eq_ignore_ascii_case("INTERSECT") || w.eq_ignore_ascii_case("EXCEPT") => {
                format!("{w}, a second SELECT, which the read does not take")
            }
            Tok::Word(w) if literal_prefix(w) && matches!(self.peek_at(1), Tok::Str(_)) => {
                format!("{} before a quoted text (a typed or prefixed literal), which the read does not take", clipped(w))
            }
            other => shown(other),
        };
        Err(format!("the read takes {expected} here, not {what}"))
    }

    fn ident(&mut self, what: &str) -> Parsed<String> {
        match self.peek().clone() {
            Tok::Word(w) if !reserved(&w) => {
                if matches!(self.peek_at(1), Tok::Sym("(")) {
                    return Err(function(&w));
                }
                self.at += 1;
                Ok(w)
            }
            Tok::Name(n) => {
                if matches!(self.peek_at(1), Tok::Sym("(")) {
                    return Err(format!("{} in backticks is a name, and a name followed by a bracket is not part of the read's shape", shown(&Tok::Name(n))));
                }
                self.at += 1;
                Ok(n)
            }
            _ => self.unexpected(what),
        }
    }

    fn colref(&mut self) -> Parsed<ColRef> {
        let first = self.ident("a column")?;
        if self.eat_sym(".") {
            let name = self.ident("a column after the dot")?;
            if matches!(self.peek(), Tok::Sym(".")) {
                return Err("a column is named with at most one qualifier (table.column), not with its database too (database.table.column)".into());
            }
            return Ok(ColRef { qualifier: Some(first), name });
        }
        Ok(ColRef { qualifier: None, name: first })
    }

    fn alias(&mut self) -> Parsed<Option<String>> {
        let given = self.eat_kw("AS");
        match self.peek() {
            Tok::Word(w) if !reserved(w) => {}
            Tok::Name(_) => {}
            _ if given => return self.unexpected("a name after AS"),
            _ => return Ok(None),
        }
        let a = self.ident("a name")?;
        if a.chars().count() > MAX_ALIAS {
            return Err(format!("a name given with AS is longer than {MAX_ALIAS} characters"));
        }
        // Audit M7-50: MySQL takes away a name's leading spaces and control characters, and folds
        // letters outside ASCII its own way, so such a name could be, to MySQL, the name of a
        // column. A name given to an item or a table is taken only in printable ASCII, with no
        // space at either end.
        if !a.chars().all(|c| (' '..='~').contains(&c)) || a.starts_with(' ') || a.ends_with(' ') {
            return Err(format!(
                "the name {} given to an item or a table holds a character outside printable ASCII, or a space at one end: MySQL changes such a name, or folds its letters its own way, so it could read it as a column. Give it a name of ASCII letters, digits and signs",
                crate::engine::words::mysql_shown_name(&clipped(&a))
            ));
        }
        Ok(Some(a))
    }

    fn item(&mut self) -> Parsed<Item> {
        if self.eat_sym("*") {
            return Ok(Item::Star);
        }
        if let (Tok::Word(w) | Tok::Name(w), Tok::Sym("."), Tok::Sym("*")) = (self.peek().clone(), self.peek_at(1).clone(), self.peek_at(2).clone()) {
            if matches!(self.peek(), Tok::Word(_)) && reserved(&w) {
                return self.unexpected("a column, *, or COUNT, MIN, MAX, SUM or AVG of one column");
            }
            return Err(format!(
                "{}.* is not part of the read's shape: * stands alone, as the only item, and gives the columns of every table of the read. Name the columns you need",
                crate::engine::words::mysql_shown_name(&clipped(&w))
            ));
        }
        if let Tok::Word(w) = self.peek().clone()
            && matches!(self.peek_at(1), Tok::Sym("("))
        {
            let Some(func) = Agg::of(&w) else { return Err(function(&w)) };
            // Audit M7-52: with a space before its bracket MySQL reads COUNT, MIN, MAX and SUM as
            // a call of a stored function of that name, not as the aggregate (without IGNORE_SPACE,
            // as the reader's session runs). AVG is not one of MySQL's names that the space changes.
            if !self.glued_at(1) && func != Agg::Avg {
                return Err(format!(
                    "{} ( with a space before its bracket is not part of the read's shape: MySQL reads it as a call of a stored function named {}, not as the aggregate. Write {}(...) with no space",
                    clipped(&w),
                    clipped(&w),
                    func.sql()
                ));
            }
            self.at += 2;
            let (arg, distinct) = if func == Agg::Count && self.eat_sym("*") {
                (None, false)
            } else {
                let distinct = self.eat_kw("DISTINCT");
                if distinct && func != Agg::Count {
                    return Err(format!("{}(DISTINCT ...) is not part of the read's shape (only COUNT takes DISTINCT)", func.sql()));
                }
                let c = match self.colref() {
                    Ok(c) => c,
                    Err(_) => return self.unexpected(&format!("one plain column inside {}(...)", func.sql())),
                };
                (Some(c), distinct)
            };
            if !self.eat_sym(")") {
                return self.unexpected(&format!("the closing bracket of {}(...), which takes one plain column", func.sql()));
            }
            if is_kw(self.peek(), "OVER") {
                return Err("OVER (a window) is not part of the read's shape".into());
            }
            let alias = self.alias()?;
            return Ok(Item::Aggregate { func, arg, distinct, alias });
        }
        let c = match self.peek() {
            Tok::Word(_) | Tok::Name(_) => self.colref()?,
            Tok::Str(_) | Tok::Num(_) => return Err("a literal is not an item the read takes (items are columns, *, and COUNT, MIN, MAX, SUM or AVG of one column)".into()),
            _ => return self.unexpected("a column, *, or COUNT, MIN, MAX, SUM or AVG of one column"),
        };
        let alias = self.alias()?;
        Ok(Item::Column(c, alias))
    }

    fn table(&mut self) -> Parsed<TableRef> {
        if matches!(self.peek(), Tok::Sym("(")) {
            return Err("a derived table (a SELECT or brackets after FROM) is not part of the read's shape".into());
        }
        let first = self.ident("a table")?;
        let (schema, name) = if self.eat_sym(".") { (Some(first), self.ident("a table after the dot")?) } else { (None, first) };
        if matches!(self.peek(), Tok::Sym(".")) {
            return Err("a table is named with at most its database before it (database.table)".into());
        }
        let alias = self.alias()?;
        Ok(TableRef { schema, name, alias })
    }

    /// A literal a column is compared with. NULL is none: it comes only after IS (addendum B5).
    fn literal(&mut self, null: &str) -> Parsed<Lit> {
        match self.peek().clone() {
            Tok::Num(n) => {
                self.at += 1;
                Ok(Lit::Num(n))
            }
            Tok::Sym("-") => match self.peek_at(1) {
                Tok::Num(_) if self.glued_at(1) => {
                    self.at += 1;
                    let Tok::Num(n) = self.bump() else { unreachable!() };
                    Ok(Lit::Num(format!("-{n}")))
                }
                Tok::Num(_) => Err("a - stands apart from its digits, and the read takes a negative number written as one piece, like -5".into()),
                _ => Err(format!("- stands where the read takes a literal, and no digits follow it ({NO_OPERATORS})")),
            },
            Tok::Str(s) => {
                self.at += 1;
                Ok(Lit::Str(s))
            }
            Tok::Word(w) if w.eq_ignore_ascii_case("NULL") => Err(null.to_string()),
            Tok::Word(w) if w.eq_ignore_ascii_case("TRUE") => {
                self.at += 1;
                Ok(Lit::True)
            }
            Tok::Word(w) if w.eq_ignore_ascii_case("FALSE") => {
                self.at += 1;
                Ok(Lit::False)
            }
            Tok::Word(w) if w.eq_ignore_ascii_case("SELECT") => Err("a subquery (a SELECT inside brackets) is not part of the read's shape".into()),
            Tok::Word(_) | Tok::Name(_) if !matches!(self.peek_at(1), Tok::Str(_) | Tok::Sym("(")) => {
                Err(format!("{} is not a literal: the read compares a column only with a literal (a number, a text between single quotes, TRUE or FALSE), never with a column", shown(self.peek())))
            }
            Tok::Word(w) if matches!(self.peek_at(1), Tok::Sym("(")) => Err(function(&w)),
            _ => self.unexpected("a literal (a number, a text between single quotes, TRUE or FALSE)"),
        }
    }

    /// `depth`: how many brackets and NOTs are open around this place (ruling R4-2). Every call
    /// that goes one level down checks the count first, so the parser's own stack never holds
    /// more than MAX_DEPTH levels, whatever the text.
    fn condition(&mut self, count: &mut usize, depth: usize) -> Parsed<Cond> {
        let mut parts = vec![self.conjunction(count, depth)?];
        while self.eat_kw("OR") {
            parts.push(self.conjunction(count, depth)?);
        }
        Ok(if parts.len() == 1 { parts.remove(0) } else { Cond::Or(parts) })
    }

    fn conjunction(&mut self, count: &mut usize, depth: usize) -> Parsed<Cond> {
        let mut parts = vec![self.negation(count, depth)?];
        while self.eat_kw("AND") {
            parts.push(self.negation(count, depth)?);
        }
        Ok(if parts.len() == 1 { parts.remove(0) } else { Cond::And(parts) })
    }

    fn negation(&mut self, count: &mut usize, depth: usize) -> Parsed<Cond> {
        if self.eat_kw("NOT") {
            if depth >= MAX_DEPTH {
                return Err(too_deep());
            }
            return Ok(Cond::Not(Box::new(self.negation(count, depth + 1)?)));
        }
        if matches!(self.peek(), Tok::Sym("(")) {
            if matches!(self.peek_at(1), Tok::Word(w) if w.eq_ignore_ascii_case("SELECT")) {
                return self.unexpected("a comparison");
            }
            if depth >= MAX_DEPTH {
                return Err(too_deep());
            }
            self.at += 1;
            let inner = self.condition(count, depth + 1)?;
            if !self.eat_sym(")") {
                return self.unexpected("AND, OR or the closing bracket");
            }
            return Ok(inner);
        }
        self.comparison(count)
    }

    fn comparison(&mut self, count: &mut usize) -> Parsed<Cond> {
        if matches!(self.peek(), Tok::Word(w) if w.eq_ignore_ascii_case("EXISTS")) {
            return Err("EXISTS (a subquery) is not part of the read's shape".into());
        }
        let column = match self.peek() {
            Tok::Word(_) | Tok::Name(_) => self.colref()?,
            Tok::Str(_) | Tok::Num(_) => return Err("a comparison starts with a column, not a literal".into()),
            _ => return self.unexpected("a comparison of a column with a literal"),
        };
        *count += 1;
        let negated = self.eat_kw("NOT");
        let t = self.peek().clone();
        if negated && !(is_kw(&t, "BETWEEN") || is_kw(&t, "IN") || is_kw(&t, "LIKE")) {
            return self.unexpected("BETWEEN, IN or LIKE after NOT");
        }
        let name = column.shown();
        match t {
            Tok::Sym(op @ ("=" | "<>" | "!=" | "<" | "<=" | ">" | ">=")) => {
                self.at += 1;
                let null = format!("{name} {op} NULL is never true in MySQL, whatever the row holds: write {name} IS NULL or {name} IS NOT NULL");
                Ok(Cond::Cmp(column, op, self.literal(&null)?))
            }
            Tok::Word(w) if w.eq_ignore_ascii_case("BETWEEN") => {
                self.at += 1;
                let null = format!("NULL is not an end of BETWEEN (no value lies between NULL and anything): to find the rows without a value, write {name} IS NULL or {name} IS NOT NULL");
                let low = self.literal(&null)?;
                if !self.eat_kw("AND") {
                    return self.unexpected("AND between the two literals of BETWEEN");
                }
                Ok(Cond::Between(column, negated, low, self.literal(&null)?))
            }
            Tok::Word(w) if w.eq_ignore_ascii_case("IN") => {
                self.at += 1;
                if !self.eat_sym("(") {
                    return self.unexpected("a bracketed list of literals after IN");
                }
                if matches!(self.peek(), Tok::Sym(")")) {
                    return Err("an empty IN list is not part of the read's shape".into());
                }
                let null = format!("NULL is not a member of an IN list (no value equals NULL, and with NULL in it NOT IN gives no row at all): write {name} IS NULL or {name} IS NOT NULL beside the list");
                let mut list = vec![self.literal(&null)?];
                while self.eat_sym(",") {
                    list.push(self.literal(&null)?);
                }
                if !self.eat_sym(")") {
                    return self.unexpected("a comma or the closing bracket of the IN list");
                }
                if list.len() > MAX_IN {
                    return Err(format!("an IN list holds {} literals, and the read takes at most {MAX_IN} in one", list.len()));
                }
                Ok(Cond::In(column, negated, list))
            }
            Tok::Word(w) if w.eq_ignore_ascii_case("IS") => {
                self.at += 1;
                let not = self.eat_kw("NOT");
                if !self.eat_kw("NULL") {
                    return self.unexpected("NULL after IS (the read takes IS NULL and IS NOT NULL)");
                }
                Ok(Cond::IsNull(column, not))
            }
            Tok::Word(w) if w.eq_ignore_ascii_case("LIKE") => {
                self.at += 1;
                let pattern = match self.peek().clone() {
                    Tok::Str(s) => {
                        self.at += 1;
                        s
                    }
                    _ => return self.unexpected("a pattern between single quotes after LIKE"),
                };
                if is_kw(self.peek(), "ESCAPE") {
                    return Err("LIKE ... ESCAPE is not part of the read's shape: a pattern holds no escape".into());
                }
                like_pattern(&pattern)?;
                Ok(Cond::Like(column, negated, pattern))
            }
            _ => self.unexpected("=, <>, !=, <, <=, >, >=, BETWEEN, IN, IS or LIKE after a column"),
        }
    }

    fn query(&mut self) -> Parsed<Query> {
        if !self.eat_kw("SELECT") {
            return match self.peek() {
                Tok::Word(w) => Err(format!("the text starts with {}, and the read takes only one SELECT", clipped(w))),
                other => Err(format!("the text starts with {}, and the read takes only one SELECT", shown(other))),
            };
        }
        if is_kw(self.peek(), "ALL") || is_kw(self.peek(), "DISTINCTROW") {
            return Err(format!("SELECT {} is not part of the read's shape: write SELECT, or SELECT DISTINCT", shown(self.peek()).to_ascii_uppercase()));
        }
        let distinct = self.eat_kw("DISTINCT");
        let mut items = vec![self.item()?];
        while self.eat_sym(",") {
            items.push(self.item()?);
            // Counted as they are read, so no text makes the parser hold more than it will take.
            if items.len() > MAX_ITEMS {
                return Err(format!("the read names more than {MAX_ITEMS} items, and takes at most {MAX_ITEMS}"));
            }
        }
        if !self.eat_kw("FROM") {
            if matches!(self.peek(), Tok::End | Tok::Sym(";")) {
                return Err("the read takes a SELECT with FROM and one of this installation's tables".into());
            }
            return self.unexpected("a comma or FROM");
        }
        if items.len() > 1 && items.contains(&Item::Star) {
            return Err("* stands beside other items, and the read takes * only alone, as the only item (it gives every column of the read's tables, so a column beside it would be there twice)".into());
        }
        let from = self.table()?;
        let mut join = None;
        let inner = self.eat_kw("INNER");
        if self.eat_kw("JOIN") {
            let table = self.table()?;
            if !self.eat_kw("ON") {
                return self.unexpected("ON after the joined table (the read joins only with ON a.column = b.column)");
            }
            if matches!(self.peek(), Tok::Sym("(")) {
                return Err("ON is followed by a bracket, and the read takes ON with one equality of two columns and no brackets: ON a.column = b.column".into());
            }
            let left = self.colref()?;
            if !self.eat_sym("=") {
                return self.unexpected("= between the two columns of ON (the read joins on one equality)");
            }
            let right = match self.peek() {
                Tok::Word(_) | Tok::Name(_) => self.colref()?,
                _ => return self.unexpected("a column on the right of ON's ="),
            };
            if is_kw(self.peek(), "AND") || is_kw(self.peek(), "OR") {
                return Err("the read joins on one equality of two columns, not more".into());
            }
            join = Some((table, left, right));
        } else if inner {
            return self.unexpected("JOIN after INNER");
        }
        if matches!(self.peek(), Tok::Sym(",")) {
            return Err("a second table after a comma is not part of the read's shape: join two tables with JOIN ... ON".into());
        }
        if is_kw(self.peek(), "JOIN") || is_kw(self.peek(), "INNER") {
            return Err("the read takes at most one JOIN".into());
        }
        let mut filter = None;
        if self.eat_kw("WHERE") {
            let mut count = 0;
            let c = self.condition(&mut count, 0)?;
            if count > MAX_COMPARISONS {
                return Err(format!("the condition makes {count} comparisons, and the read takes at most {MAX_COMPARISONS}"));
            }
            filter = Some(c);
        }
        let mut group = Vec::new();
        if self.eat_kw("GROUP") {
            if !self.eat_kw("BY") {
                return self.unexpected("BY after GROUP");
            }
            loop {
                if matches!(self.peek(), Tok::Num(_)) {
                    return Err("GROUP BY a position is not part of the read's shape: name the columns".into());
                }
                group.push(self.colref()?);
                if group.len() > MAX_GROUP {
                    return Err(format!("GROUP BY names more than {MAX_GROUP} columns, and the read takes at most {MAX_GROUP}"));
                }
                if !self.eat_sym(",") {
                    break;
                }
            }
        }
        let mut order = Vec::new();
        if self.eat_kw("ORDER") {
            if !self.eat_kw("BY") {
                return self.unexpected("BY after ORDER");
            }
            loop {
                if matches!(self.peek(), Tok::Num(_)) {
                    return Err("ORDER BY a position is not part of the read's shape: name the columns".into());
                }
                let c = match self.peek() {
                    Tok::Word(w) if Agg::of(w).is_some() && matches!(self.peek_at(1), Tok::Sym("(")) => return Err("ORDER BY an aggregate is not part of the read's shape".into()),
                    _ => self.colref()?,
                };
                let desc = if self.eat_kw("DESC") {
                    true
                } else {
                    self.eat_kw("ASC");
                    false
                };
                order.push((c, desc));
                if order.len() > MAX_ITEMS {
                    return Err(format!("ORDER BY names more than {MAX_ITEMS} columns, and the read takes at most {MAX_ITEMS}"));
                }
                if !self.eat_sym(",") {
                    break;
                }
            }
            let desc = order[0].1;
            if order.iter().any(|o| o.1 != desc) {
                return Err("ORDER BY sorts in two directions, and the read sorts all its columns one way (all ASC or all DESC; a column with neither word is ASC)".into());
            }
        }
        let mut limit = None;
        if self.eat_kw("LIMIT") {
            match self.bump() {
                Tok::Num(n) if n.bytes().all(|b| b.is_ascii_digit()) => limit = Some(n),
                _ => return Err("LIMIT takes one whole number".into()),
            }
        }
        self.eat_sym(";");
        if !matches!(self.peek(), Tok::End) {
            let expected = if limit.is_some() {
                "the end of the text"
            } else if !order.is_empty() {
                "a comma, LIMIT or the end of the text"
            } else if !group.is_empty() {
                "a comma, ORDER BY, LIMIT or the end of the text"
            } else if filter.is_some() {
                "AND, OR, GROUP BY, ORDER BY, LIMIT or the end of the text"
            } else {
                "JOIN, WHERE, GROUP BY, ORDER BY, LIMIT or the end of the text"
            };
            return self.unexpected(expected);
        }
        Ok(Query { distinct, items, from, join, filter, group, order, limit })
    }
}

fn function(w: &str) -> String {
    if w.eq_ignore_ascii_case("EXISTS") {
        return "EXISTS (a subquery) is not part of the read's shape".into();
    }
    format!("{}(...) is a call, and the read calls nothing but COUNT, MIN, MAX, SUM and AVG of one plain column", clipped(w))
}

/// The pattern rules of LIKE (ruling R3-1; addendum A1).
fn like_pattern(p: &str) -> Result<(), String> {
    let chars: Vec<char> = p.chars().collect();
    let n = chars.len();
    if n > MAX_PATTERN {
        return Err(format!("the LIKE pattern is {n} characters long, and the read takes at most {MAX_PATTERN}"));
    }
    if chars.contains(&'_') {
        return Err("the LIKE pattern holds _, and the read takes patterns with % only as their first or last character and no _ (write = for an exact text)".into());
    }
    if chars.iter().enumerate().any(|(i, c)| *c == '%' && i != 0 && i + 1 != n) {
        return Err("the LIKE pattern holds % inside it, and the read takes % only as a pattern's first or last character (\"starts with\", \"ends with\", \"contains\")".into());
    }
    if chars.first() == Some(&'%') {
        let inner = chars.iter().filter(|c| **c != '%').count();
        if inner > MAX_INNER_PATTERN {
            return Err(format!(
                "a LIKE pattern that starts with % may hold at most {MAX_INNER_PATTERN} characters besides its %, and this one holds {inner}: MySQL does not stop one such comparison of a long value at the time limit"
            ));
        }
    }
    Ok(())
}

// ---- the check against the catalog, and the statement ------------------------------------

/// A read Chopmark has checked, and the statement it sends for it.
#[derive(Clone, Debug, PartialEq)]
pub struct Plan {
    /// The tables it reads, (database, name), as the configuration names them.
    pub tables: Vec<(String, String)>,
    head: String,
    tail: String,
    limit: u64,
}

impl Plan {
    /// The statement, with MySQL's own time limit in milliseconds.
    pub fn statement(&self, max_execution_ms: u64) -> String {
        format!("SELECT /*+ MAX_EXECUTION_TIME({max_execution_ms}) */ {}{} LIMIT {}", self.head, self.tail, self.limit)
    }
}

struct Scope<'a> {
    qualifier: String,
    table: &'a Chosen<'a>,
    shape: &'a Shape,
}

/// Parses the text. Refusals say why, without the sentence that says what the read takes.
fn parse(text: &str) -> Result<Query, String> {
    let n = text.chars().count();
    if n > MAX_TEXT {
        return Err(format!("the text is {} characters long, and the read takes at most {}", thousands(n), thousands(MAX_TEXT)));
    }
    let (toks, glued) = lex(text)?;
    let q = Parser { toks, glued, at: 0 }.query()?;
    let aggregates = q.items.iter().filter(|i| matches!(i, Item::Aggregate { .. })).count();
    if aggregates > MAX_AGGREGATES {
        return Err(format!("the read names {aggregates} aggregates (COUNT, MIN, MAX, SUM and AVG, COUNT(*) among them), and takes at most {MAX_AGGREGATES} in one read"));
    }
    let distinct = usize::from(q.distinct) + q.items.iter().filter(|i| matches!(i, Item::Aggregate { distinct: true, .. })).count();
    if distinct > 1 {
        return Err(format!(
            "the read holds {distinct} distinct operations (SELECT DISTINCT and each COUNT(DISTINCT ...) is one), and takes at most one: MySQL keeps a set of the values it has seen for each"
        ));
    }
    Ok(q)
}

/// The tables a text names, as the configuration holds them, when the text parses and names only
/// chosen tables: what a refusal from the shape is about (ruling R4-7).
pub fn tables_named(text: &str, chosen: &[Chosen<'_>], database: &str, fold_names: bool) -> Vec<(String, String)> {
    let Ok(q) = parse(text) else { return Vec::new() };
    let mut out: Vec<(String, String)> = Vec::new();
    for t in std::iter::once(&q.from).chain(q.join.iter().map(|j| &j.0)) {
        if let Ok(c) = find_table(chosen, database, t, fold_names) {
            let key = (c.schema.to_string(), c.name.to_string());
            if !out.contains(&key) {
                out.push(key);
            }
        }
    }
    out
}

/// The read's statement for the text, checked against the tables init chose and their shape.
/// `database`: the one a table named without its database is in. `fold_names`: the server keeps
/// table and database names without case (lower_case_table_names is 1 or 2), so a name in
/// another case than the configuration's is the same table (addendum B5).
pub fn plan(text: &str, chosen: &[Chosen<'_>], database: &str, read_max_rows: u64, fold_names: bool) -> Result<Plan, Refused> {
    let q = parse(text).map_err(by_text)?;
    check(&q, chosen, database, read_max_rows, fold_names)
}

fn find_table<'a>(chosen: &'a [Chosen<'a>], database: &str, t: &TableRef, fold_names: bool) -> Result<&'a Chosen<'a>, Refused> {
    let schema = t.schema.as_deref().unwrap_or(database);
    let exact = chosen.iter().find(|c| c.schema == schema && c.name == t.name);
    let folded = || {
        let same = |a: &str, b: &str| a.to_lowercase() == b.to_lowercase();
        let mut hits = chosen.iter().filter(|c| same(c.schema, schema) && same(c.name, &t.name));
        // Two tables that differ only by case cannot exist on a server that folds names; if the
        // configuration holds two, the name in another case is neither.
        match (hits.next(), hits.next()) {
            (Some(c), None) => Some(c),
            _ => None,
        }
    };
    match exact.or_else(|| if fold_names { folded() } else { None }) {
        Some(c) => Ok(c),
        None => {
            let named = table_label(&clipped(schema), &clipped(&t.name));
            let list: Vec<String> = chosen.iter().map(|c| table_label(c.schema, c.name)).collect();
            Err(by_text(format!("{named} is not one of the tables this installation reads ({})", list.join(", "))))
        }
    }
}

/// Why a virtual generated column is refused (ruling G1): what it is and why, never what it is
/// computed from (Chopmark does not read generation expressions).
fn virtual_column(col: &Col, table: &Chosen<'_>) -> String {
    format!(
        "{} is a virtual generated column of {}, and the read takes no virtual generated column: MySQL computes its value on every read, at a cost Chopmark cannot bound",
        crate::engine::words::mysql_shown_name(&col.name),
        table_label(table.schema, table.name)
    )
}

/// One place of the read that names a column of unbounded type (C3).
fn mention(col: &Col, place: &str) -> String {
    format!("{} {place}", crate::engine::words::mysql_shown_name(&col.name))
}

fn check(q: &Query, chosen: &[Chosen<'_>], database: &str, read_max_rows: u64, fold_names: bool) -> Result<Plan, Refused> {
    let name_of = |n: &str| crate::engine::words::mysql_shown_name(n);
    // Tables.
    let mut refs = vec![&q.from];
    if let Some((t, _, _)) = &q.join {
        refs.push(t);
    }
    let mut scopes: Vec<Scope> = Vec::new();
    for t in &refs {
        let table = find_table(chosen, database, t, fold_names)?;
        let label = table_label(table.schema, table.name);
        let Some(shape) = table.shape else {
            return Err(by_shape(format!("Chopmark could not read the columns of {label}: it found no table of that name that its account can see")));
        };
        if !shape.base_table {
            return Err(by_shape(format!("{label} is not a base table (it is a view, or another kind of object under the table's name), and the read takes only the tables themselves")));
        }
        let qualifier = t.alias.clone().unwrap_or_else(|| t.name.clone());
        if scopes.iter().any(|s: &Scope| s.qualifier.eq_ignore_ascii_case(&qualifier)) {
            return Err(by_text(format!("both tables are named {}: give them different names with AS", name_of(&qualifier))));
        }
        scopes.push(Scope { qualifier, table, shape });
    }
    let aliases: Vec<&String> = q
        .items
        .iter()
        .filter_map(|i| match i {
            Item::Column(_, a) | Item::Aggregate { alias: a, .. } => a.as_ref(),
            Item::Star => None,
        })
        .collect();
    // A column: which table, and its name in the catalog. Only table columns are found here: a
    // name given with AS never stands for its item (ruling R4-6), so Chopmark's reading of a
    // name cannot differ from MySQL's.
    let resolve = |c: &ColRef, clause: &str| -> Result<(usize, Col), Refused> {
        let candidates: Vec<usize> = match &c.qualifier {
            Some(q) => {
                let exact: Vec<usize> = (0..scopes.len()).filter(|i| scopes[*i].qualifier == *q).collect();
                let found = if exact.is_empty() { (0..scopes.len()).filter(|i| scopes[*i].qualifier.eq_ignore_ascii_case(q)).collect() } else { exact };
                if found.is_empty() {
                    let names: Vec<String> = scopes.iter().map(|s| name_of(&s.qualifier)).collect();
                    return Err(by_text(format!("{} names no table of the read (its tables are named {})", name_of(&clipped(q)), names.join(" and "))));
                }
                found
            }
            None => (0..scopes.len()).collect(),
        };
        let hits: Vec<(usize, Col)> = candidates.iter().filter_map(|i| scopes[*i].shape.column(&c.name).map(|col| (*i, col.clone()))).collect();
        match hits.len() {
            0 => {
                let tables: Vec<String> = candidates.iter().map(|i| table_label(scopes[*i].table.schema, scopes[*i].table.name)).collect();
                let named = name_of(&clipped(&c.name));
                if c.qualifier.is_none() && !clause.is_empty() && aliases.iter().any(|a| a.eq_ignore_ascii_case(&c.name)) {
                    return Err(by_shape(format!(
                        "{clause} names {named}, which is a name given with AS and not a column of {}: GROUP BY, ORDER BY, WHERE and ON name table columns only",
                        tables.join(" or ")
                    )));
                }
                // Audit M7-51, M7-57: "no column" only where MySQL could find none either.
                if c.name.is_ascii() && candidates.iter().all(|i| scopes[*i].shape.ascii_names()) {
                    return Err(by_shape(format!("{} has no column named {named}", tables.join(" or "))));
                }
                Err(by_shape(format!(
                    "{} has no column named {named}, letter for letter or with ASCII letters in another case, and Chopmark does not guess how MySQL folds other letters: name the column exactly as describe shows it",
                    tables.join(" or ")
                )))
            }
            1 => {
                let (i, col) = hits.into_iter().next().expect("one");
                if col.virtual_generated {
                    return Err(by_shape(virtual_column(&col, scopes[i].table)));
                }
                Ok((i, col))
            }
            _ => Err(by_shape(format!("both tables have a column named {}: name it with its table (t.{})", name_of(&c.name), c.name))),
        }
    };
    let alias_of = |i: usize| format!("t{}", i + 1);
    let render = |(i, col): &(usize, Col)| format!("{}.{}", quote(&alias_of(*i)), quote(&col.name));
    let unbounded = |col: &Col, place: &str| -> Refused {
        by_shape(format!(
            "{} is a {} column, and {place} takes only columns of bounded type (numbers, dates and times, CHAR, VARCHAR, BINARY, VARBINARY, ENUM, SET, BIT, YEAR): for a long value MySQL holds many copies of it",
            name_of(&col.name),
            col.data_type.to_ascii_uppercase()
        ))
    };
    // The JOIN.
    let mut from = format!("{} AS {}", super::sql::qualified(scopes[0].table.schema, scopes[0].table.name), quote(&alias_of(0)));
    if let Some((_, left, right)) = &q.join {
        let l = resolve(left, "ON")?;
        let r = resolve(right, "ON")?;
        if l.0 == r.0 {
            return Err(by_text("ON compares two columns of the same table: the read joins on a column of each table"));
        }
        for side in [&l, &r] {
            if !bounded(&side.1.data_type) {
                return Err(unbounded(&side.1, "a JOIN's ON"));
            }
        }
        if join_family(&l.1) != join_family(&r.1) {
            return Err(by_shape(format!(
                "ON compares {} ({}) with {} ({}), and the read joins only two columns of one type family (whole numbers; DECIMAL; FLOAT and DOUBLE; each date or time type by itself; texts of one collation): across families MySQL converts the values, and the key no longer bounds the join",
                left.shown(),
                type_shown(&l.1),
                right.shown(),
                type_shown(&r.1)
            )));
        }
        if !scopes[l.0].shape.keyed(&l.1.name) && !scopes[r.0].shape.keyed(&r.1.name) {
            return Err(by_shape(format!(
                "neither {} nor {} is alone a whole primary key or unique key that MySQL may use (an invisible index, a prefix of a column, an expression and a HASH index do not count), and the read joins only on such a key on one side",
                left.shown(),
                right.shown()
            )));
        }
        from.push_str(&format!(
            " JOIN {} AS {} ON {} = {}",
            super::sql::qualified(scopes[1].table.schema, scopes[1].table.name),
            quote(&alias_of(1)),
            render(&l),
            render(&r)
        ));
    }
    // Every mention of a column of unbounded type, items and WHERE, both tables (C3).
    let mut mentions: Vec<String> = Vec::new();
    // Items.
    let aggregates = q.items.iter().any(|i| matches!(i, Item::Aggregate { .. }));
    let grouped = aggregates || !q.group.is_empty();
    let mut group: Vec<(usize, Col)> = Vec::new();
    for c in &q.group {
        let r = resolve(c, "GROUP BY")?;
        if !bounded(&r.1.data_type) {
            return Err(unbounded(&r.1, "GROUP BY"));
        }
        if group.iter().any(|g| g.0 == r.0 && g.1.name == r.1.name) {
            return Err(by_shape(format!("GROUP BY names {} twice", c.shown())));
        }
        group.push(r);
    }
    let in_group = |r: &(usize, Col)| group.iter().any(|g| g.0 == r.0 && g.1.name == r.1.name);
    let mut list: Vec<String> = Vec::new();
    // What the items hold so far, to refuse an item that is there twice (ruling R4-1).
    let mut plain: Vec<(usize, String, String)> = Vec::new();
    let mut counted: Vec<(Agg, bool, Option<(usize, String)>, String)> = Vec::new();
    let mut distinct_width = 0usize;
    for item in &q.items {
        match item {
            Item::Star => {
                if grouped {
                    return Err(by_text("* cannot stand beside COUNT, MIN, MAX, SUM, AVG or GROUP BY: name the columns, each in GROUP BY"));
                }
                // Ruling G1: `*` over a virtual generated column is refused, listing every one.
                for scope in &scopes {
                    let virtuals: Vec<String> = scope.shape.columns.iter().filter(|c| !c.invisible && c.virtual_generated).map(|c| name_of(&c.name)).collect();
                    if !virtuals.is_empty() {
                        return Err(by_shape(format!(
                            "* gives the virtual generated {} {} of {}, and the read takes no virtual generated column: MySQL computes such a column on every read, at a cost Chopmark cannot bound. Name the other columns you need",
                            if virtuals.len() == 1 { "column" } else { "columns" },
                            virtuals.join(", "),
                            table_label(scope.table.schema, scope.table.name)
                        )));
                    }
                }
                let mut large: Vec<String> = Vec::new();
                for (i, scope) in scopes.iter().enumerate() {
                    for col in scope.shape.columns.iter().filter(|c| !c.invisible) {
                        if q.distinct && !bounded(&col.data_type) {
                            return Err(unbounded(col, "DISTINCT"));
                        }
                        if !bounded(&col.data_type) {
                            large.push(if scopes.len() > 1 { format!("{}.{}", name_of(&scope.qualifier), name_of(&col.name)) } else { name_of(&col.name) });
                        }
                        let r = (i, col.clone());
                        list.push(render(&r));
                        distinct_width += 1;
                    }
                }
                if list.is_empty() {
                    return Err(by_shape("* gives no column: the read's tables have no visible column"));
                }
                if large.len() > MAX_UNBOUNDED {
                    return Err(by_shape(format!(
                        "* gives {} columns of unbounded type ({}), and one read names at most {MAX_UNBOUNDED} such columns: MySQL holds each large value it reads, several times its size. Name the columns you need",
                        large.len(),
                        large.join(", ")
                    )));
                }
                mentions.extend(large.into_iter().map(|l| format!("{l} (through *)")));
            }
            Item::Column(c, _) => {
                let r = resolve(c, "")?;
                if let Some((_, _, first)) = plain.iter().find(|p| p.0 == r.0 && p.1 == r.1.name) {
                    return Err(by_shape(format!("the items name the same column twice ({first} and {}), and the read takes each column once", c.shown())));
                }
                if grouped && !in_group(&r) {
                    return Err(by_shape(format!(
                        "{} stands beside {} but is not in GROUP BY: with an aggregate or GROUP BY, every plain column of the items is in GROUP BY",
                        c.shown(),
                        if aggregates { "an aggregate" } else { "GROUP BY" }
                    )));
                }
                if q.distinct && !bounded(&r.1.data_type) {
                    return Err(unbounded(&r.1, "DISTINCT"));
                }
                if !bounded(&r.1.data_type) {
                    mentions.push(mention(&r.1, "(an item)"));
                }
                plain.push((r.0, r.1.name.clone(), c.shown()));
                distinct_width += 1;
            }
            Item::Aggregate { func, arg, distinct, .. } => {
                let key = match arg {
                    None => None,
                    Some(c) => {
                        let r = resolve(c, "")?;
                        if !bounded(&r.1.data_type) {
                            if *func == Agg::Count && !*distinct {
                                return Err(by_shape(format!(
                                    "{} is a {} column, and COUNT takes only columns of bounded type: MySQL reads each whole value to count it. For the same number, write COUNT(*) and add {} IS NOT NULL to WHERE",
                                    name_of(&r.1.name),
                                    r.1.data_type.to_ascii_uppercase(),
                                    c.shown()
                                )));
                            }
                            let place = if *distinct { "COUNT(DISTINCT ...)".to_string() } else { func.sql().to_string() };
                            return Err(unbounded(&r.1, &place));
                        }
                        Some((r.0, r.1.name.clone()))
                    }
                };
                let written = format!("{}({}{})", func.sql(), if *distinct { "DISTINCT " } else { "" }, arg.as_ref().map_or("*".to_string(), ColRef::shown));
                if let Some((_, _, _, first)) = counted.iter().find(|c| c.0 == *func && c.1 == *distinct && c.2 == key) {
                    return Err(by_shape(format!("the items name the same aggregate twice ({first} and {written}), and the read takes each aggregate of a column once")));
                }
                counted.push((*func, *distinct, key, written));
                distinct_width += 1;
            }
        }
    }
    if q.distinct && distinct_width > MAX_DISTINCT_ITEMS {
        return Err(by_shape(format!(
            "SELECT DISTINCT is over {distinct_width} items (* counts as the columns it gives), and the read takes DISTINCT over at most {MAX_DISTINCT_ITEMS}"
        )));
    }
    // A name given with AS that is also the name of a column of a table of the read is refused,
    // unless it names that very column and no other (rulings R4-6 and C5): MySQL reads such a
    // name as the column in GROUP BY and as the item in ORDER BY, and Chopmark reads neither.
    for item in &q.items {
        let (alias, own) = match item {
            Item::Column(c, Some(a)) => (a, Some(resolve(c, "")?)),
            Item::Aggregate { alias: Some(a), .. } => (a, None),
            _ => continue,
        };
        let same: Vec<(usize, &Col)> = scopes.iter().enumerate().filter_map(|(i, s)| s.shape.column(alias).map(|c| (i, c))).collect();
        let only_its_own = own.as_ref().is_some_and(|o| same.len() == 1 && same[0].0 == o.0 && same[0].1.name == o.1.name);
        if !same.is_empty() && !only_its_own {
            let (i, col) = same.iter().find(|(i, c)| own.as_ref().is_none_or(|o| !(*i == o.0 && c.name == o.1.name))).copied().unwrap_or(same[0]);
            return Err(by_shape(format!(
                "the name {} given with AS is also the name of the column {} of {}: MySQL and Chopmark could read it differently, so give the item another name",
                name_of(alias),
                name_of(&col.name),
                table_label(scopes[i].table.schema, scopes[i].table.name)
            )));
        }
    }
    // The items as Chopmark writes them.
    for item in &q.items {
        match item {
            Item::Star => {}
            Item::Column(c, alias) => {
                let mut text = render(&resolve(c, "")?);
                if let Some(a) = alias {
                    text.push_str(&format!(" AS {}", quote(a)));
                }
                list.push(text);
            }
            Item::Aggregate { func, arg, distinct, alias } => {
                let (inner, shown_arg) = match arg {
                    None => ("*".to_string(), "*".to_string()),
                    Some(c) => {
                        let r = resolve(c, "")?;
                        // The agent's qualifier is one of the read's table names, so the name
                        // MySQL gives the column stays short.
                        let shown_col = match &c.qualifier {
                            Some(qn) => format!("{qn}.{}", r.1.name),
                            None => r.1.name.clone(),
                        };
                        (format!("{}{}", if *distinct { "DISTINCT " } else { "" }, render(&r)), format!("{}{shown_col}", if *distinct { "DISTINCT " } else { "" }))
                    }
                };
                let name = alias.clone().unwrap_or_else(|| format!("{}({shown_arg})", func.sql()));
                list.push(format!("{}({inner}) AS {}", func.sql(), quote(&name)));
            }
        }
    }
    // WHERE.
    let mut where_text = String::new();
    if let Some(c) = &q.filter {
        let mut large: Vec<String> = Vec::new();
        let resolve_where = |c: &ColRef| resolve(c, "WHERE");
        where_text = format!(" WHERE {}", condition(c, &resolve_where, &render, &mut large, &mut mentions)?);
        if large.len() > MAX_LARGE_COMPARISONS {
            return Err(by_shape(format!(
                "the condition compares TEXT or BLOB columns {} times ({}), and one read takes one such comparison in all (IS NULL and IS NOT NULL do not count): MySQL looks into the whole stored value for each one, and can be stopped only between rows",
                large.len(),
                large.join(", ")
            )));
        }
    }
    if mentions.len() > MAX_UNBOUNDED {
        return Err(by_shape(format!(
            "the read names columns of unbounded type {} times ({}), and takes at most {MAX_UNBOUNDED} such mentions, the items and WHERE counted together: MySQL holds each large value it reads, several times its size",
            mentions.len(),
            mentions.join(", ")
        )));
    }
    // ORDER BY.
    let mut order: Vec<(usize, Col)> = Vec::new();
    for (c, _) in &q.order {
        let r = resolve(c, "ORDER BY")?;
        if !bounded(&r.1.data_type) {
            return Err(unbounded(&r.1, "ORDER BY"));
        }
        order.push(r);
    }
    let desc = q.order.first().map(|o| o.1).unwrap_or(false);
    if !order.is_empty() {
        if !q.group.is_empty() {
            let same = order.len() == group.len() && order.iter().zip(&group).all(|(o, g)| o.0 == g.0 && o.1.name == g.1.name);
            if !same {
                return Err(by_shape("with GROUP BY, the read orders only by the GROUP BY columns, all of them, in the same order"));
            }
        } else if aggregates {
            return Err(by_text("COUNT, MIN, MAX, SUM or AVG with no GROUP BY gives one row: ORDER BY has nothing to order"));
        } else {
            if order.iter().any(|o| o.0 != 0) {
                return Err(by_shape("the read orders only by columns of the first table (the one after FROM)"));
            }
            let names: Vec<&str> = order.iter().map(|o| o.1.name.as_str()).collect();
            if !scopes[0].shape.prefix_of_index(&names) {
                return Err(by_shape(format!(
                    "ORDER BY {} is not the start of one index of {} that MySQL may use to give that order (the primary key counts; an invisible index, a prefix of a column, an expression, an index whose parts are stored in two directions, and a FULLTEXT, SPATIAL or HASH index do not), and the read orders only by an index",
                    names.iter().map(|n| name_of(n)).collect::<Vec<_>>().join(", "),
                    table_label(scopes[0].table.schema, scopes[0].table.name)
                )));
            }
            if q.distinct && order.iter().any(|o| !q.items.contains(&Item::Star) && !plain.iter().any(|p| p.0 == o.0 && p.1 == o.1.name)) {
                return Err(by_shape("with DISTINCT, the read orders only by columns it also selects"));
            }
        }
    }
    // LIMIT: the refusal quotes the agent's own number (ruling R4-8, PD-5).
    let limit = match &q.limit {
        None => read_max_rows.saturating_add(1),
        Some(text) => match text.parse::<u64>() {
            Ok(n) if n <= read_max_rows => n,
            _ => return Err(by_text(format!("LIMIT {text} is more than readMaxRows, {read_max_rows}"))),
        },
    };
    let mut tail = format!(" FROM {from}{where_text}");
    if !group.is_empty() {
        tail.push_str(&format!(" GROUP BY {}", group.iter().map(render).collect::<Vec<_>>().join(", ")));
    }
    if !order.is_empty() {
        tail.push_str(&format!(" ORDER BY {}", order.iter().map(|o| format!("{}{}", render(o), if desc { " DESC" } else { "" })).collect::<Vec<_>>().join(", ")));
    }
    let head = format!("{}{}", if q.distinct { "DISTINCT " } else { "" }, list.join(", "));
    let mut tables: Vec<(String, String)> = Vec::new();
    for s in &scopes {
        let key = (s.table.schema.to_string(), s.table.name.to_string());
        if !tables.contains(&key) {
            tables.push(key);
        }
    }
    Ok(Plan { tables, head, tail, limit })
}

/// A literal as Chopmark writes it: a number as its checked digits, a text as the hex of its
/// UTF-8 bytes with the utf8mb4 introducer (a literal, read by MySQL as the agent's quoted
/// text would be, and nothing in it can be read as SQL).
fn literal_sql(l: &Lit) -> String {
    match l {
        Lit::Num(n) => n.clone(),
        Lit::Str(s) => format!("_utf8mb4 X'{}'", hex(s.as_bytes())),
        Lit::True => "TRUE".into(),
        Lit::False => "FALSE".into(),
    }
}

/// A literal has the kind of its column (C2): a number, TRUE or FALSE for a numeric column, a
/// quoted text for any other. So MySQL converts neither the stored values (a text column
/// compared with a number: every row, and every text that is no number counts as 0) nor the
/// literal, and an IN list is of one kind, which MySQL searches as a sorted list (N3: one
/// number among 99 texts made it compare a 20 MB value with each text, inside one row).
fn kind(col: &Col, shown: &str, literals: &[&Lit]) -> Result<(), Refused> {
    let numeric = class(&col.data_type).numeric();
    let column = format!("{shown} is a {} column", col.data_type.to_ascii_uppercase());
    for l in literals {
        if l.number() && !numeric {
            return Err(by_shape(format!("{column}, compared here with {} (which MySQL takes as a number): for this column, write the value in quotes", l.shown())));
        }
        if !l.number() && numeric {
            return Err(by_shape(format!("{column}, compared here with a quoted text: for this column, write the number without quotes")));
        }
    }
    Ok(())
}

/// One comparison's column, checked against its type. `compared`: how the read writes the
/// comparison (None for IS [NOT] NULL); `literals`: what the column is compared with.
#[allow(clippy::too_many_arguments)]
fn compared_column(
    r: &ColRef,
    compared: Option<&str>,
    literals: &[&Lit],
    resolve: &dyn Fn(&ColRef) -> Result<(usize, Col), Refused>,
    render: &dyn Fn(&(usize, Col)) -> String,
    large: &mut Vec<String>,
    mentions: &mut Vec<String>,
) -> Result<String, Refused> {
    let found = resolve(r)?;
    let col = &found.1;
    let class = class(&col.data_type);
    if let Some(how) = compared {
        if class.null_only() {
            return Err(by_shape(format!(
                "{} is a {} column, and on a JSON or spatial column (or one of a type Chopmark does not know) the read takes only IS NULL and IS NOT NULL: for any other comparison MySQL builds a copy of the whole value as text",
                r.shown(),
                col.data_type.to_ascii_uppercase()
            )));
        }
        if how.ends_with("LIKE") && class.numeric() {
            return Err(by_shape(format!(
                "{} is a {} column, and LIKE compares texts: the read takes LIKE only on a column that is not numeric (compare a number with =, <, >, BETWEEN or IN, written without quotes)",
                r.shown(),
                col.data_type.to_ascii_uppercase()
            )));
        }
        kind(col, &r.shown(), literals)?;
        if class.large() {
            large.push(format!("{} {how}", r.shown()));
        }
    }
    if !class.bounded() {
        mentions.push(format!("{} (in WHERE)", r.shown()));
    }
    Ok(render(&found))
}

/// The condition as Chopmark writes it, every comparison checked against its column's type.
/// `large`: the comparisons on TEXT and BLOB columns; `mentions`: every place that names a
/// column of unbounded type. `c` is at most MAX_DEPTH brackets and NOTs deep, each of which
/// adds at most two levels here.
fn condition(c: &Cond, resolve: &dyn Fn(&ColRef) -> Result<(usize, Col), Refused>, render: &dyn Fn(&(usize, Col)) -> String, large: &mut Vec<String>, mentions: &mut Vec<String>) -> Result<String, Refused> {
    Ok(match c {
        Cond::And(parts) | Cond::Or(parts) => {
            let joiner = if matches!(c, Cond::And(_)) { " AND " } else { " OR " };
            let mut out = Vec::new();
            for p in parts {
                out.push(condition(p, resolve, render, large, mentions)?);
            }
            format!("({})", out.join(joiner))
        }
        Cond::Not(inner) => format!("(NOT {})", condition(inner, resolve, render, large, mentions)?),
        Cond::Cmp(r, op, l) => format!("({} {op} {})", compared_column(r, Some(op), &[l], resolve, render, large, mentions)?, literal_sql(l)),
        Cond::Between(r, not, a, b) => {
            let how = if *not { "NOT BETWEEN" } else { "BETWEEN" };
            format!("({}{} BETWEEN {} AND {})", compared_column(r, Some(how), &[a, b], resolve, render, large, mentions)?, if *not { " NOT" } else { "" }, literal_sql(a), literal_sql(b))
        }
        Cond::In(r, not, list) => {
            let all: Vec<&Lit> = list.iter().collect();
            let how = if *not { "NOT IN" } else { "IN" };
            format!("({}{} IN ({}))", compared_column(r, Some(how), &all, resolve, render, large, mentions)?, if *not { " NOT" } else { "" }, list.iter().map(literal_sql).collect::<Vec<_>>().join(", "))
        }
        Cond::IsNull(r, not) => format!("({} IS {}NULL)", compared_column(r, None, &[], resolve, render, large, mentions)?, if *not { "NOT " } else { "" }),
        Cond::Like(r, not, p) => {
            let pattern = Lit::Str(p.clone());
            let how = if *not { "NOT LIKE" } else { "LIKE" };
            format!("({}{} LIKE {})", compared_column(r, Some(how), &[&pattern], resolve, render, large, mentions)?, if *not { " NOT" } else { "" }, literal_sql(&pattern))
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn col(name: &str, t: &str) -> Col {
        let text = matches!(class(t), Class::Chars | Class::Text | Class::Enum | Class::Set);
        Col { name: name.into(), data_type: t.into(), column_type: t.into(), collation: text.then(|| "utf8mb4_0900_ai_ci".to_string()), invisible: false, virtual_generated: false }
    }

    fn col_in(name: &str, t: &str, collation: &str) -> Col {
        Col { collation: Some(collation.into()), ..col(name, t) }
    }

    fn part(p: &str) -> Option<Part> {
        if p.starts_with('(') {
            None
        } else if let Some(c) = p.strip_suffix(" DESC") {
            Some(Part { column: c.to_string(), descending: true })
        } else {
            Some(Part { column: p.to_string(), descending: false })
        }
    }

    fn ix(primary: bool, unique: bool, parts: &[&str]) -> Index {
        Index { primary, unique, visible: true, parts: parts.iter().map(|p| part(p)).collect() }
    }

    fn hidden_ix(unique: bool, parts: &[&str]) -> Index {
        Index { visible: false, ..ix(false, unique, parts) }
    }

    fn table(columns: Vec<Col>, indexes: Vec<Index>) -> Shape {
        Shape { base_table: true, columns, indexes }
    }

    /// The tables of round3-read-shape.test.ts, as the catalog gives them, and those the rules of
    /// round 4 need: `docs` (columns of every unbounded type), `ix` (indexes MySQL may not use),
    /// `fa` and `fb` (type families), `wide` (many columns).
    fn shapes() -> Vec<(&'static str, Shape)> {
        vec![
            ("customers", table(vec![col("id", "int"), col("email", "varchar"), col("name", "varchar"), col("city", "varchar")], vec![ix(true, true, &["id"]), ix(false, true, &["email"])])),
            (
                "orders",
                table(
                    vec![col("id", "int"), col("customer_id", "int"), col("contact", "varchar"), col("status", "varchar"), col("total", "decimal"), col("qty", "int"), col("flag", "tinyint"), col("note", "varchar"), col("created", "datetime"), col("body", "longtext"), Col { invisible: true, ..col("hid", "int") }],
                    vec![ix(true, true, &["id"]), ix(false, false, &["customer_id"]), ix(false, false, &["status", "created"]), ix(false, false, &["(lower(contact))"])],
                ),
            ),
            ("order_lines", table(vec![col("order_id", "int"), col("line_no", "int"), col("sku", "varchar")], vec![ix(true, true, &["order_id", "line_no"])])),
            (
                "docs",
                table(
                    vec![col("id", "int"), col("n", "int"), col("s", "varchar"), col("a", "text"), col("b", "mediumtext"), col("c", "blob"), col("tiny", "tinytext"), col("j", "json"), col("g", "geometry"), col("v", "vector")],
                    vec![ix(true, true, &["id"]), ix(false, false, &["n"])],
                ),
            ),
            (
                "ix",
                table(
                    vec![col("id", "int"), col("v", "int"), col("w", "int"), col("f", "int"), col("p", "varchar"), col("uq", "int"), col("up", "varchar"), col("x", "int"), col("y", "int")],
                    vec![ix(true, true, &["id"]), hidden_ix(false, &["v"]), ix(false, false, &["w"]), ix(false, false, &["(f + 0)"]), hidden_ix(true, &["uq"]), Index { parts: vec![None], ..ix(false, true, &[]) }, ix(false, false, &["x", "y DESC"]), ix(false, false, &["y DESC", "x DESC"])],
                ),
            ),
            (
                "fa",
                table(
                    vec![col("id", "int"), col("d", "date"), col_in("code", "varchar", "utf8mb4_bin"), col("f", "float"), col("de", "decimal"), Col { column_type: "enum('a','b')".into(), ..col("e", "enum") }, col("bin", "varbinary"), col("ts", "timestamp")],
                    vec![ix(true, true, &["id"]), ix(false, true, &["d"]), ix(false, true, &["code"]), ix(false, true, &["f"]), ix(false, true, &["de"]), ix(false, true, &["e"]), ix(false, true, &["bin"]), ix(false, true, &["ts"])],
                ),
            ),
            (
                "fb",
                table(
                    vec![col("oid", "int"), col("big", "bigint"), col("tiny", "tinyint"), col("de", "decimal"), col("dtm", "datetime"), col_in("code", "varchar", "utf8mb4_0900_ai_ci"), col_in("code_bin", "char", "utf8mb4_bin"), col("dbl", "double"), col("d", "date"), Col { column_type: "enum('a','c')".into(), ..col("e", "enum") }, Col { column_type: "enum('a','b')".into(), ..col("e2", "enum") }, col("bin", "binary"), col("yr", "year"), col("bt", "bit")],
                    vec![ix(true, true, &["oid"])],
                ),
            ),
            ("wide", table((1..=40).map(|i| col(&format!("c{i}"), "int")).collect(), vec![ix(true, true, &["c1"])])),
        ]
    }

    fn try_plan(text: &str) -> Result<Plan, String> {
        try_refused(text).map_err(|r| r.why)
    }

    fn try_refused(text: &str) -> Result<Plan, Refused> {
        let s = shapes();
        let chosen: Vec<Chosen> = s.iter().map(|(n, sh)| Chosen { schema: "app", name: n, shape: Some(sh) }).collect();
        plan(text, &chosen, "app", 1000, false)
    }

    fn sql(text: &str) -> String {
        try_plan(text).unwrap_or_else(|e| panic!("refused {text}: {e}")).statement(5000)
    }

    fn accepted(text: &str) {
        assert!(try_plan(text).is_ok(), "{text}: {:?}", try_plan(text));
    }

    #[test]
    fn r3_1_the_shape_is_accepted() {
        for text in [
            "SELECT * FROM customers WHERE id = 1",
            "SELECT id, name FROM customers ORDER BY id",
            "SELECT id FROM orders WHERE status <> 'open' ORDER BY id",
            "SELECT id FROM orders WHERE status != 'open'",
            "SELECT id FROM orders WHERE total <= 7.75 AND qty >= -2",
            "SELECT id FROM orders WHERE total BETWEEN 5 AND 20 ORDER BY id",
            "SELECT id FROM orders WHERE customer_id NOT IN (1, 2)",
            "SELECT id FROM customers WHERE city IS NOT NULL",
            "SELECT id FROM customers WHERE name LIKE 'A%'",
            "SELECT id FROM customers WHERE email NOT LIKE '%@example.com'",
            "SELECT id FROM orders WHERE note LIKE '%order%'",
            "SELECT id FROM orders WHERE (status = 'open' OR status = 'paid') AND NOT (qty > 2) ORDER BY id",
            "SELECT id FROM orders WHERE flag = TRUE OR note IS NULL",
            "SELECT COUNT(*) AS n FROM orders",
            "SELECT COUNT(DISTINCT customer_id) AS n, MIN(total), MAX(total), SUM(qty), AVG(qty) FROM orders",
            "SELECT COUNT(note) FROM orders WHERE body = 'x'",
            "SELECT status, COUNT(*) AS n FROM orders GROUP BY status ORDER BY status",
            "SELECT DISTINCT status FROM orders ORDER BY status",
            "SELECT id FROM orders ORDER BY status DESC, created DESC LIMIT 3",
            "SELECT o.id, c.name FROM orders o JOIN customers c ON o.customer_id = c.id WHERE c.city = 'Paris' ORDER BY o.id",
            "SELECT c.email AS e FROM customers AS c INNER JOIN orders AS o ON c.id = o.customer_id",
            "SELECT o.id FROM orders o JOIN customers c ON o.contact = c.email",
            "SELECT `id` FROM `app`.`customers` WHERE `id` = 2;",
            "select id from orders where id = 1",
            "SELECT body FROM orders",
            "SELECT id FROM orders LIMIT 0",
        ] {
            accepted(text);
        }
    }

    #[test]
    fn r3_1_the_statement_is_chopmarks_own() {
        // CANON-01: spacing, case and backticks give one text.
        let a = sql("SELECT id, name FROM customers WHERE city = 'Paris' AND name <> 'x' ORDER BY id LIMIT 10");
        let b = sql("select   id ,name\nfrom\tcustomers   where city='Paris' and name<>'x' order by id limit 10");
        let c = sql("SELECT `id`, `name` FROM `customers` WHERE `city` = 'Paris' AND `name` <> 'x' ORDER BY `id` LIMIT 10");
        assert_eq!(a, b);
        assert_eq!(a, c);
        assert_eq!(
            a,
            "SELECT /*+ MAX_EXECUTION_TIME(5000) */ `t1`.`id`, `t1`.`name` FROM `app`.`customers` AS `t1` WHERE ((`t1`.`city` = _utf8mb4 X'5061726973') AND (`t1`.`name` <> _utf8mb4 X'78')) ORDER BY `t1`.`id` LIMIT 10"
        );
        // `*` expanded, without the invisible column; LIMIT readMaxRows + 1 when none is given.
        assert_eq!(sql("SELECT * FROM customers"), "SELECT /*+ MAX_EXECUTION_TIME(5000) */ `t1`.`id`, `t1`.`email`, `t1`.`name`, `t1`.`city` FROM `app`.`customers` AS `t1` LIMIT 1001");
        assert!(!sql("SELECT * FROM orders").contains("hid"));
        // A literal holding comment markers and quotes is one hex literal.
        let s = sql("SELECT id FROM customers WHERE name = 'x'' /* y */ -- z # w'");
        assert!(s.contains(&format!("_utf8mb4 X'{}'", hex("x' /* y */ -- z # w".as_bytes()))), "{s}");
        assert!(!s.contains("/* y"));
        // Numbers keep their digits; aggregates get a name; the JOIN and GROUP BY are written whole.
        assert_eq!(
            sql("SELECT c.city, COUNT(*) FROM orders o JOIN customers c ON o.customer_id = c.id WHERE o.total = -10.50 GROUP BY c.city ORDER BY c.city DESC"),
            "SELECT /*+ MAX_EXECUTION_TIME(5000) */ `t2`.`city`, COUNT(*) AS `COUNT(*)` FROM `app`.`orders` AS `t1` JOIN `app`.`customers` AS `t2` ON `t1`.`customer_id` = `t2`.`id` WHERE (`t1`.`total` = -10.50) GROUP BY `t2`.`city` ORDER BY `t2`.`city` DESC LIMIT 1001"
        );
        assert!(sql("SELECT COUNT(DISTINCT customer_id) FROM orders").contains("COUNT(DISTINCT `t1`.`customer_id`) AS `COUNT(DISTINCT customer_id)`"));
        assert!(sql("SELECT id FROM orders WHERE id NOT BETWEEN 1 AND 2 OR id IS NULL").contains("((`t1`.`id` NOT BETWEEN 1 AND 2) OR (`t1`.`id` IS NULL))"));
        // A name with a backtick is quoted with it doubled.
        assert!(sql("SELECT id AS `a``b` FROM customers").contains("AS `a``b`"));
        // The items keep the order the agent wrote, aggregates and columns mixed.
        assert!(sql("SELECT COUNT(*) AS n, status, MAX(qty) AS m FROM orders GROUP BY status").contains("COUNT(*) AS `n`, `t1`.`status`, MAX(`t1`.`qty`) AS `m` FROM"));
    }

    fn refused(text: &str, why: &str) {
        let e = try_plan(text).expect_err(text);
        assert!(e.contains(why), "{text}: {e}");
        // No reason claims what is not so (MY-R3-READ-WORDS-02).
        for false_reason in ["does not exist", "no such table", "unknown table", "The database refused", "times the length of the pattern", "compression", "encryption"] {
            assert!(!e.contains(false_reason), "{text}: {e}");
        }
    }

    #[test]
    fn r3_1_refused_functions_and_expressions() {
        refused("SELECT LENGTH(name) FROM customers", "LENGTH(...) is a call");
        refused("SELECT TRIM(BOTH 'ab' FROM name) AS a FROM customers", "TRIM(...) is a call");
        refused("SELECT SUM(CRC32(name)) FROM customers", "one plain column inside SUM");
        refused("SELECT SUM(total + 1) FROM orders", "+ is an operator");
        refused("SELECT COUNT(DISTINCT id, name) FROM customers", "closing bracket of COUNT");
        refused("SELECT SUM(DISTINCT qty) FROM orders", "only COUNT takes DISTINCT");
        refused("SELECT 1", "a literal is not an item");
        refused("SELECT id + 1 AS x FROM customers", "+ is an operator");
        refused("SELECT id+1 AS x FROM customers", "+ is an operator");
        refused("SELECT `COUNT`(*) FROM customers", "a name followed by a bracket");
        refused("SELECT DISTINCT * FROM orders", "DISTINCT takes only");
    }

    #[test]
    fn r3_1_refused_subqueries_and_set_operations() {
        refused("SELECT id FROM (SELECT id FROM customers) d", "derived table");
        refused("WITH r AS (SELECT id FROM customers) SELECT id FROM r", "starts with WITH");
        refused("SELECT id FROM orders WHERE customer_id IN (SELECT id FROM customers)", "a subquery");
        refused("SELECT id FROM orders WHERE customer_id = (SELECT MAX(id) FROM customers)", "a subquery");
        refused("SELECT (SELECT COUNT(*) FROM customers) AS a FROM orders", "a subquery");
        refused("SELECT id FROM orders WHERE EXISTS (SELECT 1 FROM customers)", "EXISTS");
        refused("SELECT id FROM customers UNION SELECT id FROM orders", "a second SELECT");
        refused("TABLE customers", "starts with TABLE");
    }

    #[test]
    fn r3_1_refused_comments_variables_and_literal_forms() {
        refused("SELECT @@version FROM customers", "variable");
        refused("SELECT id FROM customers -- c", "comment");
        refused("SELECT id FROM customers --", "comment");
        refused("SELECT id FROM customers # c", "comment");
        refused("SELECT id /* c */ FROM customers", "comment");
        refused("SELECT id FROM customers WHERE id = 0x01", "0x01 is a hexadecimal or bit literal");
        refused("SELECT id FROM customers WHERE id = 0b1", "0b1 is a hexadecimal or bit literal");
        refused("SELECT id FROM customers WHERE name = X'41'", "X before a quoted text (a typed or prefixed literal)");
        refused("SELECT id FROM customers WHERE name = _utf8mb4'Ann'", "before a quoted text");
        refused("SELECT id FROM orders WHERE created = DATE '2026-01-01'", "DATE before a quoted text");
        refused("SELECT id FROM customers WHERE name = 'Ann' COLLATE utf8mb4_bin", "not COLLATE");
        refused("SELECT id FROM orders WHERE created = {d '2026-01-01'}", "character {");
        refused("SELECT id FROM customers WHERE name = 'a' 'b'", "not a quoted text");
        refused("SELECT id FROM customers WHERE name = \"Ann\"", "double quote");
    }

    #[test]
    fn r3_1_refused_tables_outside_the_installation() {
        refused("SELECT id FROM `app.customers`", "is not one of the tables");
        refused("SELECT id FROM secrets", "is not one of the tables this installation reads (app.customers, app.orders, app.order_lines, ");
        refused("SELECT id FROM other.orders", "other.orders is not one of the tables");
        refused("SELECT id FROM customers, orders", "after a comma");
        refused("SELECT id FROM app.customers.x", "at most its database before it");
    }

    #[test]
    fn r3_1_refused_the_join() {
        refused("SELECT o.id FROM orders o JOIN customers c ON o.customer_id = c.id JOIN order_lines l ON l.order_id = o.id", "at most one JOIN");
        refused("SELECT o.id FROM orders o JOIN customers c ON o.status = c.name", "neither");
        refused("SELECT o.id FROM orders o JOIN order_lines l ON o.customer_id = l.order_id", "neither");
        refused("SELECT o.id FROM orders o LEFT JOIN customers c ON o.customer_id = c.id", "not LEFT");
        refused("SELECT o.id FROM orders o JOIN customers c USING (id)", "not USING");
        refused("SELECT o.id FROM orders o JOIN customers c ON o.customer_id = c.id AND c.id = 1", "one equality");
        refused("SELECT o.id FROM orders o JOIN customers c ON o.customer_id > c.id", "= between");
        refused("SELECT o.id FROM orders o NATURAL JOIN customers c", "not NATURAL");
        refused("SELECT o.id FROM orders o JOIN orders p ON o.body = p.id", "LONGTEXT column");
        refused("SELECT o.id FROM orders o JOIN customers c ON o.customer_id = c.id ORDER BY c.id", "first table");
        refused("SELECT id FROM orders o JOIN customers c ON o.customer_id = c.id", "both tables have a column named id");
        refused("SELECT o.id FROM orders a JOIN orders a ON a.id = a.id", "both tables are named a");
        refused("SELECT o.id FROM orders o JOIN customers c ON (o.customer_id = c.id)", "ON is followed by a bracket");
    }

    #[test]
    fn r3_1_refused_where() {
        refused("SELECT id FROM orders WHERE qty = customer_id", "customer_id is not a literal");
        refused("SELECT id FROM orders WHERE id = 1 XOR id = 2", "not XOR");
        refused("SELECT id FROM orders WHERE id <=> 1", "<=>");
        refused("SELECT id FROM orders WHERE id = 1 && id = 2", "&&");
        refused("SELECT id FROM orders WHERE flag IS TRUE", "NULL after IS");
        refused("SELECT id FROM orders WHERE 1 = id", "starts with a column, not a literal");
        refused("SELECT id FROM orders WHERE id IN ()", "empty IN");
        refused(&format!("SELECT id FROM orders WHERE id IN ({})", (1..=101).map(|i| i.to_string()).collect::<Vec<_>>().join(",")), "101 literals, and the read takes at most 100");
        refused(&format!("SELECT id FROM orders WHERE {}", (1..=51).map(|i| format!("id = {i}")).collect::<Vec<_>>().join(" OR ")), "51 comparisons, and the read takes at most 50");
        refused(&format!("SELECT id FROM orders WHERE note = '{}'", "x".repeat(1001)), "1,001 characters long, and the read takes at most 1,000");
        refused(&format!("SELECT id FROM customers{}WHERE id = 2", " ".repeat(4001 - 36)), "4,001 characters long, and the read takes at most 4,000");
        refused("SELECT id FROM orders WHERE id BETWEEN qty AND 5", "qty is not a literal");
    }

    #[test]
    fn r3_1_refused_like() {
        refused("SELECT id FROM orders WHERE note LIKE 'a%b'", "% inside it");
        refused("SELECT id FROM orders WHERE note LIKE '%gift_wrap%'", "holds _");
        refused("SELECT id FROM orders WHERE note LIKE '%a!%' ESCAPE '!'", "ESCAPE");
        refused("SELECT id FROM orders WHERE note LIKE 'a%' ESCAPE '!'", "ESCAPE");
        refused("SELECT id FROM orders WHERE note LIKE '%a\\%'", "backslash");
        refused(&format!("SELECT id FROM orders WHERE note LIKE '{}%'", "x".repeat(100)), "101 characters long, and the read takes at most 100");
        refused("SELECT id FROM orders WHERE note LIKE contact", "a pattern between single quotes");
        refused("SELECT id FROM orders WHERE note LIKE '%%a'", "% inside it");
        refused(&format!("SELECT id FROM orders WHERE note LIKE '%{}%'", "x".repeat(17)), "at most 16 characters besides its %, and this one holds 17");
        refused(&format!("SELECT id FROM orders WHERE note LIKE '%{}'", "x".repeat(17)), "at most 16");
        refused("SELECT id FROM orders WHERE note REGEXP 'a'", "not REGEXP");
        refused("SELECT id FROM orders WHERE note SOUNDS LIKE 'a'", "not SOUNDS");
        // Review R6b-17: a word before a quoted text is called a prefixed literal only when it is one.
        let e = try_plan("SELECT id FROM orders WHERE qty = 1 LIKE 'x'").unwrap_err();
        assert!(e.contains("not LIKE") && !e.contains("prefixed literal"), "{e}");
        let e = try_plan("SELECT id FROM orders ORDER BY id ESCAPE 'x'").unwrap_err();
        assert!(e.contains("not ESCAPE") && !e.contains("prefixed literal"), "{e}");
    }

    #[test]
    fn r3_1_refused_order_group_and_limit() {
        refused("SELECT id, SUM(qty) OVER (ORDER BY id) FROM orders", "OVER");
        refused("SELECT id FROM orders GROUP BY id HAVING COUNT(*) > 0", "not HAVING");
        refused("SELECT status, COUNT(*) FROM orders GROUP BY status WITH ROLLUP", "not WITH");
        refused("SELECT id FROM orders ORDER BY created", "not the start of one index");
        refused("SELECT id FROM orders ORDER BY qty", "not the start of one index");
        refused("SELECT id FROM orders ORDER BY contact", "not the start of one index");
        refused("SELECT id FROM orders ORDER BY status ASC, created DESC", "two directions");
        refused("SELECT id FROM orders ORDER BY status, created DESC", "two directions");
        refused("SELECT status, COUNT(*) AS n FROM orders", "not in GROUP BY");
        refused("SELECT status, qty, COUNT(*) FROM orders GROUP BY status", "qty stands beside");
        refused("SELECT id FROM orders ORDER BY 1", "a position");
        refused("SELECT status, COUNT(*) FROM orders GROUP BY 1", "a position");
        refused("SELECT id FROM orders ORDER BY id LIMIT 2 OFFSET 1", "not OFFSET");
        refused("SELECT id FROM orders ORDER BY id LIMIT 1, 2", "not \",\"");
        refused("SELECT id FROM orders LIMIT 1001", "LIMIT 1001 is more than readMaxRows, 1000");
        refused("SELECT body, COUNT(*) FROM orders GROUP BY body", "GROUP BY takes only");
        refused("SELECT DISTINCT customer_id FROM orders ORDER BY id", "orders only by columns it also selects");
        refused("SELECT COUNT(*) FROM orders ORDER BY id", "nothing to order");
        refused("SELECT status, COUNT(*) FROM orders GROUP BY status, status", "GROUP BY names status twice");
    }

    #[test]
    fn r3_1_refused_locking_and_other_statements() {
        refused("SELECT id FROM customers WHERE id = 1 FOR SHARE", "not FOR");
        refused("SELECT id FROM customers INTO @x", "variable");
        refused("SELECT id FROM customers; SELECT id FROM orders", "not SELECT");
        refused("SHOW TABLES", "starts with SHOW");
        refused("SELECT SQL_NO_CACHE id FROM customers", "no column named `SQL_NO_CACHE`");
        refused("SELECT id FROM customers USE INDEX (PRIMARY)", "not USE");
        refused("SELECT id FROM customers PARTITION (p0)", "not PARTITION");
        let e = try_plan("SELECT ALL id FROM customers").unwrap_err();
        assert!(e.contains("SELECT ALL is not part of the read's shape") && !e.contains("no column named"), "{e}");
    }

    #[test]
    fn r3_1_refused_unbounded_types_and_names() {
        refused("SELECT MAX(body) FROM orders", "LONGTEXT column, and MAX takes only columns of bounded type");
        refused("SELECT COUNT(DISTINCT body) FROM orders", "COUNT(DISTINCT ...) takes only");
        refused("SELECT DISTINCT body FROM orders", "DISTINCT takes only");
        refused("SELECT id FROM customers WHERE nope = 1", "app.customers has no column named nope");
    }

    #[test]
    fn r3_1_the_lexer_reads_literals_and_names_as_mysql_does() {
        let toks = |text: &str| lex(text).map(|(t, _)| t);
        assert_eq!(toks("'it''s' `a``b` 10.50 -7 x$1 é").unwrap(), vec![Tok::Str("it's".into()), Tok::Name("a`b".into()), Tok::Num("10.50".into()), Tok::Sym("-"), Tok::Num("7".into()), Tok::Word("x$1".into()), Tok::Word("é".into()), Tok::End]);
        assert_eq!(toks("a<>b!=c<=d>=e").unwrap().iter().filter(|t| matches!(t, Tok::Sym(_))).count(), 4);
        assert!(toks("'open").unwrap_err().contains("not closed"));
        assert!(toks("`open").unwrap_err().contains("not closed"));
        assert!(toks("``").unwrap_err().contains("empty name"));
        assert!(toks("a\u{00A0}b").unwrap_err().contains("U+00A0"));
        assert!(toks("a\u{200B}b").unwrap_err().contains("U+200B"));
        assert!(toks("x := 1").unwrap_err().contains(":= is an operator"));
        // Which token stands right after the one before it: what tells -5 from - 5.
        assert_eq!(lex("a = -5").unwrap().1, vec![false, false, false, true, false]);
        assert_eq!(lex("a=- 5").unwrap().1, vec![false, true, true, false, false]);
    }

    #[test]
    fn r3_1_names_resolve_without_case_and_qualifiers_by_alias() {
        // Column names are compared without case, and written as the catalog names them.
        assert!(sql("SELECT ID, Name FROM customers").contains("`t1`.`id`, `t1`.`name`"));
        // A table given an alias is qualified by it; the agent's aliases never reach the statement.
        let s = sql("SELECT x.id FROM customers AS x WHERE x.id = 1");
        assert!(s.contains("`app`.`customers` AS `t1`") && !s.contains("`x`"), "{s}");
        assert!(try_plan("SELECT y.id FROM customers AS x").unwrap_err().contains("names no table of the read"));
        // A column named count, min or max is a column, not a call.
        let s = shapes();
        let mut t = s[0].1.clone();
        t.columns.push(col("count", "int"));
        let chosen = [Chosen { schema: "app", name: "customers", shape: Some(&t) }];
        assert!(plan("SELECT count FROM customers", &chosen, "app", 10, false).unwrap().statement(1).contains("`t1`.`count`"));
    }

    #[test]
    fn r3_1_texts_are_written_as_hex_with_the_introducer() {
        assert_eq!(literal_sql(&Lit::Str(String::new())), "_utf8mb4 X''");
        assert_eq!(literal_sql(&Lit::Str("é'".into())), "_utf8mb4 X'c3a927'");
        assert_eq!(literal_sql(&Lit::Num("-0.5".into())), "-0.5");
        let s = sql("SELECT id FROM orders WHERE note LIKE '%ab%' AND status IN ('a', 'b') AND flag = FALSE");
        assert!(s.contains("LIKE _utf8mb4 X'25616225'") && s.contains("IN (_utf8mb4 X'61', _utf8mb4 X'62')") && s.contains("= FALSE"), "{s}");
    }

    #[test]
    fn r3_1_a_table_whose_shape_is_unknown_is_refused_before_any_connection() {
        let chosen = [Chosen { schema: "app", name: "customers", shape: None }];
        let e = plan("SELECT id FROM customers", &chosen, "app", 10, false).unwrap_err();
        assert!(e.why.contains("could not read the columns of app.customers") && !e.why.contains("no such table"), "{e:?}");
        assert!(e.from_shape);
    }

    #[test]
    fn a1_only_a_pattern_that_starts_with_percent_is_held_to_16_characters() {
        accepted(&format!("SELECT id FROM orders WHERE note LIKE '{}%'", "x".repeat(50)));
        accepted(&format!("SELECT id FROM orders WHERE note LIKE '{}'", "x".repeat(100)));
        accepted(&format!("SELECT id FROM orders WHERE note NOT LIKE '%{}'", "x".repeat(16)));
        let e = try_plan(&format!("SELECT id FROM orders WHERE note NOT LIKE '%{}%'", "x".repeat(17))).unwrap_err();
        assert!(e.contains("at most 16 characters besides its %"), "{e}");
        accepted("SELECT id FROM orders WHERE note LIKE '%'");
    }

    #[test]
    fn r3_1_the_limits_are_at_their_numbers() {
        // At the limit is accepted, one past it refused (the conformance cases A26, A49-A52, R095-R098, R105).
        accepted(&format!("SELECT id FROM orders WHERE note = '{}'", "x".repeat(1000)));
        accepted(&format!("SELECT id FROM orders WHERE id IN ({})", (1..=100).map(|i| i.to_string()).collect::<Vec<_>>().join(",")));
        accepted(&format!("SELECT id FROM orders WHERE {}", (1..=50).map(|i| format!("id = {i}")).collect::<Vec<_>>().join(" OR ")));
        accepted(&format!("SELECT id FROM orders WHERE note LIKE '{}%'", "x".repeat(99)));
        accepted(&format!("SELECT id FROM orders WHERE note LIKE '%{}%'", "x".repeat(16)));
        let text = format!("SELECT id FROM customers{}WHERE id = 2", " ".repeat(4000 - 36));
        assert_eq!(text.chars().count(), 4000);
        accepted(&text);
        accepted("SELECT id FROM orders LIMIT 1000");
        // Multi-byte characters count as characters, not bytes.
        accepted(&format!("SELECT id FROM orders WHERE note = '{}'", "é".repeat(1000)));
        // A doubled quote is one character.
        accepted(&format!("SELECT id FROM orders WHERE note = '{}'", "''".repeat(1000)));
        refused(&format!("SELECT id FROM orders WHERE note = '{}'", "''".repeat(1001)), "1,001 characters long");
        assert_eq!(thousands(4000), "4,000");
        assert_eq!(thousands(1_000_000), "1,000,000");
        assert_eq!(thousands(50), "50");
    }

    #[test]
    fn r3_1_the_sentence_says_what_the_read_takes_with_an_example_it_takes() {
        let s = shapes();
        let chosen: Vec<Chosen> = s.iter().map(|(n, sh)| Chosen { schema: "app", name: n, shape: Some(sh) }).collect();
        let said = accepts(&example(&chosen, 1000));
        for word in ["SELECT", "JOIN", "WHERE", "GROUP BY", "ORDER BY", "LIMIT", "rows", "compute"] {
            assert!(said.contains(word), "{word}");
        }
        let shown = said.split("For example: ").nth(1).and_then(|t| t.split(". ").next()).expect("an example");
        assert_eq!(shown, "SELECT * FROM app.customers LIMIT 10");
        accepted(shown);
        assert!(example(&chosen, 3).contains("LIMIT 3."));
        // readMaxRows 0: the example is still a read that is taken.
        assert_eq!(example(&chosen[..1], 0), "For example: SELECT * FROM app.customers LIMIT 0.");
        assert!(plan("SELECT * FROM app.customers LIMIT 0", &chosen, "app", 0, false).is_ok());
        // A table whose `*` the read refuses (more than two columns of unbounded type; ruling C3)
        // is not the example's `*`: two of its bounded columns are named.
        let docs: Vec<Chosen> = chosen.iter().filter(|c| c.name == "docs").map(|c| Chosen { schema: c.schema, name: c.name, shape: c.shape }).collect();
        let shown = example(&docs, 1000);
        assert_eq!(shown, "For example: SELECT id, n FROM app.docs LIMIT 10.");
        accepted("SELECT id, n FROM app.docs LIMIT 10");
        // A table of unbounded columns only: two of them, which the read takes.
        let blobs = table(vec![col("a", "text"), col("b", "blob"), col("c", "json")], vec![]);
        let only = [Chosen { schema: "app", name: "blobs", shape: Some(&blobs) }];
        assert_eq!(example(&only, 1000), "For example: SELECT a, b FROM app.blobs LIMIT 10.");
        assert!(plan("SELECT a, b FROM app.blobs LIMIT 10", &only, "app", 1000, false).is_ok());
        // Nothing known of the table, or a view in its place: the sentence claims no read that is taken now.
        let unknown = [Chosen { schema: "app", name: "t", shape: None }];
        assert!(example(&unknown, 1000).starts_with("For example, once Chopmark can read the columns of app.t (it could not at its last look): SELECT * FROM app.t LIMIT 10."));
        let view = Shape { base_table: false, ..s[0].1.clone() };
        assert!(example(&[Chosen { schema: "app", name: "t", shape: Some(&view) }], 1000).starts_with("For example, once Chopmark can read"));
    }

    #[test]
    fn r3_1_only_bounded_types_are_bounded() {
        for t in ["int", "BIGINT", "decimal", "double", "date", "datetime", "timestamp", "time", "year", "char", "varchar", "binary", "varbinary", "enum", "set", "bit", "tinyint", "smallint", "mediumint", "float"] {
            assert!(bounded(t), "{t}");
        }
        for t in ["text", "tinytext", "mediumtext", "longtext", "blob", "tinyblob", "mediumblob", "longblob", "json", "geometry", "point", "linestring", "polygon", "multipoint", "geomcollection", "vector", "a type of a later release"] {
            assert!(!bounded(t), "{t}");
        }
        // C2: the columns a number is compared with.
        for t in ["tinyint", "int", "bigint", "decimal", "float", "double", "bit", "year"] {
            assert!(class(t).numeric(), "{t}");
        }
        for t in ["char", "varchar", "binary", "varbinary", "date", "datetime", "timestamp", "time", "enum", "set", "text", "blob", "json", "geometry"] {
            assert!(!class(t).numeric(), "{t}");
        }
    }

    // ---- fix round 4 ---------------------------------------------------------------------------

    #[test]
    fn r4_1_no_item_twice() {
        // Once each: a column, each aggregate of it, COUNT(x) and COUNT(DISTINCT x).
        accepted("SELECT qty, COUNT(qty), MIN(qty), MAX(qty), SUM(qty), AVG(qty), COUNT(*) FROM orders GROUP BY qty");
        accepted("SELECT COUNT(qty), COUNT(DISTINCT qty) FROM orders");
        accepted("SELECT MIN(qty), MIN(total), MAX(qty), MAX(total) FROM orders");
        // Both sides of a self-join are two columns.
        accepted("SELECT x.id, y.id AS other FROM orders x JOIN orders y ON x.id = y.id");
        for text in [
            "SELECT qty, qty FROM orders",
            "SELECT qty, QTY FROM orders",
            "SELECT qty, `qty` FROM orders",
            "SELECT qty AS x, qty AS y FROM orders",
            "SELECT qty, orders.qty FROM orders",
            "SELECT x.qty, qty FROM orders AS x",
            "SELECT body, id, body FROM orders",
            "SELECT status, COUNT(*), status FROM orders GROUP BY status",
        ] {
            refused(text, "the items name the same column twice");
        }
        for text in [
            "SELECT COUNT(qty), COUNT(qty) FROM orders",
            "SELECT COUNT(*), COUNT(*) FROM orders",
            "SELECT MIN(note), MIN(note) FROM orders",
            "SELECT count(qty), COUNT(QTY) FROM orders",
            "SELECT SUM(qty), SUM(`qty`) FROM orders",
            "SELECT MAX(qty) AS hi, MAX(qty) AS top FROM orders",
            "SELECT AVG(qty), AVG(orders.qty) FROM orders",
        ] {
            refused(text, "the items name the same aggregate twice");
        }
        // `*` stands alone.
        for text in ["SELECT *, id FROM customers", "SELECT id, * FROM customers", "SELECT *, * FROM customers"] {
            refused(text, "takes * only alone");
        }
        refused("SELECT customers.* FROM customers", "customers.* is not part of the read's shape");
        refused("SELECT x.*, o.id FROM customers x JOIN orders o ON o.customer_id = x.id", "x.* is not part of the read's shape");
        refused("SELECT *, COUNT(*) FROM customers", "takes * only alone");
    }

    #[test]
    fn r4_1_d2_at_most_32_items_and_8_aggregates() {
        let columns = |n: usize| (1..=n).map(|i| format!("c{i}")).collect::<Vec<_>>().join(", ");
        accepted(&format!("SELECT {} FROM wide", columns(32)));
        let e = try_refused(&format!("SELECT {} FROM wide", columns(33))).unwrap_err();
        assert!(e.why.contains("more than 32 items, and takes at most 32") && !e.from_shape, "{e:?}");
        // `*` is one item, whatever it gives (A-R7-1).
        accepted("SELECT * FROM wide");
        // D2: eight aggregates, COUNT(*) among them.
        let aggregates = |n: usize| (1..=n).map(|i| if i == 1 { "COUNT(*)".to_string() } else { format!("MAX(c{i})") }).collect::<Vec<_>>().join(", ");
        accepted(&format!("SELECT {} FROM wide", aggregates(8)));
        accepted(&format!("SELECT c1, c2, c3, c4, {} FROM wide GROUP BY c1, c2, c3, c4", aggregates(8)));
        let e = try_refused(&format!("SELECT {} FROM wide", aggregates(9))).unwrap_err();
        assert!(e.why.contains("names 9 aggregates") && e.why.contains("at most 8") && !e.from_shape, "{e:?}");
        // 24 plain columns beside 8 aggregates cannot be written (GROUP BY takes 4): the widest
        // grouped read is 4 columns and 8 aggregates.
        refused(&format!("SELECT {}, {} FROM wide GROUP BY c1, c2, c3, c4", columns(5), aggregates(8)), "c5 stands beside an aggregate but is not in GROUP BY");
    }

    #[test]
    fn r4_1_one_distinct_operation() {
        accepted("SELECT DISTINCT status FROM orders");
        accepted("SELECT COUNT(DISTINCT status) FROM orders");
        accepted("SELECT status, COUNT(DISTINCT note), COUNT(note), COUNT(*) FROM orders GROUP BY status");
        for text in [
            "SELECT COUNT(DISTINCT qty), COUNT(DISTINCT total) FROM orders",
            "SELECT DISTINCT status, COUNT(DISTINCT qty) FROM orders GROUP BY status",
            "SELECT DISTINCT COUNT(DISTINCT qty) FROM orders",
            "SELECT status, COUNT(DISTINCT qty), COUNT(DISTINCT note) FROM orders GROUP BY status",
        ] {
            let e = try_refused(text).unwrap_err();
            assert!(e.why.contains("holds 2 distinct operations") && e.why.contains("at most one") && !e.from_shape, "{text}: {e:?}");
        }
    }

    #[test]
    fn r4_1_json_and_spatial_columns_take_only_is_null() {
        accepted("SELECT id FROM docs WHERE j IS NULL");
        accepted("SELECT id FROM docs WHERE j IS NOT NULL AND g IS NOT NULL");
        accepted("SELECT id FROM docs WHERE NOT (v IS NULL)");
        for column in ["j", "g", "v"] {
            for cmp in ["= 'x'", "<> 'x'", "!= 'x'", "< 'x'", "<= 'x'", "> 'x'", ">= 'x'", "BETWEEN 'a' AND 'z'", "NOT BETWEEN 'a' AND 'z'", "IN ('a', 'b')", "NOT IN ('a')", "LIKE 'q%'", "NOT LIKE '%q%'", "= 1"] {
                let text = format!("SELECT id FROM docs WHERE n = 1 AND (id = 2 OR NOT ({column} {cmp}))");
                let e = try_refused(&text).unwrap_err();
                assert!(e.why.starts_with(&format!("{column} is a ")) && e.why.contains("only IS NULL and IS NOT NULL") && e.from_shape, "{text}: {e:?}");
            }
        }
    }

    #[test]
    fn r4_1_text_and_blob_columns_take_one_comparison_in_the_whole_read() {
        // One comparison of any kind, beside 49 on bounded columns; IS [NOT] NULL does not count.
        for cmp in ["a = 'x'", "a <> 'x'", "a < 'x'", "a BETWEEN 'a' AND 'g'", "a NOT IN ('a', 'b')", "a LIKE '%x%'", "c NOT LIKE 'x%'", "tiny = 'x'"] {
            accepted(&format!("SELECT id FROM docs WHERE {cmp} OR {}", (1..=49).map(|i| format!("n = {i}")).collect::<Vec<_>>().join(" OR ")));
        }
        accepted("SELECT id FROM docs WHERE a LIKE 'f%' AND tiny IS NOT NULL");
        accepted("SELECT id FROM docs WHERE c IS NULL AND (NOT (a IS NULL) OR n = 3)");
        accepted("SELECT d.id FROM docs d JOIN orders o ON o.id = d.id WHERE o.body IN ('x', 'y') AND d.a IS NOT NULL");
        for text in [
            "SELECT id FROM docs WHERE a = 'a' OR a = 'b'",
            "SELECT id FROM docs WHERE a = 'a' AND c = 'b'",
            "SELECT id FROM docs WHERE a = 'a' AND tiny = 'b'",
            "SELECT d.id FROM docs d JOIN orders o ON o.id = d.id WHERE d.a = 'a' AND o.body = 'b'",
            "SELECT id FROM docs WHERE a = 'a' AND NOT a = 'b'",
            "SELECT id FROM docs WHERE (a = 'a') OR ((b <> 'b'))",
            "SELECT id FROM docs WHERE a BETWEEN 'a' AND 'c' AND a > 'b'",
            "SELECT id FROM docs WHERE a LIKE '%a%' OR a LIKE '%b%'",
            "SELECT id FROM docs WHERE n = 1 AND (id = 2 OR (a NOT IN ('a') AND (n = 3 OR NOT (tiny NOT BETWEEN 'a' AND 'b'))))",
        ] {
            let e = try_refused(text).unwrap_err();
            assert!(e.why.contains("compares TEXT or BLOB columns 2 times") && e.why.contains("one such comparison in all") && e.from_shape, "{text}: {e:?}");
        }
    }

    #[test]
    fn c3_columns_of_unbounded_type_are_named_at_most_twice() {
        // Two mentions, in every arrangement: items, WHERE, both tables, both sides of a self-join.
        for text in [
            "SELECT id, a, b FROM docs",
            "SELECT a FROM docs WHERE b = 'b1'",
            "SELECT id, a FROM docs WHERE a IS NOT NULL",
            "SELECT id FROM docs WHERE a IS NULL OR c IS NULL",
            "SELECT d.a, o.body FROM docs d JOIN orders o ON d.n = o.id",
            "SELECT x.id, x.a, y.a AS other FROM docs x JOIN docs y ON x.id = y.id",
            "SELECT * FROM orders",
        ] {
            accepted(text);
        }
        for text in [
            "SELECT a, b, c FROM docs",
            "SELECT a, b FROM docs WHERE c IS NULL",
            "SELECT a FROM docs WHERE a IS NOT NULL AND a <> 'x'",
            "SELECT id FROM docs WHERE a IS NULL AND b IS NULL AND c IS NULL",
            "SELECT d.a, d.b, o.body FROM docs d JOIN orders o ON d.n = o.id",
            "SELECT o.body FROM docs d JOIN orders o ON d.n = o.id WHERE d.a IS NULL OR d.c IS NULL",
            "SELECT x.a, y.a AS other, y.b AS third FROM docs x JOIN docs y ON x.id = y.id",
        ] {
            let e = try_refused(text).unwrap_err();
            assert!(e.why.contains("names columns of unbounded type 3 times") && e.why.contains("at most 2 such mentions") && e.from_shape, "{text}: {e:?}");
        }
        // `*` counts by what it gives, and the refusal lists those columns and no other.
        let e = try_plan("SELECT * FROM docs").unwrap_err();
        assert!(e.starts_with("* gives 7 columns of unbounded type (a, b, c, tiny, j, g, v), and one read names at most 2 such columns"), "{e}");
        let e = try_plan("SELECT * FROM docs d JOIN orders o ON d.n = o.id").unwrap_err();
        assert!(e.contains("(d.a, d.b, d.c, d.tiny, d.j, d.g, d.v, o.body)"), "{e}");
        refused("SELECT * FROM orders WHERE body IS NULL AND body = 'x'", "names columns of unbounded type 3 times (body (through *), body (in WHERE), body (in WHERE))");
        // COUNT(col) takes a bounded column; COUNT(*) is unchanged.
        for column in ["a", "b", "c", "j", "g"] {
            let e = try_refused(&format!("SELECT COUNT({column}) AS x FROM docs")).unwrap_err();
            assert!(e.why.starts_with(&format!("{column} is a ")) && e.why.contains("COUNT takes only columns of bounded type") && e.why.contains(&format!("add {column} IS NOT NULL to WHERE")) && e.from_shape, "{e:?}");
        }
        accepted("SELECT COUNT(*) AS x FROM docs WHERE a IS NOT NULL");
        accepted("SELECT COUNT(s) AS x, COUNT(n) AS y FROM docs");
    }

    #[test]
    fn c4_group_by_at_most_4_columns_and_distinct_at_most_4_items() {
        accepted("SELECT c1, c2, c3, c4, COUNT(*) AS n, MAX(c5) AS hi FROM wide GROUP BY c1, c2, c3, c4");
        accepted("SELECT COUNT(*) AS n FROM wide GROUP BY c1, c2, c3, c4");
        let e = try_refused("SELECT COUNT(*) AS n FROM wide GROUP BY c1, c2, c3, c4, c5").unwrap_err();
        assert!(e.why.contains("GROUP BY names more than 4 columns, and the read takes at most 4") && !e.from_shape, "{e:?}");
        refused("SELECT COUNT(*) AS n FROM wide x JOIN wide y ON x.c1 = y.c1 GROUP BY x.c1, x.c2, x.c3, y.c1, y.c2", "more than 4 columns");
        accepted("SELECT DISTINCT c1, c2, c3, c4 FROM wide");
        refused("SELECT DISTINCT c1, c2, c3, c4, c5 FROM wide", "SELECT DISTINCT is over 5 items");
        refused("SELECT DISTINCT * FROM customers JOIN order_lines ON order_id = id", "SELECT DISTINCT is over 7 items (* counts as the columns it gives), and the read takes DISTINCT over at most 4");
        accepted("SELECT DISTINCT * FROM customers");
        accepted("SELECT c1, c2, c3, c4, c5 FROM wide");
    }

    #[test]
    fn c2_a_literal_has_the_kind_of_its_column() {
        // A number, TRUE or FALSE with a numeric column; a quoted text with any other.
        for text in [
            "SELECT oid FROM fb WHERE big = 1 OR tiny <> 2 OR de < 10.50 OR dbl BETWEEN 1.5 AND 2.5 OR yr IN (2025, 2026) OR bt NOT IN (5)",
            "SELECT oid FROM fb WHERE tiny = TRUE OR big <> FALSE OR tiny IN (TRUE, FALSE)",
            "SELECT oid FROM fb WHERE code = '1' OR code_bin <> 'a' OR d < '2026-01-02' OR dtm BETWEEN '2026-01-01 10:00:00' AND '2026-01-02' OR e IN ('a', 'b') OR bin NOT IN ('x')",
            "SELECT id FROM docs WHERE a IN ('1', 'x')",
            "SELECT oid FROM fb WHERE code LIKE 'a%' OR d LIKE '2026%' OR e LIKE 'a%'",
        ] {
            accepted(text);
        }
        for (cmp, column) in [("big = '1'", "big"), ("de <> '10.50'", "de"), ("dbl < '2.5'", "dbl"), ("bt BETWEEN '5' AND '6'", "bt"), ("yr IN ('2025', '2026')", "yr"), ("tiny NOT IN ('1')", "tiny"), ("big IN (1, '2')", "big"), ("big BETWEEN 1 AND '3'", "big")] {
            let e = try_refused(&format!("SELECT oid FROM fb WHERE {cmp}")).unwrap_err();
            assert!(e.why.starts_with(&format!("{column} is a ")) && e.why.contains("write the number without quotes") && e.from_shape, "{cmp}: {e:?}");
        }
        for (cmp, column) in [
            ("code = 1", "code"),
            ("code_bin <> 2", "code_bin"),
            ("d < 20260102", "d"),
            ("dtm BETWEEN 20260101100000 AND 20260102100000", "dtm"),
            ("e IN (1, 2)", "e"),
            ("bin NOT IN (1)", "bin"),
            ("code IN ('a', 1)", "code"),
            ("code IN (1, 'a')", "code"),
            ("code NOT IN ('a', 'b', TRUE)", "code"),
            ("code BETWEEN 'a' AND 3", "code"),
            ("d BETWEEN '2026-01-01' AND 20260103", "d"),
            ("code = TRUE", "code"),
            ("d = FALSE", "d"),
        ] {
            let e = try_refused(&format!("SELECT oid FROM fb WHERE {cmp}")).unwrap_err();
            assert!(e.why.starts_with(&format!("{column} is a ")) && e.why.contains("write the value in quotes") && e.from_shape, "{cmp}: {e:?}");
        }
        // The read of TESTCASES N3: one number among 99 texts on a TEXT column.
        let list = (0..100).map(|j| if j == 0 { "1".to_string() } else { format!("'w{j}'") }).collect::<Vec<_>>().join(", ");
        refused(&format!("SELECT id FROM docs WHERE a IN ({list})"), "write the value in quotes");
        // LIKE compares texts.
        refused("SELECT oid FROM fb WHERE big LIKE '1%'", "big is a BIGINT column, and LIKE compares texts");
        refused("SELECT oid FROM fb WHERE bt NOT LIKE '1%'", "bt is a BIT column, and LIKE compares texts");
        // NULL comes only after IS, and the reason names IS [NOT] NULL (addendum B5).
        for (cmp, said) in [
            ("code = NULL", "code = NULL is never true"),
            ("code <> NULL", "code <> NULL is never true"),
            ("code != NULL", "code != NULL is never true"),
            ("big < NULL", "big < NULL is never true"),
            ("code IN ('a', NULL)", "NULL is not a member of an IN list"),
            ("big NOT IN (1, NULL, 3)", "NULL is not a member of an IN list"),
            ("big BETWEEN NULL AND 3", "NULL is not an end of BETWEEN"),
        ] {
            let e = try_refused(&format!("SELECT oid FROM fb WHERE {cmp}")).unwrap_err();
            assert!(e.why.contains(said) && e.why.contains("IS NULL or") && e.why.contains("IS NOT NULL") && !e.from_shape, "{cmp}: {e:?}");
        }
    }

    #[test]
    fn b5_a_number_is_a_sign_digits_and_a_point_with_digits() {
        let d65 = "1".repeat(65);
        accepted(&format!("SELECT id FROM orders WHERE qty < {d65}"));
        accepted(&format!("SELECT id FROM orders WHERE qty > -{}.{}", "9".repeat(35), "9".repeat(30)));
        accepted("SELECT id FROM orders WHERE qty = 10.0 OR qty = -0 OR qty = 20 OR qty=-5");
        refused(&format!("SELECT id FROM orders WHERE qty < 1{d65}"), "a number has 66 digits, and the read takes at most 65");
        refused(&format!("SELECT id FROM orders WHERE qty < {}.{}", "9".repeat(36), "9".repeat(30)), "66 digits, and the read takes at most 65");
        refused("SELECT id FROM orders WHERE qty < 1e3", "1e3 is a number with an exponent");
        refused("SELECT id FROM orders WHERE qty < 1E-3", "1E-3 is a number with an exponent");
        refused("SELECT id FROM orders WHERE qty < 1.5e+10", "1.5e+10 is a number with an exponent");
        refused("SELECT id FROM orders WHERE qty = +5", "written with a + before it");
        refused("SELECT id FROM orders WHERE qty = .5", ".5 starts with its point");
        refused("SELECT id FROM orders WHERE qty = 5.", "5. ends with its point");
        refused("SELECT id FROM orders WHERE qty = - 5", "a - stands apart from its digits");
        refused("SELECT id FROM orders WHERE qty = -", "no digits follow it");
        // Review R6b-17 and PD-6: each form refused with its own, true reason.
        for (text, says, never) in [
            ("SELECT id FROM orders WHERE 2fa = 1", "2fa starts with a digit and goes on with letters", "is not a number"),
            ("SELECT id FROM orders WHERE qty = 1abc", "1abc starts with a digit", "is not a number"),
            ("SELECT id FROM orders WHERE qty = 1--1", "the read takes no operators", "comment"),
            ("SELECT id FROM orders WHERE qty = 2-1", "the read takes no operators", "comment"),
            ("SELECT id FROM orders WHERE qty = --1", "the read takes no operators", "comment"),
            ("SELECT id FROM orders WHERE note = 'C:\\dir'", "backslash", "comment"),
        ] {
            let e = try_plan(text).unwrap_err();
            assert!(e.contains(says) && !e.contains(never), "{text}: {e}");
        }
        // PD-5: the refusal quotes the agent's own number.
        for n in ["18446744073709551616", "99999999999999999999999999", "1001"] {
            let e = try_plan(&format!("SELECT id FROM orders LIMIT {n}")).unwrap_err();
            assert_eq!(e, format!("LIMIT {n} is more than readMaxRows, 1000"));
        }
        refused("SELECT id FROM orders LIMIT 1.5", "LIMIT takes one whole number");
        refused("SELECT id FROM orders LIMIT -1", "LIMIT takes one whole number");
    }

    #[test]
    fn r4_8_a_refusal_shows_a_dot_in_quotes() {
        for text in ["SELECT app.orders.id.x FROM orders", "SELECT id FROM app.orders.u", "SELECT id FROM orders WHERE orders.id.b = 1", "SELECT id. FROM orders", "SELECT . FROM orders", "SELECT id FROM orders WHERE id = 1 ."] {
            let e = try_plan(text).unwrap_err();
            let bare = e.char_indices().any(|(i, c)| {
                c == '.' && (i == 0 || matches!(e.as_bytes()[i - 1], b' ' | b':' | b'(')) && (i + 1 == e.len() || matches!(e.as_bytes()[i + 1], b'.' | b',' | b' ' | b')'))
            });
            assert!(!bare, "{text}: a bare dot in: {e}");
        }
        refused("SELECT app.orders.id FROM orders", "at most one qualifier (table.column)");
    }

    #[test]
    fn r4_6_names_given_with_as_never_stand_for_their_items() {
        // An alias equal to its own column (in any case), or to no column, is taken.
        accepted("SELECT id AS id, qty AS QTY FROM orders WHERE qty = 1 ORDER BY id");
        accepted("SELECT status AS `STATUS`, COUNT(*) AS n FROM orders GROUP BY status ORDER BY status");
        accepted("SELECT status AS label, COUNT(*) AS n FROM orders GROUP BY status ORDER BY status");
        accepted("SELECT o.qty AS qty, c.name AS who FROM orders o JOIN customers c ON o.customer_id = c.id");
        accepted("SELECT MAX(qty) AS hi, status FROM orders GROUP BY status");
        // GROUP BY, ORDER BY, WHERE and ON name table columns only.
        for (text, clause) in [
            ("SELECT status AS label, COUNT(*) AS n FROM orders GROUP BY label", "GROUP BY names label"),
            ("SELECT id AS pk, qty FROM orders ORDER BY pk", "ORDER BY names pk"),
            ("SELECT qty AS x FROM orders WHERE x = 1", "WHERE names x"),
            ("SELECT o.id AS oid FROM orders o JOIN customers c ON c.id = oid", "ON names oid"),
            ("SELECT status AS x, COUNT(*) AS n FROM orders GROUP BY x ORDER BY x", "GROUP BY names x"),
            ("SELECT COUNT(*) AS n, status FROM orders GROUP BY status ORDER BY n", "ORDER BY names n"),
        ] {
            let e = try_refused(text).unwrap_err();
            assert!(e.why.contains(clause) && e.why.contains("which is a name given with AS and not a column of") && e.why.contains("name table columns only"), "{text}: {e:?}");
        }
        // PD-3: where the name is both, MySQL groups by the column and Chopmark by the item: refused.
        // (GROUP BY qty groups by the column qty, as in MySQL, so the item status is outside it.)
        refused("SELECT status AS qty, COUNT(*) AS n FROM orders GROUP BY qty", "status stands beside an aggregate but is not in GROUP BY");
        for text in [
            "SELECT status AS qty, COUNT(*) AS n FROM orders GROUP BY status",
            "SELECT qty AS total FROM orders",
            "SELECT qty AS TOTAL FROM orders",
            "SELECT COUNT(*) AS qty FROM orders",
            // C5: also when the column is in the other table, and when its own table has it too.
            "SELECT o.qty AS email FROM orders o JOIN customers c ON o.customer_id = c.id",
            "SELECT c.id AS id FROM orders o JOIN customers c ON o.customer_id = c.id",
            "SELECT COUNT(*) AS city FROM orders o JOIN customers c ON o.customer_id = c.id",
            "SELECT x.qty AS qty FROM orders x JOIN orders y ON x.id = y.id",
        ] {
            let e = try_refused(text).unwrap_err();
            assert!(e.why.contains("given with AS is also the name of the column") && e.from_shape, "{text}: {e:?}");
        }
    }

    #[test]
    fn b4_only_what_mysql_may_use_orders_or_keys() {
        accepted("SELECT id FROM ix ORDER BY w");
        accepted("SELECT id FROM ix ORDER BY id DESC");
        // An invisible index, a functional part and a prefix do not order.
        for column in ["v", "f", "p", "uq"] {
            refused(&format!("SELECT id FROM ix ORDER BY {column}"), "is not the start of one index");
        }
        // Parts stored in two directions do not give one order; parts stored the same way do, read
        // forward or backward (review R6b-9).
        accepted("SELECT id FROM ix ORDER BY x");
        refused("SELECT id FROM ix ORDER BY x, y", "is not the start of one index");
        accepted("SELECT id FROM ix ORDER BY y, x");
        accepted("SELECT id FROM ix ORDER BY y DESC, x DESC");
        // Nor do they key a JOIN.
        accepted("SELECT ix.id FROM ix JOIN fb ON ix.id = fb.big");
        for column in ["uq", "up", "f"] {
            let other = if column == "up" { "code" } else { "big" };
            let e = try_plan(&format!("SELECT ix.id FROM ix JOIN fb ON ix.{column} = fb.{other}")).unwrap_err();
            assert!(e.contains("neither") || e.contains("one type family"), "{column}: {e}");
        }
        refused("SELECT ix.id FROM ix JOIN fb ON ix.uq = fb.big", "neither ix.uq nor fb.big is alone a whole primary key or unique key that MySQL may use");
        let shape = table(vec![col("a", "varchar"), col("b", "int")], vec![Index { parts: vec![None], ..ix(false, true, &[]) }, ix(true, true, &["b"]), ix(false, false, &["a", "b"]), hidden_ix(true, &["a"])]);
        assert!(!shape.keyed("a"), "a unique prefix or expression, or an invisible index, keys no whole column");
        assert!(shape.keyed("b"));
        assert!(shape.prefix_of_index(&["a"]) && shape.prefix_of_index(&["a", "b"]) && !shape.prefix_of_index(&["b", "a"]) && !shape.prefix_of_index(&[]));
    }

    #[test]
    fn b4_c5_the_join_compares_two_columns_of_one_family() {
        for on in ["fa.id = fb.big", "fb.tiny = fa.id", "fa.f = fb.dbl", "fa.d = fb.d", "fa.code = fb.code_bin", "fa.de = fb.de", "fa.e = fb.e2", "fa.bin = fb.bin"] {
            accepted(&format!("SELECT fa.id, fb.oid FROM fa JOIN fb ON {on}"));
        }
        for on in ["fa.id = fb.de", "fa.d = fb.dtm", "fa.id = fb.dbl", "fa.f = fb.de", "fa.code = fb.code", "fa.id = fb.code", "fa.id = fb.d", "fa.e = fb.e", "fa.e = fb.code", "fa.id = fb.yr", "fa.id = fb.bt", "fa.ts = fb.dtm", "fa.bin = fb.code_bin"] {
            let e = try_refused(&format!("SELECT fa.id FROM fa JOIN fb ON {on}")).unwrap_err();
            assert!(e.why.contains("joins only two columns of one type family") && e.from_shape, "{on}: {e:?}");
        }
        // The refusal names both types, and the collations of texts.
        refused("SELECT fa.id FROM fa JOIN fb ON fa.code = fb.code", "ON compares fa.code (VARCHAR, collation utf8mb4_bin) with fb.code (VARCHAR, collation utf8mb4_0900_ai_ci)");
        refused("SELECT fa.id FROM fa JOIN fb ON fa.id = fb.de", "ON compares fa.id (INT) with fb.de (DECIMAL)");
    }

    #[test]
    fn b5_a_table_name_in_another_case_is_the_table_where_the_server_folds_names() {
        let s = shapes();
        let chosen: Vec<Chosen> = s.iter().map(|(n, sh)| Chosen { schema: "app", name: n, shape: Some(sh) }).collect();
        for text in ["SELECT id FROM CUSTOMERS WHERE id = 1", "SELECT x.id FROM APP.Customers AS x JOIN App.ORDERS AS y ON y.customer_id = x.id"] {
            let e = plan(text, &chosen, "app", 1000, false).unwrap_err();
            assert!(e.why.contains("is not one of the tables this installation reads") && !e.from_shape, "{e:?}");
            let sent = plan(text, &chosen, "app", 1000, true).unwrap().statement(1);
            // Chopmark writes the configuration's names.
            assert!(sent.contains("`app`.`customers` AS `t1`") && !sent.contains("CUSTOMERS") && !sent.contains("`APP`") && !sent.contains("`App`") && !sent.contains("ORDERS"), "{sent}");
        }
        // The table's own name in another case qualifies its columns.
        assert!(plan("SELECT Customers.ID FROM CUSTOMERS", &chosen, "app", 1000, true).is_ok());
        // Two configured tables that differ only by case: a third spelling is neither.
        let both = [Chosen { schema: "app", name: "t", shape: Some(&s[0].1) }, Chosen { schema: "app", name: "T", shape: Some(&s[0].1) }];
        assert!(plan("SELECT id FROM T", &both, "app", 10, true).is_ok());
        assert!(plan("SELECT id FROM t", &both, "APP", 10, true).is_err(), "the database name must fold to one table too");
    }

    #[test]
    fn r4_7_a_view_in_place_of_a_table_is_refused_and_refusals_say_what_they_rest_on() {
        let s = shapes();
        let view = Shape { base_table: false, ..s[0].1.clone() };
        let chosen = [Chosen { schema: "app", name: "customers", shape: Some(&view) }];
        for text in ["SELECT * FROM customers", "SELECT id FROM customers WHERE id = 7", "SELECT COUNT(*) AS n FROM customers"] {
            let e = plan(text, &chosen, "app", 10, false).unwrap_err();
            assert!(e.why.contains("app.customers is not a base table (it is a view") && e.from_shape, "{e:?}");
        }
        // What rests on the text alone, or on the configuration, is not said to be from a look.
        for text in ["SELECT id FROM", "SELECT id FROM nowhere", "SELECT id FROM customers LIMIT 99999", "SELECT id FROM customers WHERE ((((((((((((((((((((((((((((((((((id = 1))))))))))))))))))))))))))))))))))"] {
            assert!(!try_refused(text).unwrap_err().from_shape, "{text}");
        }
        for text in ["SELECT nope FROM customers", "SELECT MAX(body) FROM orders", "SELECT id FROM orders ORDER BY qty", "SELECT o.id FROM orders o JOIN customers c ON o.status = c.name"] {
            assert!(try_refused(text).unwrap_err().from_shape, "{text}");
        }
        // The tables a refusal is about.
        let all: Vec<Chosen> = s.iter().map(|(n, sh)| Chosen { schema: "app", name: n, shape: Some(sh) }).collect();
        assert_eq!(tables_named("SELECT nope FROM orders o JOIN customers c ON o.x = c.y", &all, "app", false), vec![("app".to_string(), "orders".to_string()), ("app".to_string(), "customers".to_string())]);
        assert_eq!(tables_named("SELECT nope FROM orders x JOIN orders y ON x.id = y.id", &all, "app", false).len(), 1);
        assert!(tables_named("SELECT (", &all, "app", false).is_empty());
    }

    const HEAD: &str = "SELECT id FROM orders WHERE ";

    #[test]
    fn r4_2_brackets_and_not_nest_at_most_32_deep() {
        let brackets = |n: usize| format!("{HEAD}{}qty = 1{}", "(".repeat(n), ")".repeat(n));
        let nots = |n: usize| format!("{HEAD}{}qty = 1", "NOT ".repeat(n));
        let mixed = |pairs: usize, extra: usize| format!("{HEAD}{}{}qty = 1{}", "(".repeat(extra), "(NOT ".repeat(pairs), ")".repeat(pairs + extra));
        accepted(&brackets(32));
        accepted(&nots(32));
        accepted(&mixed(16, 0));
        // Brackets side by side do not add up; the brackets of an IN list do not count.
        accepted(&format!("{HEAD}{} AND {}", vec!["(qty = 1)"; 25].join(" AND "), brackets(32).trim_start_matches(HEAD)));
        accepted(&format!("{HEAD}{}qty IN (1, 2){}", "(".repeat(32), ")".repeat(32)));
        for text in [brackets(33), nots(33), mixed(16, 1), format!("{HEAD}NOT {}", mixed(16, 0).trim_start_matches(HEAD)), format!("{HEAD}qty = 1 OR (qty = 2 AND {})", brackets(32).trim_start_matches(HEAD))] {
            let e = try_refused(&text).unwrap_err();
            assert_eq!(e.why, "the condition nests brackets and NOT more than 32 deep, and the read takes at most 32 levels");
            assert!(!e.from_shape);
        }
    }

    /// Ruling R4-2: for every token that can open a nesting, 4,000 characters of it, and every
    /// prefix whose length is a power of two, with and without the start of a read before it;
    /// nothing panics or overflows. Run on a thread with a quarter of a megabyte of stack, an
    /// eighth of what serve's workers have, so a parser that used stack in proportion to the
    /// text would abort the test.
    #[test]
    fn r4_2_no_text_makes_the_parser_panic_or_overflow() {
        let run = std::thread::Builder::new().stack_size(256 * 1024).spawn(|| {
            let tokens = [
                "(", "NOT ", "(NOT ", "NOT (", "((", "NOT NOT ", "qty = 1 AND (", "qty = 1 OR NOT (", "qty IN (", "qty IN (1, (", "COUNT(", "(SELECT ", "EXISTS (", "`", "'", "''", "-", "--", "- ", ".", ",", "*", ";", "1", "1.", "1e", "x.", "x AS ",
                "qty = ", "qty BETWEEN ", "IS NOT ", "AND ", "OR ", "JOIN orders ON ", "GROUP BY ", "ORDER BY ", "LIMIT ", ")", "\u{00A0}", "é", "𝒳",
            ];
            let heads = ["", HEAD, "SELECT ", "SELECT id FROM nowhere WHERE ", "SELECT id FROM orders o JOIN customers c ON "];
            let mut tried = 0usize;
            for token in tokens {
                for head in heads {
                    let room = MAX_TEXT - head.chars().count();
                    let whole: String = token.chars().cycle().take(room).collect();
                    let mut lengths: Vec<usize> = (0..12).map(|p| 1usize << p).filter(|n| *n < room).collect();
                    lengths.push(room);
                    for n in lengths {
                        let text = format!("{head}{}", whole.chars().take(n).collect::<String>());
                        assert!(text.chars().count() <= MAX_TEXT);
                        // Refused or (for a few short ones) accepted: never a panic.
                        let _ = try_refused(&text);
                        tried += 1;
                    }
                }
            }
            // The texts that aborted the build before (audit M6-50, PD-2).
            for text in [
                format!("{HEAD}{}qty = 1{}", "(".repeat(1250), ")".repeat(1250)),
                format!("{HEAD}{}qty = 1{}", "(".repeat(1950), ")".repeat(1950)),
                format!("{HEAD}{}", "(".repeat(MAX_TEXT - 1 - HEAD.len())),
                format!("{HEAD}{}qty = 1", "NOT ".repeat(990)),
                format!("{HEAD}{}", "(NOT ".repeat(790)),
                format!("SELECT k FROM nowhere WHERE {}", "(".repeat(1500)),
                format!("{HEAD}{}NOT {}qty = 1{}", "(".repeat(1300), "(".repeat(600), ")".repeat(1900)),
            ] {
                let e = try_refused(&text).unwrap_err();
                assert!(e.why.contains("more than 32 deep"), "{}: {e:?}", &text[..60]);
                tried += 1;
            }
            tried
        });
        let tried = run.expect("a thread").join().expect("no text may make the parser panic");
        assert!(tried > 2000, "{tried}");
    }
}
