// What Chopmark reads of a MySQL table, and what it decides from it (plan 6.2, 6.3, 6.8).
//
// Everything is read from information_schema as the writer (plan 6.3, decision 2: only an
// account with TRIGGER on a table sees its triggers). Names are compared byte for byte, so
// no collation of the catalog (case-insensitive where lower_case_table_names is not 0) can
// match another table's name. What is read is the table's shape, kept in the change's
// record: a change is applied only to a table whose shape is still exactly the one reviewed.
//
// The rules of support are pure functions of the shape (`support`), so that init, serve
// start, describe, the preview and apply judge a table by the same words:
//   - only a base table stored by InnoDB (a rollback undoes nothing in another engine), not
//     partitioned, with a primary key, outside the system databases;
//   - every column of a type whose text form Chopmark has checked on MySQL (plan 6.8);
//   - no trigger whose definer is one of Chopmark's own accounts (ruling 9);
//   - no trigger on the event of the action (the only user code a MySQL write runs, row 8);
//   - deletes: none tonight, and no column that is part of any index changes (plan 6.1),
//     because MySQL hides from Chopmark's accounts the foreign keys that tables it was not
//     given declare (FACT-01), and only an indexed column can be the target of one;
//   - no update of a table where a column MySQL changes by itself (ON UPDATE
//     CURRENT_TIMESTAMP, or a generated column) is part of an index: every update could change
//     that indexed column, which such a hidden key would carry into a table the agent was not
//     given (audit M2-1); the preview and apply also refuse any update whose images differ in
//     an indexed column (`indexed_change`);
//   - no insert into a table whose primary key includes a generated column: Chopmark could
//     not tell which row the insert made (audit M2-5).

use super::conn::text_rows;
use super::sql::{self, send, table_label};
use super::wire::{Conn, WireError};
use crate::engine::TriggerReason;
use crate::model::{Action, NOT_IN_THIS_RELEASE};
use serde::{Deserialize, Serialize};

/// Why no delete is possible on MySQL tonight (plan 6.12, exactly).
pub const DELETES: &str = "Deletes are not possible on MySQL in this release: Chopmark cannot see which other tables refer to this one.";

/// Why a column in any index cannot change tonight (plan 6.12).
pub const INDEXED: &str = "part of an index";

/// The databases MySQL keeps for itself; no table of theirs can be given to Chopmark.
pub const SYSTEM_DATABASES: [&str; 4] = ["mysql", "sys", "performance_schema", "information_schema"];

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnShape {
    pub name: String,
    /// information_schema.COLUMNS.COLUMN_TYPE, as MySQL writes it: int, varchar(20), enum('a','b').
    #[serde(rename = "type")]
    pub column_type: String,
    pub data_type: String,
    pub nullable: bool,
    /// COLUMN_DEFAULT: a constant's text, an expression's text, or none.
    pub default: Option<String>,
    /// EXTRA: auto_increment, DEFAULT_GENERATED, on update CURRENT_TIMESTAMP, STORED
    /// GENERATED, VIRTUAL GENERATED, INVISIBLE.
    pub extra: String,
    /// GENERATION_EXPRESSION of a generated column.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub charset: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collation: Option<String>,
}

impl ColumnShape {
    fn extra_has(&self, word: &str) -> bool {
        self.extra.to_ascii_lowercase().contains(&word.to_ascii_lowercase())
    }

    /// A virtual generated column: MySQL computes it on every read (ruling G1).
    pub fn virtual_generated(&self) -> bool {
        self.extra_has("VIRTUAL GENERATED")
    }

    pub fn generated(&self) -> bool {
        self.extra_has("STORED GENERATED") || self.extra_has("VIRTUAL GENERATED")
    }

    pub fn auto_increment(&self) -> bool {
        self.extra_has("auto_increment")
    }

    /// MySQL sets this column itself whenever another column of the row changes (plan 6.2 row 16).
    pub fn auto_updated(&self) -> bool {
        self.extra_has("on update CURRENT_TIMESTAMP")
    }

    pub fn default_generated(&self) -> bool {
        self.extra_has("DEFAULT_GENERATED")
    }

    pub fn is_time(&self) -> bool {
        matches!(self.data_type.as_str(), "timestamp" | "datetime")
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexShape {
    pub name: String,
    pub unique: bool,
    /// Its columns in order; a functional part is its expression in brackets.
    pub parts: Vec<String>,
    /// The prefix length of each part, when only a prefix is indexed.
    #[serde(default)]
    pub prefixes: Vec<Option<String>>,
    /// What each part is, as the catalog gave it (ruling K3): a column (COLUMN_NAME), an
    /// expression (EXPRESSION), or neither. Never read back from the look of a part: a column may
    /// be named `(v)`. Empty in a record of an earlier build (`kind` then falls back).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub kinds: Vec<PartKind>,
}

/// What an index part is (ruling K3).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PartKind {
    Column,
    Expression,
    /// The catalog gave neither a column nor an expression.
    Unread,
}

/// Two shapes of one index are the same when their parts are; the kinds are compared only when
/// both sides have them, so a record of an earlier build, which has none, still matches the table
/// it was reviewed on.
impl PartialEq for IndexShape {
    fn eq(&self, other: &IndexShape) -> bool {
        self.name == other.name
            && self.unique == other.unique
            && self.parts == other.parts
            && self.prefixes == other.prefixes
            && (self.kinds.is_empty() || other.kinds.is_empty() || self.kinds == other.kinds)
    }
}

impl IndexShape {
    /// What part `k` is (ruling K3): as the catalog gave it; for a record of an earlier build, a
    /// part in brackets is an expression and "?" is unread unless a column of the table bears
    /// exactly that name.
    pub fn kind(&self, k: usize, columns: &[ColumnShape]) -> PartKind {
        if let Some(kind) = self.kinds.get(k) {
            return *kind;
        }
        let Some(part) = self.parts.get(k) else { return PartKind::Unread };
        if columns.iter().any(|c| c.name == *part) {
            PartKind::Column
        } else if part.starts_with('(') && part.ends_with(')') {
            PartKind::Expression
        } else if part == "?" {
            PartKind::Unread
        } else {
            PartKind::Column
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyShape {
    pub name: String,
    /// The table that declares the key (for a key that points here).
    pub schema: String,
    pub table: String,
    pub columns: Vec<String>,
    pub referenced_schema: String,
    pub referenced_table: String,
    pub referenced_columns: Vec<String>,
    pub on_update: String,
    pub on_delete: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriggerShape {
    pub name: String,
    /// INSERT, UPDATE or DELETE.
    pub event: String,
    /// BEFORE or AFTER.
    pub timing: String,
    /// user@host, as information_schema.TRIGGERS.DEFINER writes it.
    pub definer: String,
    /// SHA-256 of its body, so a trigger replaced under the same name is another shape.
    pub body: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckShape {
    pub name: String,
    pub clause: String,
    pub enforced: bool,
}

/// A table as Chopmark reads it, and as a change's record keeps it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableShape {
    pub schema: String,
    pub name: String,
    /// BASE TABLE, VIEW or SYSTEM VIEW.
    pub kind: String,
    /// The storage engine; none for a view.
    pub engine: Option<String>,
    pub create_options: String,
    pub columns: Vec<ColumnShape>,
    pub primary_key: Vec<String>,
    pub indexes: Vec<IndexShape>,
    /// Foreign keys this table declares.
    pub keys: Vec<KeyShape>,
    /// Foreign keys other tables declare to this one, as far as Chopmark's writer can see
    /// them (only those of tables it holds a privilege on: FACT-01).
    pub referenced_by: Vec<KeyShape>,
    pub triggers: Vec<TriggerShape>,
    pub checks: Vec<CheckShape>,
    /// The columns an indexed virtual generated column, or a functional index part, is computed
    /// from (ruling H1): writing one moves an index entry, so it counts as part of an index.
    /// Worked out from the shape (`with_index_sources`), never kept in a record.
    #[serde(skip)]
    pub index_sources: Vec<String>,
    /// Such an expression could not be read with certainty: every column counts as part of an
    /// index (ruling H1).
    #[serde(skip)]
    pub index_sources_unread: bool,
}

/// Why a column that is no index part counts as part of an index (ruling H1).
pub const INDEX_SOURCE: &str = "computed into an index (an indexed virtual generated column or an index expression is computed from it), so writing it moves an index entry";
/// Why every column counts so when an expression could not be read (ruling H1).
pub const INDEX_UNREAD: &str = "a column of a table whose index expression, or indexed virtual generated column, Chopmark could not parse with certainty, so every column of the table counts as part of an index";

/// An expression as information_schema gives it (GENERATION_EXPRESSION, a functional key part's
/// EXPRESSION), back in the form MySQL prints it: measured on 26.10, the catalog sends each quote
/// of the printed expression as \' (`_latin1\'a\'`), and a backslash as \\. None when a
/// backslash is followed by anything else: then the text is not of that form with certainty.
pub fn catalog_expression(raw: &str) -> Option<String> {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.next() {
                Some(e @ ('\\' | '\'')) => out.push(e),
                _ => return None,
            }
        } else {
            out.push(c);
        }
    }
    Some(out)
}

/// The column names an expression MySQL printed reads (ruling H1): MySQL writes every column name
/// in backticks (a backtick inside doubled) and every text as _charset'...' with backslash
/// escapes. None when the expression is not of that form with certainty: an unclosed name or
/// text, a double quote, an empty name. `raw`: as the catalog gives it (`catalog_expression`).
pub fn expression_names(raw: &str) -> Option<Vec<String>> {
    let expr = catalog_expression(raw)?;
    let chars: Vec<char> = expr.chars().collect();
    let mut names = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '`' => {
                let mut name = String::new();
                i += 1;
                loop {
                    match chars.get(i) {
                        None => return None,
                        Some('`') if chars.get(i + 1) == Some(&'`') => {
                            name.push('`');
                            i += 2;
                        }
                        Some('`') => {
                            i += 1;
                            break;
                        }
                        Some(c) => {
                            name.push(*c);
                            i += 1;
                        }
                    }
                }
                if name.is_empty() {
                    return None;
                }
                names.push(name);
            }
            '\'' => {
                i += 1;
                loop {
                    match chars.get(i) {
                        None => return None,
                        Some('\\') => i += 2,
                        Some('\'') if chars.get(i + 1) == Some(&'\'') => i += 2,
                        Some('\'') => {
                            i += 1;
                            break;
                        }
                        Some(_) => i += 1,
                    }
                }
            }
            '"' => return None,
            _ => i += 1,
        }
    }
    Some(names)
}

impl TableShape {
    /// Whether the table has expressions of its owner (ruling H4): a generated column, an index on
    /// an expression, an enforced CHECK constraint, or a default that is an expression other than
    /// the clock; from the catalog alone (`words::mysql_owner_expressions`, which the page and
    /// describe name them with).
    pub fn has_owner_expressions(&self) -> bool {
        serde_json::to_string(&serde_json::json!({ "table": self })).is_ok_and(|shape| !crate::engine::words::mysql_owner_expressions(&shape).is_empty())
    }

    /// The shape with `index_sources` worked out (ruling H1): the columns every indexed virtual
    /// generated column, and every functional index part, is computed from, following virtual
    /// columns computed from virtual columns to the end. A name that is no column of the table,
    /// or an expression that cannot be read with certainty, makes every column count.
    pub fn with_index_sources(mut self) -> TableShape {
        let mut sources: Vec<String> = Vec::new();
        let mut unread = false;
        let mut expressions: Vec<String> = Vec::new();
        for index in &self.indexes {
            for (k, part) in index.parts.iter().enumerate() {
                // Ruling K3: what the part is comes from the catalog, never from its brackets.
                match index.kind(k, &self.columns) {
                    PartKind::Expression => match part.strip_prefix('(').and_then(|p| p.strip_suffix(')')) {
                        Some(expr) => expressions.push(expr.to_string()),
                        None => unread = true,
                    },
                    PartKind::Unread => unread = true,
                    PartKind::Column => {
                        if let Some(c) = self.column(part)
                            && c.virtual_generated()
                        {
                            match &c.generation {
                                Some(g) => expressions.push(g.clone()),
                                None => unread = true,
                            }
                        }
                    }
                }
            }
        }
        let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
        while let Some(expr) = expressions.pop() {
            let Some(names) = expression_names(&expr) else {
                unread = true;
                break;
            };
            for name in names {
                let Some(c) = self.columns.iter().find(|c| c.name == name).or_else(|| self.columns.iter().find(|c| c.name.eq_ignore_ascii_case(&name))) else {
                    unread = true;
                    continue;
                };
                if !seen.insert(c.name.clone()) {
                    continue;
                }
                if c.virtual_generated() {
                    match &c.generation {
                        Some(g) => expressions.push(g.clone()),
                        None => unread = true,
                    }
                } else {
                    sources.push(c.name.clone());
                }
            }
        }
        self.index_sources = sources;
        self.index_sources_unread = unread;
        self
    }

    /// The table as Chopmark's statements and row images take it (ruling H1): every column but
    /// the virtual generated ones, which MySQL computes on every read.
    pub fn stored(&self) -> TableShape {
        let mut out = self.clone();
        out.columns.retain(|c| !c.virtual_generated());
        out
    }

    /// The virtual generated columns, which no statement of Chopmark's names (ruling H1).
    #[cfg(test)]
    pub fn virtual_columns(&self) -> Vec<&str> {
        self.columns.iter().filter(|c| c.virtual_generated()).map(|c| c.name.as_str()).collect()
    }

    /// Why the column counts as part of an index, or None (rulings M2-1, H1).
    pub fn index_reason(&self, name: &str) -> Option<&'static str> {
        if self.indexes.iter().any(|i| i.parts.iter().enumerate().any(|(k, p)| p == name && i.kind(k, &self.columns) == PartKind::Column)) {
            Some(INDEXED)
        } else if self.index_sources.iter().any(|c| c == name) {
            Some(INDEX_SOURCE)
        } else if self.index_sources_unread {
            Some(INDEX_UNREAD)
        } else {
            None
        }
    }

    pub fn column(&self, name: &str) -> Option<&ColumnShape> {
        self.columns.iter().find(|c| c.name == name)
    }

    pub fn is_primary_key(&self, name: &str) -> bool {
        self.primary_key.iter().any(|p| p == name)
    }

    /// Whether the column counts as part of an index (primary, unique or plain): a part of one,
    /// or a column an indexed expression is computed from (ruling H1; `index_reason`).
    pub fn indexed(&self, name: &str) -> bool {
        self.index_reason(name).is_some()
    }

    pub fn partitioned(&self) -> bool {
        self.create_options.to_ascii_lowercase().split_whitespace().any(|w| w == "partitioned")
    }

    /// The columns MySQL sets by itself on update.
    pub fn auto_updated(&self) -> Vec<&str> {
        self.columns.iter().filter(|c| c.auto_updated()).map(|c| c.name.as_str()).collect()
    }

    /// The chosen tables at the other end of its foreign keys, either way, other than itself.
    pub fn partners(&self, chosen: &[(String, String)]) -> Vec<(String, String)> {
        let mut out: Vec<(String, String)> = Vec::new();
        for k in &self.keys {
            out.push((k.referenced_schema.clone(), k.referenced_table.clone()));
        }
        for k in &self.referenced_by {
            out.push((k.schema.clone(), k.table.clone()));
        }
        out.retain(|p| p != &(self.schema.clone(), self.name.clone()) && chosen.contains(p));
        out.sort();
        out.dedup();
        out
    }
}

fn s(cell: &Option<String>) -> String {
    cell.clone().unwrap_or_default()
}

/// The rows of a catalog reply, each with exactly the `n` cells asked for: a reply with
/// another number of columns is refused (audit M2-14), never read as nulls.
fn exact(rows: Vec<Vec<Option<String>>>, n: usize) -> Result<Vec<Vec<Option<String>>>, WireError> {
    match rows.iter().find(|r| r.len() != n) {
        Some(r) => Err(WireError::Refused(format!("MySQL answered a catalog query with {} columns where Chopmark asked for {n}.", r.len()))),
        None => Ok(rows),
    }
}

/// The table's columns, in order, as information_schema gives them.
async fn read_columns(conn: &mut Conn, schema: &str, name: &str) -> Result<Vec<ColumnShape>, WireError> {
    Ok(exact(send::rows(conn, &sql::catalog::columns(schema, name)).await?, 9)?
        .into_iter()
        .map(|r| ColumnShape {
            name: s(&r[0]),
            column_type: s(&r[1]),
            data_type: s(&r[2]).to_ascii_lowercase(),
            nullable: r[3].as_deref() == Some("YES"),
            default: r[4].clone(),
            extra: s(&r[5]),
            generation: r[6].clone().filter(|g| !g.is_empty()),
            charset: r[7].clone(),
            collation: r[8].clone(),
        })
        .collect())
}

/// The table's indexes, each with its parts in order.
async fn read_indexes(conn: &mut Conn, schema: &str, name: &str) -> Result<Vec<IndexShape>, WireError> {
    let mut indexes: Vec<IndexShape> = Vec::new();
    for r in exact(send::rows(conn, &sql::catalog::indexes(schema, name)).await?, 5)? {
        // A column (a prefix of one still makes it a part of the index), or a functional
        // part's expression in brackets; the prefix length is kept beside it for the shape.
        let (part, kind) = match (&r[2], &r[3]) {
            (Some(c), _) => (c.clone(), PartKind::Column),
            (None, Some(e)) => (format!("({e})"), PartKind::Expression),
            (None, None) => ("?".into(), PartKind::Unread),
        };
        let index = s(&r[0]);
        let unique = r[1].as_deref() == Some("0");
        let prefix = r[4].clone();
        match indexes.iter_mut().find(|i| i.name == index) {
            Some(i) => {
                i.parts.push(part);
                i.prefixes.push(prefix);
                i.kinds.push(kind);
            }
            None => indexes.push(IndexShape { name: index, unique, parts: vec![part], prefixes: vec![prefix], kinds: vec![kind] }),
        }
    }
    Ok(indexes)
}

/// What the narrow read checks of a table (narrow.rs): its kind, its columns with their types
/// and collations, and its indexes with whether MySQL may use each and how each part is stored
/// (rulings R4-7, B4). None when the account sees no such table.
pub async fn read_for_read(conn: &mut Conn, schema: &str, name: &str) -> Result<Option<super::narrow::Shape>, WireError> {
    let t = exact(send::rows(conn, &sql::catalog::table(schema, name)).await?, 3)?;
    let Some(t) = t.into_iter().next() else { return Ok(None) };
    let columns = read_columns(conn, schema, name).await?;
    if columns.is_empty() {
        return Ok(None);
    }
    let mut indexes: Vec<(String, super::narrow::Index)> = Vec::new();
    for r in exact(send::rows(conn, &sql::catalog::indexes_for_read(schema, name)).await?, 7)? {
        // A whole column; a prefix of one or an expression is a part that orders and keys nothing.
        let part = match (&r[2], &r[4]) {
            (Some(column), None) => Some(super::narrow::Part { column: column.clone(), descending: r[5].as_deref().is_some_and(|c| c.eq_ignore_ascii_case("D")) }),
            _ => None,
        };
        let index = s(&r[0]);
        match indexes.iter_mut().find(|(n, _)| *n == index) {
            Some((_, i)) => i.parts.push(part),
            None => {
                let shape = super::narrow::Index { primary: index == "PRIMARY", unique: r[1].as_deref() == Some("0"), visible: r[6].as_deref().is_some_and(|v| v.eq_ignore_ascii_case("YES")), parts: vec![part] };
                indexes.push((index, shape));
            }
        }
    }
    Ok(Some(super::narrow::Shape {
        base_table: s(&t[0]).eq_ignore_ascii_case("BASE TABLE"),
        columns: columns
            .iter()
            .map(|c| super::narrow::Col {
                name: c.name.clone(),
                data_type: c.data_type.to_ascii_lowercase(),
                column_type: c.column_type.clone(),
                collation: c.collation.clone(),
                invisible: c.extra.to_ascii_uppercase().contains("INVISIBLE"),
                virtual_generated: c.extra.to_ascii_uppercase().contains("VIRTUAL GENERATED"),
            })
            .collect(),
        indexes: indexes.into_iter().map(|(_, i)| i).collect(),
    }))
}

/// What kind of object a chosen name is now, as information_schema.TABLES says (TABLE_TYPE: BASE
/// TABLE, VIEW, SYSTEM VIEW), read from the catalog alone: nothing opens the object (ruling R-7,
/// addendum A-R8-2). None when the account sees no object of that name.
pub async fn kind_of(conn: &mut Conn, schema: &str, name: &str) -> Result<Option<String>, WireError> {
    let t = exact(send::rows(conn, &sql::catalog::table(schema, name)).await?, 3)?;
    Ok(t.into_iter().next().map(|r| s(&r[0])))
}

/// Whether a kind `kind_of` read is a base table.
pub fn is_base_table(kind: &str) -> bool {
    kind.eq_ignore_ascii_case("BASE TABLE")
}

/// Why Chopmark does not take a chosen object that is not a base table (ruling R-7): what it is,
/// and why, in one sentence.
pub fn not_a_table(label: &str, kind: &str) -> String {
    let what = if kind.to_ascii_uppercase().contains("VIEW") { "a view".to_string() } else { format!("not a table (MySQL lists it as {})", crate::refusal::json_string(kind)) };
    format!("{label} is {what}, and Chopmark reads and writes only tables: it cannot bound what a view computes or which tables it shows")
}

/// Reads a table's shape; None when there is no such table (or the writer can see none).
pub async fn read_table(conn: &mut Conn, schema: &str, name: &str) -> Result<Option<TableShape>, WireError> {
    let t = exact(send::rows(conn, &sql::catalog::table(schema, name)).await?, 3)?;
    let Some(t) = t.into_iter().next() else { return Ok(None) };
    let columns = read_columns(conn, schema, name).await?;
    let indexes = read_indexes(conn, schema, name).await?;
    let primary_key = indexes.iter().find(|i| i.name == "PRIMARY").map(|i| i.parts.clone()).unwrap_or_default();
    let keys = read_keys(conn, &sql::catalog::keys_declared(schema, name)).await?;
    let referenced_by = read_keys(conn, &sql::catalog::keys_pointing(schema, name)).await?;
    let triggers = exact(send::rows(conn, &sql::catalog::triggers(schema, name)).await?, 5)?
    .into_iter()
    .map(|r| TriggerShape { name: s(&r[0]), event: s(&r[1]).to_ascii_uppercase(), timing: s(&r[2]).to_ascii_uppercase(), definer: s(&r[3]), body: s(&r[4]) })
    .collect();
    let checks = exact(send::rows(conn, &sql::catalog::checks(schema, name)).await?, 3)?
    .into_iter()
    .map(|r| CheckShape { name: s(&r[0]), clause: s(&r[1]), enforced: r[2].as_deref() == Some("YES") })
    .collect();
    Ok(Some(TableShape {
        schema: schema.to_string(),
        name: name.to_string(),
        kind: s(&t[0]),
        engine: t[1].clone(),
        create_options: s(&t[2]),
        columns,
        primary_key,
        indexes,
        keys,
        referenced_by,
        triggers,
        checks,
        index_sources: Vec::new(),
        index_sources_unread: false,
    }
    .with_index_sources()))
}

async fn read_keys(conn: &mut Conn, statement: &sql::Sql) -> Result<Vec<KeyShape>, WireError> {
    let found = send::select(conn, statement).await?;
    let mut out: Vec<KeyShape> = Vec::new();
    for r in exact(text_rows(&found)?, 9)? {
        let (name, schema, table) = (s(&r[0]), s(&r[1]), s(&r[2]));
        match out.iter_mut().find(|k| k.name == name && k.schema == schema && k.table == table) {
            Some(k) => {
                k.columns.push(s(&r[3]));
                k.referenced_columns.push(s(&r[6]));
            }
            None => out.push(KeyShape {
                name,
                schema,
                table,
                columns: vec![s(&r[3])],
                referenced_schema: s(&r[4]),
                referenced_table: s(&r[5]),
                referenced_columns: vec![s(&r[6])],
                on_update: s(&r[7]),
                on_delete: s(&r[8]),
            }),
        }
    }
    Ok(out)
}

// ---- support ----------------------------------------------------------------------------

/// What Chopmark can do with a table, per action, with every reason it cannot.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Support {
    /// Reasons that stop updates and inserts alike, in order.
    pub reasons: Vec<String>,
    pub update: Vec<String>,
    pub insert: Vec<String>,
    pub delete: Vec<String>,
    /// Columns an update may not change, with why ("part of an index").
    pub locked: Vec<(String, String)>,
    /// Columns that must be null in an inserted row, with why.
    pub null_columns: Vec<(String, String)>,
    /// Each trigger reason given, with its parts, for the Database page.
    pub triggers: Vec<(String, TriggerReason)>,
}

impl Support {
    /// Every reason the action is not possible; empty when it is.
    pub fn reasons_for(&self, action: Action) -> Vec<String> {
        match action {
            Action::Delete => self.delete.clone(),
            Action::Update => self.reasons.iter().chain(&self.update).cloned().collect(),
            Action::Insert => self.reasons.iter().chain(&self.insert).cloned().collect(),
        }
    }

    pub fn possible(&self, action: Action) -> bool {
        self.reasons_for(action).is_empty()
    }

    pub fn locked(&self, column: &str) -> Option<&str> {
        self.locked.iter().find(|(c, _)| c == column).map(|(_, w)| w.as_str())
    }

    pub fn must_be_null(&self, column: &str) -> Option<&str> {
        self.null_columns.iter().find(|(c, _)| c == column).map(|(_, w)| w.as_str())
    }
}

/// Why a column's type is not one Chopmark changes on MySQL (plan 6.8), or None.
pub fn type_refusal(c: &ColumnShape) -> Option<String> {
    let shown = super::sql::shown_name(&c.name);
    let checked = format!("is not one whose text form Chopmark has checked on MySQL; {NOT_IN_THIS_RELEASE}");
    let text_type = matches!(c.data_type.as_str(), "char" | "varchar" | "tinytext" | "text" | "mediumtext" | "longtext" | "enum");
    let ok = match c.data_type.as_str() {
        "tinyint" | "smallint" | "mediumint" | "int" | "bigint" => !c.column_type.to_ascii_lowercase().contains("zerofill"),
        "decimal" | "date" | "time" | "datetime" | "timestamp" | "json" => true,
        _ if text_type => true,
        _ => false,
    };
    if !ok {
        return Some(format!("column {shown}: type {} {checked}", c.column_type));
    }
    if text_type && c.charset.as_deref() != Some("utf8mb4") {
        return Some(format!(
            "column {shown}: type {} with the character set {} is not one whose text form Chopmark has checked on MySQL (only utf8mb4 is); {NOT_IN_THIS_RELEASE}",
            c.column_type,
            c.charset.as_deref().unwrap_or("none")
        ));
    }
    None
}

/// The reason a trigger stops an action, in the words the Postgres engine uses.
pub fn trigger_sentence(name: &str, event: &str) -> String {
    format!("trigger \"{name}\" runs on {event} (a row trigger); changing a table with a trigger that runs on {event} is {NOT_IN_THIS_RELEASE}")
}

/// Decides what Chopmark can do with the table (see the top of this file). `chosen`: the
/// tables given to Chopmark, as (database, name). `own`: Chopmark's accounts as a trigger's
/// DEFINER writes them (user@host).
pub fn support(info: Option<&TableShape>, chosen: &[(String, String)], own: &[String]) -> Support {
    let mut out = Support { delete: vec![DELETES.to_string()], ..Support::default() };
    let Some(info) = info else {
        out.reasons.push("the table was not found".into());
        out.delete = out.reasons.clone();
        return out;
    };
    if SYSTEM_DATABASES.contains(&info.schema.to_ascii_lowercase().as_str()) {
        out.reasons.push(format!("it is in the system database {}, which Chopmark never changes", info.schema));
    }
    if info.kind != "BASE TABLE" {
        out.reasons.push(if info.kind.to_ascii_uppercase().contains("VIEW") { "it is a view; Chopmark reads and changes only tables".into() } else { format!("it is a {}", info.kind.to_ascii_lowercase()) });
    } else {
        match info.engine.as_deref() {
            Some(e) if e.eq_ignore_ascii_case("InnoDB") => {}
            Some(e) => out.reasons.push(format!("it is stored by {e}, which does not roll back")),
            None => out.reasons.push("MySQL names no storage engine for it".into()),
        }
        if info.partitioned() {
            out.reasons.push(format!("it is partitioned; changing a partitioned table is {NOT_IN_THIS_RELEASE}"));
        }
        if info.primary_key.is_empty() {
            out.reasons.push("it has no primary key".into());
        }
    }
    for t in &info.triggers {
        if own.iter().any(|o| *o == t.definer) {
            out.reasons.push(format!(
                "trigger \"{}\" has as its definer {}, one of Chopmark's own accounts: such a trigger runs with the rights of the account that writes the changes, so Chopmark changes nothing in this table while it is there",
                t.name, t.definer
            ));
        }
    }
    for c in &info.columns {
        if let Some(why) = type_refusal(c) {
            out.reasons.push(why);
        }
    }
    let mut delete_triggers = Vec::new();
    for t in &info.triggers {
        if t.event == "DELETE" {
            let sentence = trigger_sentence(&t.name, "delete");
            delete_triggers.push(sentence.clone());
            out.triggers.push((sentence, TriggerReason { name: t.name.clone(), shown: super::sql::shown_name(&t.name), events: vec![Action::Delete], kind: "a row trigger" }));
        }
        for (action, event) in [(Action::Update, "UPDATE"), (Action::Insert, "INSERT")] {
            if t.event == event {
                let sentence = trigger_sentence(&t.name, action.as_str());
                let list = if action == Action::Update { &mut out.update } else { &mut out.insert };
                list.push(sentence.clone());
                out.triggers.push((sentence, TriggerReason { name: t.name.clone(), shown: super::sql::shown_name(&t.name), events: vec![action], kind: "a row trigger" }));
            }
        }
    }
    // Audit M2-1: a column MySQL changes by itself that is part of an index.
    for c in &info.columns {
        let Some(reason) = info.index_reason(&c.name) else { continue };
        let shown = super::sql::shown_name(&c.name);
        let how = if c.auto_updated() {
            "and MySQL changes it by itself whenever the row changes (ON UPDATE CURRENT_TIMESTAMP), so every update would change an indexed column"
        } else if c.extra_has("STORED GENERATED") {
            // Audit M4-13: only a STORED one; no foreign key can point at a VIRTUAL column.
            "and is generated by MySQL from other columns, so an update could change an indexed column"
        } else {
            continue;
        };
        if reason == INDEXED {
            out.update.push(format!(
                "column {shown} is part of an index, {how}, which a foreign key of a table Chopmark was not given could carry into that table unseen (MySQL does not show Chopmark such keys); updating this table is {NOT_IN_THIS_RELEASE}"
            ));
        } else {
            // Ruling H1: a column an index is computed from, or every column where an index
            // expression could not be read.
            out.update.push(format!("column {shown} is {reason}, {how}; updating this table is {NOT_IN_THIS_RELEASE}"));
        }
    }
    // Audit M2-5: a primary key MySQL generates.
    if let Some(c) = info.primary_key.iter().filter_map(|p| info.column(p)).find(|c| c.generated()) {
        out.insert.push(format!(
            "the primary key includes column {}, which MySQL generates, so Chopmark cannot tell which row an insert made; inserting into this table is {NOT_IN_THIS_RELEASE}",
            super::sql::shown_name(&c.name)
        ));
    }
    // A table no action is possible on gives its reasons for deletes too; any other gives
    // tonight's sentence, and a trigger that runs on delete besides.
    out.delete = if out.reasons.is_empty() { std::iter::once(DELETES.to_string()).chain(delete_triggers).collect() } else { out.reasons.clone() };
    for c in &info.columns {
        if let Some(why) = info.index_reason(&c.name) {
            out.locked.push((c.name.clone(), why.into()));
        }
    }
    for k in &info.keys {
        let target = (k.referenced_schema.clone(), k.referenced_table.clone());
        if chosen.contains(&target) {
            continue;
        }
        let why = format!(
            "part of the foreign key \"{}\", which points to {}, a table the agent was not given",
            k.name,
            table_label(&k.referenced_schema, &k.referenced_table)
        );
        for column in &k.columns {
            // Audit M4-14: a generated column can be neither given nor left null, so the
            // table takes no inserts; the reason is said here, for describe and propose alike.
            if info.column(column).is_some_and(|c| c.generated()) {
                let reason = format!(
                    "column {} is generated by MySQL and part of the foreign key \"{}\", which points to {}, a table the agent was not given: MySQL would check each new row's value against that table, which Chopmark cannot show",
                    super::sql::shown_name(column),
                    k.name,
                    table_label(&k.referenced_schema, &k.referenced_table)
                );
                if !out.insert.contains(&reason) {
                    out.insert.push(reason);
                }
                continue;
            }
            if !out.null_columns.iter().any(|(c, _)| c == column) {
                out.null_columns.push((column.clone(), why.clone()));
            }
        }
    }
    out
}

// ---- what an insert does with each column (plan 6.2 rows 14 and 15) --------------------

/// How the database fills a column left out of an insert, as the record names it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Filled {
    Null,
    Default,
    Time,
    Sequence,
    Generated,
}

impl Filled {
    pub fn as_str(self) -> &'static str {
        match self {
            Filled::Null => "null",
            Filled::Default => "default",
            Filled::Time => "time",
            Filled::Sequence => "sequence",
            Filled::Generated => "generated",
        }
    }
}

/// What an insert may do with one column.
#[derive(Clone, Debug, PartialEq)]
pub struct Judged {
    /// Whether the agent may give it a value; Err says why not.
    pub agent_may_give: Result<(), String>,
    /// What the database puts there when it is left out; Err says why it must be given.
    pub when_left_out: Result<Filled, String>,
}

/// Whether a COLUMN_DEFAULT is the clock: CURRENT_TIMESTAMP, with or without its precision.
fn clock_default(text: &str) -> bool {
    let t = text.trim();
    let t = t.strip_prefix("CURRENT_TIMESTAMP").or_else(|| t.strip_prefix("current_timestamp"));
    match t {
        Some("") => true,
        Some(rest) => rest.strip_prefix('(').and_then(|r| r.strip_suffix(')')).is_some_and(|d| d.chars().all(|c| c.is_ascii_digit())),
        None => false,
    }
}

/// Judges a column for an insert. A default that is an expression is never run in a
/// preview: only none (null), a constant, the clock, AUTO_INCREMENT and a generated column
/// are left to MySQL; the agent gives every other column (ruling 5: COLUMN_DEFAULT is read
/// together with EXTRA, since EXTRA says DEFAULT_GENERATED for the clock and for UUID() alike).
pub fn judge(c: &ColumnShape) -> Judged {
    if c.generated() {
        return Judged { agent_may_give: Err("it is generated by the database".into()), when_left_out: Ok(Filled::Generated) };
    }
    if c.auto_increment() {
        return Judged {
            agent_may_give: Err("it takes its number from the table's AUTO_INCREMENT counter".into()),
            when_left_out: Ok(Filled::Sequence),
        };
    }
    let when_left_out = match (&c.default, c.default_generated()) {
        (None, _) if c.nullable => Ok(Filled::Null),
        (None, _) => Err("it is NOT NULL and has no default".into()),
        (Some(d), true) if c.is_time() && clock_default(d) => Ok(Filled::Time),
        (Some(d), true) => Err(format!("its default is the expression {d}, which Chopmark does not run in a preview")),
        (Some(_), false) => Ok(Filled::Default),
    };
    Judged { agent_may_give: Ok(()), when_left_out }
}

/// What describe says an insert does with the column, or None for a plain column or a
/// constant default.
pub fn insert_note(c: &ColumnShape, support: &Support) -> Option<String> {
    let judged = judge(c);
    if let Some(why) = support.must_be_null(&c.name) {
        let left_null = judged.when_left_out == Ok(Filled::Null);
        return Some(if left_null {
            format!("must be null in an inserted row (leave it out, or give null): it is {why}")
        } else {
            format!("must be null in an inserted row, given as null: it is {why}")
        });
    }
    match (&judged.when_left_out, &judged.agent_may_give) {
        (Ok(Filled::Generated), _) => Some("computed by the database; cannot be given".into()),
        (Ok(Filled::Sequence), Err(_)) => Some("leave it out: the database takes the next number from the table's AUTO_INCREMENT counter; it cannot be given".into()),
        (Err(why), Ok(())) => Some(format!("must be given: {why}")),
        (Err(why), Err(no)) => Some(format!("rows cannot be inserted by the agent: {why}, and the column cannot be given ({no})")),
        (Ok(Filled::Time), _) => Some("left out, the database sets the time when the change is proposed, in UTC (Chopmark's session time zone)".into()),
        _ => None,
    }
}

// ---- the shape, compared ------------------------------------------------------------------

/// The first column that is part of an index and differs between a row's before and after
/// images, in the table's order, or None (audit M2-1: the preview and apply refuse such an
/// update, since a foreign key Chopmark cannot see may point at that index).
pub fn indexed_change<'a>(info: &'a TableShape, before: &[Option<String>], after: &[Option<String>]) -> Option<&'a str> {
    // Audit M4-13: a VIRTUAL generated column is not counted; no foreign key can point at one.
    // The cheap test first: only a column whose images differ is looked up among the indexes.
    // Images hold no virtual generated column (ruling H1): their cells are in that order.
    info.columns.iter().filter(|c| !c.virtual_generated()).enumerate().find(|(i, c)| before.get(*i) != after.get(*i) && info.indexed(&c.name)).map(|(_, c)| c.name.as_str())
}

/// The first difference between the reviewed shape and the shape now, as a phrase, or None.
pub fn shape_difference(reviewed: &TableShape, now: &TableShape) -> Option<String> {
    if reviewed.kind != now.kind || reviewed.engine != now.engine || reviewed.create_options != now.create_options {
        return Some(match (&reviewed.engine, &now.engine) {
            (a, b) if a != b => format!("it is now stored by {}, not {}", b.as_deref().unwrap_or("nothing"), a.as_deref().unwrap_or("nothing")),
            _ if reviewed.kind != now.kind => format!("it is now a {}, not a {}", now.kind.to_ascii_lowercase(), reviewed.kind.to_ascii_lowercase()),
            _ => format!("its options changed from \"{}\" to \"{}\"", reviewed.create_options, now.create_options),
        });
    }
    for c in &now.columns {
        match reviewed.column(&c.name) {
            None => return Some(format!("column \"{}\" was added", c.name)),
            Some(before) if before.column_type != c.column_type => return Some(format!("column \"{}\" changed type from {} to {}", c.name, before.column_type, c.column_type)),
            Some(before) if before.generated() != c.generated() || before.generation != c.generation => {
                return Some(format!("column \"{}\" changed whether it is generated, or how", c.name));
            }
            Some(before) if before != c => {
                let what = if before.nullable != c.nullable {
                    format!("it is now {}", if c.nullable { "nullable" } else { "NOT NULL" })
                } else if before.default != c.default {
                    "its default changed".into()
                } else if before.extra != c.extra {
                    format!("its attributes changed from \"{}\" to \"{}\"", before.extra, c.extra)
                } else {
                    "its character set or collation changed".into()
                };
                return Some(format!("column \"{}\": {what}", c.name));
            }
            Some(_) => {}
        }
    }
    if let Some(c) = reviewed.columns.iter().find(|c| now.column(&c.name).is_none()) {
        return Some(format!("column \"{}\" was removed", c.name));
    }
    if reviewed.columns.iter().map(|c| &c.name).ne(now.columns.iter().map(|c| &c.name)) {
        return Some("the column order changed".into());
    }
    if reviewed.primary_key != now.primary_key {
        return Some("the primary key changed".into());
    }
    if reviewed.triggers != now.triggers {
        let names = now.triggers.iter().map(|t| format!("\"{}\"", t.name)).collect::<Vec<_>>();
        return Some(if names.is_empty() { "the table triggers changed (it has none now)".into() } else { format!("the table triggers changed (now: {})", names.join(", ")) });
    }
    if reviewed.indexes != now.indexes {
        return Some("the table's indexes changed".into());
    }
    if reviewed.keys != now.keys {
        return Some("the table's foreign keys changed".into());
    }
    if reviewed.referenced_by != now.referenced_by {
        return Some("the foreign keys that point to the table changed".into());
    }
    if reviewed.checks != now.checks {
        return Some("the table's CHECK constraints changed".into());
    }
    None
}

// ---- the database's identity (plan 3.1) ------------------------------------------------------

/// The database this connection reaches, and the server's flags.
pub struct Identity {
    pub uuid: Option<String>,
    pub version: String,
    pub database: String,
    pub read_only: String,
    pub super_read_only: String,
    pub flush: String,
    /// @@global.log_bin and @@global.sync_binlog (audit M2-6).
    pub log_bin: String,
    pub sync_binlog: String,
}

impl Identity {
    /// Why this server judges no outcome: read only, or a durability setting that could lose a
    /// commit Chopmark called applied (conn.rs); None when it does.
    pub fn refusal(&self) -> Option<String> {
        super::conn::server_refusal(&self.read_only, &self.super_read_only, &self.flush).or_else(|| super::conn::binlog_refusal(&self.log_bin, &self.sync_binlog))
    }
}

pub async fn read_identity(conn: &mut Conn) -> Result<Identity, WireError> {
    let r = exact(send::rows(conn, &sql::identity()).await?, 8)?;
    let r = r.into_iter().next().unwrap_or_default();
    let get = |i: usize| r.get(i).cloned().flatten();
    Ok(Identity {
        uuid: get(0),
        version: get(1).unwrap_or_default(),
        database: get(2).unwrap_or_default(),
        read_only: get(3).unwrap_or_default(),
        super_read_only: get(4).unwrap_or_default(),
        flush: get(5).unwrap_or_default(),
        log_bin: get(6).unwrap_or_default(),
        sync_binlog: get(7).unwrap_or_default(),
    })
}

/// The installation id in chopmark.installation; read only after the marker tables passed their check.
pub async fn read_installation_id(conn: &mut Conn) -> Result<Option<String>, WireError> {
    Ok(exact(send::rows(conn, &sql::installation_id()).await?, 1)?.into_iter().next().and_then(|r| r.into_iter().next().flatten()))
}

/// The first difference between the database a change (or the configuration) names and
/// the one reached now, as a phrase; None when they are the same. A missing value on either
/// side is a difference, never a match.
pub fn identity_difference(stored: &crate::model::DatabaseIdentity, now: &crate::model::DatabaseIdentity) -> Option<String> {
    if stored.database != now.database {
        return Some(format!("database name is {}, expected {}", now.database, stored.database));
    }
    if stored.database_oid != now.database_oid {
        return Some(format!("database oid is {}, expected {}", now.database_oid, stored.database_oid));
    }
    match (&stored.system_identifier, &now.system_identifier) {
        (Some(a), Some(b)) if a != b => return Some(format!("server uuid is {b}, expected {a}")),
        (Some(_), Some(_)) => {}
        (Some(a), None) => return Some(format!("the server's uuid could not be read (expected {a})")),
        (None, _) => return Some("the record names no server uuid, so Chopmark cannot tell which server it was made on".into()),
    }
    match (&stored.installation_id, &now.installation_id) {
        (Some(a), Some(b)) if a != b => Some(format!("Chopmark installation id is {b}, expected {a}")),
        (Some(_), Some(_)) => None,
        (Some(_), None) => Some("the database holds no Chopmark installation id (chopmark.installation is missing or not readable)".into()),
        (None, _) => Some("the record names no Chopmark installation id".into()),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn column(name: &str, column_type: &str) -> ColumnShape {
        let data_type = column_type.split(['(', ' ']).next().unwrap_or("").to_string();
        let text = matches!(data_type.as_str(), "char" | "varchar" | "text" | "tinytext" | "mediumtext" | "longtext" | "enum" | "set");
        ColumnShape {
            name: name.into(),
            column_type: column_type.into(),
            data_type,
            nullable: true,
            default: None,
            extra: String::new(),
            generation: None,
            charset: text.then(|| "utf8mb4".into()),
            collation: text.then(|| "utf8mb4_0900_ai_ci".into()),
        }
    }

    fn virtual_column(name: &str, expr: &str) -> ColumnShape {
        let mut c = column(name, "varchar(64)");
        c.extra = "VIRTUAL GENERATED".into();
        c.generation = Some(expr.into());
        c
    }

    #[test]
    fn h1_the_names_an_expression_reads_are_read_with_certainty_or_not_at_all() {
        assert_eq!(expression_names("left(lower(`tx`),64)"), Some(vec!["tx".to_string()]));
        // As the catalog sends it on 26.10 (measured: each quote as \', a backslash as \\).
        assert_eq!(expression_names("left(replace(repeat(`v`,14000),_latin1\\'a\\',_latin1\\'x\\'),64)"), Some(vec!["v".to_string()]));
        // A text that holds a name, a quote and a backslash inside it.
        assert_eq!(expression_names("concat(`n`,_utf8mb4\\'`tx` tx \\\\\\' x\\'\\'y\\')"), Some(vec!["n".to_string()]));
        assert_eq!(expression_names("(`q``x` + `TX`)"), Some(vec!["q`x".to_string(), "TX".to_string()]));
        for unsure in ["concat(`n`,\\'open)", "\"tx\"", "``", "lower(`tx)", "a\\b", "x\\"] {
            assert_eq!(expression_names(unsure), None, "{unsure}");
        }
    }

    #[test]
    fn h1_columns_an_indexed_virtual_column_or_an_index_expression_is_computed_from_count_as_indexed() {
        let mut t = table(vec![column("id", "int"), column("a", "varchar(20)"), column("b", "varchar(20)"), column("c", "varchar(20)"), virtual_column("va", "lower(`A`)"), virtual_column("vb", "upper(`vc`)"), virtual_column("vc", "trim(`b`)")]);
        t.indexes.push(IndexShape { name: "k_va".into(), unique: false, parts: vec!["va".into()], prefixes: vec![None], kinds: vec![] });
        let t = t.with_index_sources();
        assert_eq!((t.index_reason("a"), t.index_reason("b"), t.index_reason("c")), (Some(INDEX_SOURCE), None, None));
        // A chain of virtual columns, followed to the end; a functional index part.
        let mut u = t.clone();
        u.indexes.push(IndexShape { name: "k_vb".into(), unique: false, parts: vec!["vb".into()], prefixes: vec![None], kinds: vec![] });
        u.indexes.push(IndexShape { name: "k_f".into(), unique: false, parts: vec!["(lower(`c`))".into()], prefixes: vec![None], kinds: vec![] });
        let u = u.with_index_sources();
        assert!(u.indexed("a") && u.indexed("b") && u.indexed("c") && u.indexed("id"));
        assert_eq!(u.index_reason("id"), Some(INDEXED));
        // An expression that cannot be read, or a name that is no column: every column counts.
        let mut w = t.clone();
        w.columns[4].generation = Some("lower(\"a\")".into());
        let w = w.with_index_sources();
        assert!(w.index_sources_unread && w.index_reason("c") == Some(INDEX_UNREAD));
        let mut x = t.clone();
        x.indexes.push(IndexShape { name: "k_g".into(), unique: false, parts: vec!["(lower(`gone`))".into()], prefixes: vec![None], kinds: vec![] });
        assert!(x.with_index_sources().index_sources_unread);
        // The locked columns say which reason is theirs.
        let s = support(Some(&u), &[], &own());
        assert_eq!(s.locked("id"), Some(INDEXED));
        assert_eq!(s.locked("a"), Some(INDEX_SOURCE));
    }

    #[test]
    fn k3_an_index_part_is_what_the_catalog_says_it_is_never_what_its_name_looks_like() {
        // Audit M8-3: a virtual column named `(v)`, indexed, computed from `a`.
        let mut t = table(vec![column("id", "int"), column("a", "int"), column("n", "int"), virtual_column("(v)", "(`a` * 2)")]);
        t.indexes.push(IndexShape { name: "k".into(), unique: false, parts: vec!["(v)".into()], prefixes: vec![None], kinds: vec![PartKind::Column] });
        let t = t.with_index_sources();
        assert_eq!((t.index_reason("a"), t.index_reason("n"), t.index_reason("(v)")), (Some(INDEX_SOURCE), None, Some(INDEXED)));
        assert!(!t.index_sources_unread);
        // A record of an earlier build has no kinds: a part that is a column's name is that column.
        let mut old = t.clone();
        old.indexes.last_mut().unwrap().kinds.clear();
        let old = old.with_index_sources();
        assert_eq!(old.index_reason("a"), Some(INDEX_SOURCE));
        // An expression part whose text names a column: the expression's columns count, and the
        // part is no column of its own.
        let mut f = table(vec![column("id", "int"), column("b", "varchar(20)"), column("(lower(`b`))", "int")]);
        f.indexes.push(IndexShape { name: "f".into(), unique: false, parts: vec!["(lower(`b`))".into()], prefixes: vec![None], kinds: vec![PartKind::Expression] });
        let f = f.with_index_sources();
        assert_eq!((f.index_reason("b"), f.index_reason("(lower(`b`))")), (Some(INDEX_SOURCE), None));
        // The kinds are kept in the record, and a record without them still matches the table.
        let json = serde_json::to_value(t.indexes.last().unwrap()).unwrap();
        assert_eq!(json["kinds"], serde_json::json!(["column"]));
        let mut bare = t.indexes.last().unwrap().clone();
        bare.kinds.clear();
        assert_eq!(&bare, t.indexes.last().unwrap());
        let mut other = t.indexes.last().unwrap().clone();
        other.kinds = vec![PartKind::Expression];
        assert_ne!(&other, t.indexes.last().unwrap());
        // The words name the same: the virtual column, and no index expression.
        let said = crate::engine::words::mysql_owner_expressions(&serde_json::json!({ "table": t }).to_string());
        assert_eq!(said, vec!["`(v)` (a virtual generated column)".to_string()]);
    }

    #[test]
    fn h1_statements_and_images_leave_virtual_columns_out() {
        let t = table(vec![column("id", "int"), virtual_column("v", "lower(`a`)"), column("a", "varchar(20)")]);
        assert_eq!(super::super::preview::column_names(&t), vec!["id", "a"]);
        assert_eq!(t.stored().columns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), vec!["id", "a"]);
        assert_eq!(t.virtual_columns(), vec!["v"]);
        // A key is read from the row's cells in that order, whichever shape is given.
        let row = vec![Some("7".to_string()), Some("x".to_string())];
        assert_eq!(crate::model::key_text(&t.primary_key, &super::super::preview::key_from_row(&t, &row)), crate::model::key_text(&t.primary_key, &super::super::preview::key_from_row(&t.stored(), &row)));
    }

    pub(crate) fn table(columns: Vec<ColumnShape>) -> TableShape {
        TableShape {
            schema: "app".into(),
            name: "t".into(),
            kind: "BASE TABLE".into(),
            engine: Some("InnoDB".into()),
            create_options: String::new(),
            primary_key: vec![columns[0].name.clone()],
            indexes: vec![IndexShape { name: "PRIMARY".into(), unique: true, parts: vec![columns[0].name.clone()], prefixes: vec![None], kinds: vec![] }],
            columns,
            keys: vec![],
            referenced_by: vec![],
            triggers: vec![],
            checks: vec![],
            index_sources: vec![],
            index_sources_unread: false,
        }
    }

    fn own() -> Vec<String> {
        vec!["chopmark_reader@localhost".into(), "chopmark_writer@localhost".into()]
    }

    #[test]
    fn a_plain_innodb_table_takes_updates_and_inserts_and_never_deletes() {
        let t = table(vec![column("id", "int"), column("v", "varchar(20)")]);
        let s = support(Some(&t), &[], &own());
        assert!(s.possible(Action::Update) && s.possible(Action::Insert));
        assert_eq!(s.reasons_for(Action::Delete), vec![DELETES.to_string()]);
        assert_eq!(s.locked("id"), Some(INDEXED));
        assert_eq!(s.locked("v"), None);
        assert_eq!(support(None, &[], &own()).reasons_for(Action::Update), vec!["the table was not found"]);
    }

    #[test]
    fn engines_partitions_views_keys_and_system_databases_make_a_table_read_only() {
        // MY-S-01 to MY-S-04, MY-S-13.
        let mut t = table(vec![column("id", "int")]);
        t.engine = Some("MyISAM".into());
        assert_eq!(support(Some(&t), &[], &own()).reasons, vec!["it is stored by MyISAM, which does not roll back"]);
        let mut p = table(vec![column("id", "int")]);
        p.create_options = "partitioned".into();
        assert!(support(Some(&p), &[], &own()).reasons[0].contains("partitioned"));
        let mut v = table(vec![column("id", "int")]);
        v.kind = "VIEW".into();
        v.engine = None;
        assert!(support(Some(&v), &[], &own()).reasons[0].contains("view"));
        let mut k = table(vec![column("code", "varchar(10)")]);
        k.primary_key.clear();
        k.indexes = vec![IndexShape { name: "code_u".into(), unique: true, parts: vec!["code".into()], prefixes: vec![None], kinds: vec![] }];
        assert_eq!(support(Some(&k), &[], &own()).reasons, vec!["it has no primary key"]);
        let mut m = table(vec![column("id", "int")]);
        m.schema = "mysql".into();
        assert!(support(Some(&m), &[], &own()).reasons[0].contains("system database mysql"));
    }

    #[test]
    fn only_the_validated_types_in_utf8mb4_are_supported() {
        // Plan 6.8; MY-V-11.
        for ok in ["tinyint", "tinyint(1)", "smallint unsigned", "mediumint", "int", "bigint unsigned", "decimal(65,30)", "char(5)", "varchar(20)", "tinytext", "text", "mediumtext", "longtext", "date", "time(6)", "datetime(6)", "timestamp(6)", "enum('a','b')", "json"] {
            assert_eq!(type_refusal(&column("c", ok)), None, "{ok}");
        }
        for no in ["float", "double", "bit(8)", "binary(4)", "varbinary(16)", "blob", "set('a','b')", "year", "point", "vector(3)", "int zerofill", "int(5) unsigned zerofill"] {
            let said = type_refusal(&column("c", no)).unwrap_or_else(|| panic!("{no}"));
            assert_eq!(said, format!("column c: type {no} is not one whose text form Chopmark has checked on MySQL; not supported in this release"));
        }
        let mut latin = column("c", "varchar(20)");
        latin.charset = Some("latin1".into());
        let said = type_refusal(&latin).unwrap();
        assert!(said.starts_with("column c: ") && said.contains("latin1") && said.ends_with("not supported in this release"), "{said}");
    }

    #[test]
    fn triggers_stop_their_event_and_a_chopmark_definer_stops_everything() {
        let mut t = table(vec![column("id", "int"), column("v", "varchar(5)")]);
        t.triggers = vec![TriggerShape { name: "audit".into(), event: "UPDATE".into(), timing: "BEFORE".into(), definer: "root@localhost".into(), body: String::new() }];
        let s = support(Some(&t), &[], &own());
        assert!(!s.possible(Action::Update) && s.possible(Action::Insert));
        assert_eq!(s.update, vec![trigger_sentence("audit", "update")]);
        assert_eq!(s.triggers.len(), 1);
        t.triggers[0].definer = "chopmark_writer@localhost".into();
        let s = support(Some(&t), &[], &own());
        assert!(!s.possible(Action::Insert));
        assert!(s.reasons[0].contains("definer chopmark_writer@localhost") || s.reasons[0].contains("chopmark_writer@localhost"));
        assert!(s.reasons[0].contains("definer"));
    }

    #[test]
    fn a_key_to_a_table_not_given_makes_its_columns_null_in_an_insert() {
        let mut t = table(vec![column("id", "int"), column("secret_code", "int")]);
        t.keys = vec![KeyShape {
            name: "orders_secret_fk".into(),
            schema: "app".into(),
            table: "t".into(),
            columns: vec!["secret_code".into()],
            referenced_schema: "app".into(),
            referenced_table: "secrets".into(),
            referenced_columns: vec!["code".into()],
            on_update: "RESTRICT".into(),
            on_delete: "RESTRICT".into(),
        }];
        let s = support(Some(&t), &[], &own());
        assert_eq!(s.must_be_null("secret_code"), Some("part of the foreign key \"orders_secret_fk\", which points to app.secrets, a table the agent was not given"));
        let s = support(Some(&t), &[("app".into(), "secrets".into())], &own());
        assert_eq!(s.must_be_null("secret_code"), None);
    }

    #[test]
    fn defaults_are_judged_from_column_default_and_extra_together() {
        // Ruling 5; MY-S-10.
        let mut c = column("t", "timestamp(3)");
        c.default = Some("CURRENT_TIMESTAMP(3)".into());
        c.extra = "DEFAULT_GENERATED".into();
        assert_eq!(judge(&c).when_left_out, Ok(Filled::Time));
        let mut u = column("u", "varchar(36)");
        u.default = Some("uuid()".into());
        u.extra = "DEFAULT_GENERATED".into();
        assert!(judge(&u).when_left_out.unwrap_err().contains("uuid()"));
        // A constant that reads like the clock, in a text column: a constant.
        let mut k = column("k", "varchar(20)");
        k.default = Some("CURRENT_TIMESTAMP".into());
        assert_eq!(judge(&k).when_left_out, Ok(Filled::Default));
        let mut n = column("n", "int");
        n.nullable = false;
        assert!(judge(&n).when_left_out.is_err());
        assert_eq!(judge(&column("m", "int")).when_left_out, Ok(Filled::Null));
        let mut a = column("id", "int");
        a.extra = "auto_increment".into();
        assert_eq!(judge(&a).when_left_out, Ok(Filled::Sequence));
        assert!(judge(&a).agent_may_give.unwrap_err().contains("AUTO_INCREMENT"));
        let mut g = column("g", "int");
        g.extra = "STORED GENERATED".into();
        assert_eq!(judge(&g).when_left_out, Ok(Filled::Generated));
        let mut up = column("updated_at", "timestamp(6)");
        up.extra = "DEFAULT_GENERATED on update CURRENT_TIMESTAMP(6)".into();
        assert!(up.auto_updated());
    }

    #[test]
    fn m2_1_a_self_updating_or_generated_column_in_an_index_stops_updates_and_says_why() {
        let mut auto = column("updated_at", "timestamp(6)");
        auto.extra = "DEFAULT_GENERATED on update CURRENT_TIMESTAMP(6)".into();
        let mut t = table(vec![column("id", "int"), column("v", "varchar(20)"), auto]);
        assert!(support(Some(&t), &[], &own()).possible(Action::Update), "in no index: updates go on");
        t.indexes.push(IndexShape { name: "version_key".into(), unique: true, parts: vec!["id".into(), "updated_at".into()], prefixes: vec![None, None], kinds: vec![] });
        let s = support(Some(&t), &[], &own());
        assert!(!s.possible(Action::Update) && s.possible(Action::Insert));
        assert_eq!(
            s.update,
            vec!["column updated_at is part of an index, and MySQL changes it by itself whenever the row changes (ON UPDATE CURRENT_TIMESTAMP), so every update would change an indexed column, which a foreign key of a table Chopmark was not given could carry into that table unseen (MySQL does not show Chopmark such keys); updating this table is not supported in this release"]
        );
        // A STORED generated column in an index stops updates. A VIRTUAL one does not (M4-13:
        // no foreign key can point at a virtual column; m4_13_* below covers it).
        for (kind, stops) in [("STORED GENERATED", true), ("VIRTUAL GENERATED", false)] {
            let mut g = column("g", "int");
            g.extra = kind.into();
            let mut t = table(vec![column("id", "int"), column("a", "int"), g]);
            t.indexes.push(IndexShape { name: "g_key".into(), unique: false, parts: vec!["g".into()], prefixes: vec![None], kinds: vec![] });
            let s = support(Some(&t), &[], &own());
            assert_eq!(!s.possible(Action::Update), stops, "{kind}: {:?}", s.update);
            if stops {
                assert!(s.update[0].starts_with("column g is part of an index, and is generated by MySQL from other columns"), "{kind}: {:?}", s.update);
            }
        }
    }

    #[test]
    fn m4_13_an_indexed_virtual_column_stops_no_update_and_is_never_counted_as_an_indexed_change() {
        let mut g = column("g", "int");
        g.extra = "VIRTUAL GENERATED".into();
        let mut t = table(vec![column("id", "int"), column("a", "int"), g]);
        t.indexes.push(IndexShape { name: "g_key".into(), unique: false, parts: vec!["g".into()], prefixes: vec![None], kinds: vec![] });
        let s = support(Some(&t), &[], &own());
        assert!(s.possible(Action::Update), "{:?}", s.update);
        let cells = |a: &[&str]| a.iter().map(|x| Some(x.to_string())).collect::<Vec<_>>();
        assert_eq!(indexed_change(&t, &cells(&["1", "1", "10"]), &cells(&["1", "2", "20"])), None);
        t.columns[2].extra = "STORED GENERATED".into();
        assert_eq!(indexed_change(&t, &cells(&["1", "1", "10"]), &cells(&["1", "2", "20"])), Some("g"));
    }

    #[test]
    fn m2_1_an_indexed_column_that_differs_between_the_images_is_named() {
        let mut t = table(vec![column("id", "int"), column("v", "varchar(20)"), column("w", "varchar(20)")]);
        t.indexes.push(IndexShape { name: "w_key".into(), unique: false, parts: vec!["w".into()], prefixes: vec![None], kinds: vec![] });
        let cells = |a: &[&str]| a.iter().map(|x| Some(x.to_string())).collect::<Vec<_>>();
        assert_eq!(indexed_change(&t, &cells(&["1", "a", "x"]), &cells(&["1", "b", "x"])), None);
        assert_eq!(indexed_change(&t, &cells(&["1", "a", "x"]), &cells(&["1", "a", "y"])), Some("w"));
        assert_eq!(indexed_change(&t, &cells(&["1", "a", "x"]), &cells(&["2", "a", "x"])), Some("id"));
        assert_eq!(indexed_change(&t, &cells(&["1", "a", "x"]), &[Some("1".into()), Some("a".into()), None]), Some("w"));
    }

    #[test]
    fn m2_5_a_generated_primary_key_stops_inserts_and_says_why() {
        let mut g = column("g", "int");
        g.extra = "STORED GENERATED".into();
        let mut t = table(vec![g, column("a", "int"), column("note", "varchar(20)")]);
        t.primary_key = vec!["g".into()];
        let s = support(Some(&t), &[], &own());
        assert!(!s.possible(Action::Insert));
        assert_eq!(
            s.insert,
            vec!["the primary key includes column g, which MySQL generates, so Chopmark cannot tell which row an insert made; inserting into this table is not supported in this release"]
        );
    }

    #[test]
    fn m2_14_a_catalog_reply_with_another_number_of_columns_is_refused() {
        let short = vec![vec![Some("TRIG".to_string()), Some(String::new())]];
        assert!(matches!(exact(short, 5), Err(WireError::Refused(s)) if s.contains("2 columns where Chopmark asked for 5")));
        let long = vec![vec![None, None, None, None]];
        assert!(exact(long, 3).is_err());
        assert_eq!(exact(vec![vec![None, None, None]], 3).unwrap().len(), 1);
        assert_eq!(exact(Vec::new(), 3).unwrap().len(), 0);
    }

    #[test]
    fn a_shape_difference_is_named_and_a_new_trigger_is_said() {
        let a = table(vec![column("id", "int"), column("v", "varchar(20)")]);
        let mut b = a.clone();
        assert_eq!(shape_difference(&a, &b), None);
        b.columns[1].column_type = "varchar(40)".into();
        assert_eq!(shape_difference(&a, &b).unwrap(), "column \"v\" changed type from varchar(20) to varchar(40)");
        let mut c = a.clone();
        c.triggers.push(TriggerShape { name: "t1".into(), event: "UPDATE".into(), timing: "BEFORE".into(), definer: "root@localhost".into(), body: "x".into() });
        assert!(shape_difference(&a, &c).unwrap().contains("trigger"));
        let mut d = a.clone();
        d.columns.push(column("w", "int"));
        assert_eq!(shape_difference(&a, &d).unwrap(), "column \"w\" was added");
        // The shape a record keeps reads back the same.
        let text = serde_json::to_string(&a).unwrap();
        assert_eq!(serde_json::from_str::<TableShape>(&text).unwrap(), a);
    }
}
