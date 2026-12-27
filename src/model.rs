// The change record kept in the local data directory, its digest, and the
// status transitions (interface sections 4, 8 and 10).

use crate::canonical::digest_of;
use serde::de::{MapAccess, Visitor};
use serde::ser::SerializeMap;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::fmt;

/// A cell: the database's text for a value, or null. Nothing else, anywhere.
pub type Cell = Option<String>;

/// How every reason for something outside the scope of this release ends (design section 21).
pub const NOT_IN_THIS_RELEASE: &str = "not supported in this release";

/// The database a change was reviewed on, as init and the preview read it.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseIdentity {
    pub label: String,
    pub host: String,
    pub port: String,
    pub database: String,
    pub database_oid: String,
    pub system_identifier: Option<String>,
    pub server_version: String,
    /// The random id init stores in chopmark.installation (design section 15.1, finding 1).
    #[serde(default)]
    pub installation_id: Option<String>,
}

impl DatabaseIdentity {
    /// How this identity, from a configuration, differs from `now`, in the words of the engine's
    /// `difference` and for the terminal: each value as `term::value` shows it (ruling R6-17).
    pub fn shown_difference(&self, now: &DatabaseIdentity, difference: fn(&DatabaseIdentity, &DatabaseIdentity) -> Option<String>) -> Option<String> {
        let found = difference(self, now)?;
        let shown = |of: &DatabaseIdentity| {
            let value = |v: &String| crate::term::value(v);
            DatabaseIdentity {
                database: value(&of.database),
                database_oid: value(&of.database_oid),
                system_identifier: of.system_identifier.as_ref().map(value),
                installation_id: of.installation_id.as_ref().map(value),
                ..of.clone()
            }
        };
        // Two values that show alike are still two.
        Some(difference(&shown(self), &shown(now)).unwrap_or(found))
    }
}

/// The table's (or collection's) shape as the engine that previewed the change recorded it:
/// JSON the core never looks inside. Each engine reads its own (Postgres: `catalog::TableShape`).
/// Kept as the record's own bytes, so saving a record again never re-serialises it here.
#[derive(Clone, Debug)]
pub struct Shape(Box<serde_json::value::RawValue>);

impl Shape {
    /// The shape's JSON text.
    pub fn text(&self) -> &str {
        self.0.get()
    }

    /// A typed shape as a record holds it: pretty JSON, indented as a field of the record,
    /// so the record's file has exactly the bytes a typed field would give it.
    pub fn of<T: Serialize>(value: &T) -> Result<Shape, String> {
        let pretty = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
        serde_json::value::RawValue::from_string(pretty.replace('\n', "\n  ")).map(Shape).map_err(|e| e.to_string())
    }
}

impl Serialize for Shape {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.0.serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for Shape {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Box::<serde_json::value::RawValue>::deserialize(deserializer).map(Shape)
    }
}

/// A JSON object that keeps its keys in order (primary key order, for example).
#[derive(Clone, Debug, PartialEq, Default)]
pub struct OrderedMap<V>(pub Vec<(String, V)>);

impl<V> OrderedMap<V> {
    pub fn get(&self, key: &str) -> Option<&V> {
        self.0.iter().find(|(k, _)| k == key).map(|(_, v)| v)
    }

    pub fn contains_key(&self, key: &str) -> bool {
        self.0.iter().any(|(k, _)| k == key)
    }

    /// Each key's first value, by key: what `get` gives, made once for many lookups.
    pub fn first_by_name(&self) -> std::collections::HashMap<&str, &V> {
        let mut out = std::collections::HashMap::with_capacity(self.0.len());
        for (k, v) in &self.0 {
            out.entry(k.as_str()).or_insert(v);
        }
        out
    }

    pub fn keys(&self) -> impl Iterator<Item = &String> {
        self.0.iter().map(|(k, _)| k)
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl<V: Serialize> Serialize for OrderedMap<V> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(self.0.len()))?;
        for (k, v) in &self.0 {
            map.serialize_entry(k, v)?;
        }
        map.end()
    }
}

impl<'de, V: Deserialize<'de>> Deserialize<'de> for OrderedMap<V> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V2<V>(std::marker::PhantomData<V>);
        impl<'de, V: Deserialize<'de>> Visitor<'de> for V2<V> {
            type Value = OrderedMap<V>;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("an object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut access: A) -> Result<Self::Value, A::Error> {
                let mut out: Vec<(String, V)> = Vec::new();
                while let Some((k, v)) = access.next_entry::<String, V>()? {
                    // JSON.parse keeps the last of repeated keys; so does this.
                    if let Some(slot) = out.iter_mut().find(|(key, _)| *key == k) {
                        slot.1 = v;
                    } else {
                        out.push((k, v));
                    }
                }
                Ok(OrderedMap(out))
            }
        }
        deserializer.deserialize_map(V2(std::marker::PhantomData))
    }
}

pub type Key = OrderedMap<String>;

/// Keys in messages: a JSON array of the key texts in primary-key column order, like ["1"].
pub fn key_text(primary_key: &[String], key: &Key) -> String {
    let cells: Vec<serde_json::Value> =
        primary_key.iter().map(|c| key.get(c).map(|v| serde_json::Value::String(v.clone())).unwrap_or(serde_json::Value::Null)).collect();
    crate::canonical::canonical_json(&serde_json::Value::Array(cells))
}

/// What a change does to its rows (design section 23): one action per change.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    #[default]
    Update,
    Insert,
    Delete,
}

impl Action {
    pub const ALL: [Action; 3] = [Action::Update, Action::Insert, Action::Delete];

    pub fn as_str(self) -> &'static str {
        match self {
            Action::Update => "update",
            Action::Insert => "insert",
            Action::Delete => "delete",
        }
    }

    pub fn parse(text: &str) -> Option<Action> {
        Action::ALL.into_iter().find(|a| a.as_str() == text)
    }

    /// The SQL privilege the writer needs for it.
    pub fn privilege(self) -> &'static str {
        match self {
            Action::Update => "UPDATE",
            Action::Insert => "INSERT",
            Action::Delete => "DELETE",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Status {
    #[serde(rename = "pending")]
    Pending,
    #[serde(rename = "approved")]
    Approved,
    #[serde(rename = "applied")]
    Applied,
    #[serde(rename = "rejected")]
    Rejected,
    #[serde(rename = "stale")]
    Stale,
    #[serde(rename = "not applied")]
    NotApplied,
    #[serde(rename = "unknown")]
    Unknown,
}

impl Status {
    pub fn as_str(self) -> &'static str {
        match self {
            Status::Pending => "pending",
            Status::Approved => "approved",
            Status::Applied => "applied",
            Status::Rejected => "rejected",
            Status::Stale => "stale",
            Status::NotApplied => "not applied",
            Status::Unknown => "unknown",
        }
    }

    /// Decided: never changes again, and may be removed after the retention period.
    pub fn is_final(self) -> bool {
        matches!(self, Status::Applied | Status::Rejected | Status::Stale | Status::NotApplied)
    }
}

/// The only transitions there are (interface section 8). There is no "failed".
pub fn can_transition(from: Status, to: Status) -> bool {
    use Status::*;
    matches!(
        (from, to),
        (Pending, Approved)
            | (Pending, Rejected)
            | (Approved, Applied)
            | (Approved, Stale)
            | (Approved, NotApplied)
            | (Approved, Unknown)
            | (Unknown, Applied)
            | (Unknown, NotApplied)
    )
}

/// One operation as the agent asked (design section 23, D1): an update is "the row with
/// this primary key, set these cells to these texts" (`key` and `set`); an insert is "a
/// new row with these cells" (`insert`); a delete is "the row with this primary key"
/// (`delete`). An update record keeps exactly the form release 0.2 wrote.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Default)]
pub struct Operation {
    #[serde(default, skip_serializing_if = "OrderedMap::is_empty")]
    pub key: Key,
    #[serde(default, skip_serializing_if = "OrderedMap::is_empty")]
    pub set: OrderedMap<Cell>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub insert: Option<OrderedMap<Cell>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delete: Option<Key>,
}

impl Operation {
    pub fn update(key: Key, set: OrderedMap<Cell>) -> Operation {
        Operation { key, set, ..Operation::default() }
    }

    pub fn insert(cells: OrderedMap<Cell>) -> Operation {
        Operation { insert: Some(cells), ..Operation::default() }
    }

    pub fn delete(key: Key) -> Operation {
        Operation { delete: Some(key), ..Operation::default() }
    }

    pub fn action(&self) -> Action {
        if self.insert.is_some() {
            Action::Insert
        } else if self.delete.is_some() {
            Action::Delete
        } else {
            Action::Update
        }
    }

    /// The row an update or a delete names.
    pub fn target(&self) -> &Key {
        self.delete.as_ref().unwrap_or(&self.key)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CellKind {
    Asked,
    AskedDiffers,
    Database,
    Unchanged,
    /// A cell of a row an insert adds that the agent left to the database, with how the
    /// database filled it (design section 23, D8 and A9).
    Filled(&'static str),
    /// A cell of a row a delete removes.
    Deleted,
}

impl CellKind {
    pub fn as_str(self) -> &'static str {
        match self {
            CellKind::Asked => "asked",
            CellKind::AskedDiffers => "asked-differs",
            CellKind::Database | CellKind::Filled(_) => "database",
            CellKind::Unchanged => "unchanged",
            CellKind::Deleted => "deleted",
        }
    }

    pub fn note(self) -> &'static str {
        match self {
            CellKind::Asked => "stored as asked",
            CellKind::AskedDiffers => "asked, but the database stored a different text",
            CellKind::Database => "not asked: changed by the database",
            CellKind::Unchanged => "unchanged",
            CellKind::Deleted => "deleted with the row",
            CellKind::Filled("default") => "not asked: set by the database, from the column's default",
            CellKind::Filled("time") => "not asked: set by the database when the change was proposed (the time then); apply stores this same text",
            CellKind::Filled("uuid") => "not asked: set by the database when the change was proposed (a random uuid); apply stores this same text",
            CellKind::Filled("sequence") => "not asked: the next number of the column's own sequence, taken when the change was proposed; apply stores this same number",
            CellKind::Filled("generated") => "not asked: computed by the database (a generated column)",
            CellKind::Filled(_) => "not asked: the column has no default, so it is null",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RowImages {
    /// Primary key texts of the row before the change (for an insert, of the new row).
    pub key: Key,
    /// Primary key texts of the row after the change (for a delete, as before).
    pub after_key: Key,
    /// Cells asked for this row, as the agent sent them (none for a delete).
    pub asked: OrderedMap<Cell>,
    /// Every column's text before, in column order. Empty for an inserted row: there was
    /// no row, which is not the same as a row of nulls (design section 23, D3).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub before: Vec<Cell>,
    /// Every column's text after, as Postgres produced it in the preview, in column
    /// order. Empty for a deleted row.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub after: Vec<Cell>,
    /// For an inserted row, how the database filled each column the agent left out:
    /// "default", "time", "uuid", "sequence", "generated" or "null" (design section 23, D8).
    #[serde(default, skip_serializing_if = "OrderedMap::is_empty")]
    pub filled: OrderedMap<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct ChangeColumn {
    pub name: String,
    #[serde(rename = "type")]
    pub type_name: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct TableName {
    pub schema: String,
    pub name: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Authorisation {
    pub change_id: String,
    pub digest: String,
    pub database: String,
    pub approver: String,
    pub method: String,
    pub approved_at: String,
    pub note: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RowDigest {
    pub key: Key,
    pub digest: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Execution {
    pub outcome: String,
    pub transaction_id: String,
    pub transaction_time: String,
    /// SHA-256 over each row's cells as read back inside the transaction, in primary-key order.
    pub row_digests: Vec<RowDigest>,
    /// "commit reply", "recovery" or "marker from an earlier attempt".
    pub learned_from: String,
}

/// What an apply attempt saved just before sending COMMIT, so recovery can finish the receipt.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Attempt {
    /// The marker row this attempt wrote carries Chopmark's seal (Postgres, ruling P2-2):
    /// recovery judges the change by the rule the attempt was made under, not by the
    /// program's version. Written first, and only when true, so an attempt made without the
    /// seal keeps release 0.3.0's bytes. MySQL's marker rows are always sealed and it does
    /// not use this.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub marker_sealed: bool,
    pub started_at: String,
    pub transaction_id: Option<String>,
    pub transaction_time: Option<String>,
    pub read_back: Option<Vec<Vec<Cell>>>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Recovery {
    pub attempts: u64,
    pub last_attempt_at: String,
    pub last_result: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct HistoryEntry {
    pub at: String,
    pub status: Status,
    pub note: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    /// 1 for a record of rows (every engine of the rows family); 2 for a record of documents.
    pub format: u32,
    /// The engine the change was reviewed on. Absent for Postgres, so a Postgres record is
    /// byte for byte what release 0.3.0 writes, and its digest is unchanged (plan 3.1).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engine: Option<String>,
    pub id: String,
    /// "change" or "undo".
    pub kind: String,
    pub undo_of: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub database: DatabaseIdentity,
    pub table: TableName,
    pub reason: String,
    pub shape: Shape,
    pub columns: Vec<ChangeColumn>,
    pub primary_key: Vec<String>,
    /// What the change does (design section 23, D1). Absent from a record release 0.2
    /// wrote, which is an update; its digest was computed without it and is kept.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<Action>,
    /// For a delete, or an insert, that Chopmark could not undo by the rules it knows when the change is
    /// proposed, why (design section 23.15, R10). Shown before approval; not a refusal.
    #[serde(default, rename = "undoNote", skip_serializing_if = "Option::is_none")]
    pub undo_note: Option<String>,
    /// The same in one short sentence, for the review page (design section 23.16, S8).
    #[serde(rename = "undoSummary", default, skip_serializing_if = "Option::is_none")]
    pub undo_summary: Option<String>,
    /// For an insert that filled a date or time without a time zone from the clock: those
    /// columns, in UTC, and the time zone an ordinary session of the database starts with
    /// (design section 23.16, S7).
    #[serde(rename = "utcTimes", default, skip_serializing_if = "Option::is_none")]
    pub utc_times: Option<UtcTimes>,
    /// Written only by builds before release 0.1, which allowed automatic columns,
    /// acknowledged triggers and "accept unseen effects" (design section 21.2). This
    /// release never sets them and leaves them out of new records; it reads them only
    /// so that a change previewed under those rules is never applied (earlier_rules).
    #[serde(default, rename = "automaticColumns", skip_serializing_if = "Vec::is_empty")]
    pub earlier_automatic_columns: Vec<String>,
    #[serde(default, rename = "acknowledgedTriggers", skip_serializing_if = "Vec::is_empty")]
    pub earlier_acknowledged_triggers: Vec<String>,
    #[serde(default, rename = "acceptUnseenEffects", skip_serializing_if = "std::ops::Not::not")]
    pub earlier_accept_unseen_effects: bool,
    pub operations: Vec<Operation>,
    /// One entry per row, in primary-key order.
    pub rows: Vec<RowImages>,
    /// The documents of a format 2 record (the documents family). Absent from every rows
    /// record. The core never looks inside.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub documents: Option<serde_json::Value>,
    pub digest: String,
    pub status: Status,
    pub status_reason: Option<String>,
    pub history: Vec<HistoryEntry>,
    pub authorisation: Option<Authorisation>,
    pub attempt: Option<Attempt>,
    pub execution: Option<Execution>,
    /// Rows as read back inside the applying transaction, in primary-key order; used by undo.
    pub applied_rows: Option<Vec<Vec<Cell>>>,
    pub recovery: Option<Recovery>,
    /// Approved by a version that derives the database lock key with the
    /// configuration's secret (design section 17). Absent on a change an earlier
    /// version approved: recovery then takes the key that version took.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub keyed_lock: bool,
    /// The person's message to the agent when they rejected the change (design section
    /// 24): one line, at most 500 characters. Absent when there is none and in earlier
    /// records. Not covered by the digest: it is written after the review.
    #[serde(rename = "rejectMessage", default, skip_serializing_if = "Option::is_none")]
    pub reject_message: Option<String>,
    /// Written only by the build of design section 24.13 (M3): for a change that went stale
    /// because a row it compared had other values, the first such row. This build reads it
    /// and shows that one row, and never writes it: it writes `staleRows`. Not covered by
    /// the digest.
    #[serde(rename = "staleRow", default, skip_serializing_if = "Option::is_none")]
    pub stale_row: Option<StaleRow>,
    /// For a change that went stale because rows it compared had other values or were gone:
    /// those rows, within bounds (design section 24.15, M2). Absent when it went stale for
    /// another reason and in earlier records. Not covered by the digest: it is written after
    /// the review.
    #[serde(rename = "staleRows", default, skip_serializing_if = "Option::is_none")]
    pub stale_rows: Option<StaleRows>,
    /// When the person dismissed this change from the Inbox: a change that was not applied
    /// (design section 26.12). It stays in History. Absent in earlier records. Not covered by
    /// the digest: it is written after the decision, and only on the page.
    #[serde(rename = "dismissedAt", default, skip_serializing_if = "Option::is_none")]
    pub dismissed_at: Option<String>,
    /// About how many rows the table held when the change was proposed: Postgres's own
    /// estimate (`pg_class.reltuples`), read by the reader role after the preview (design
    /// section 26.12). Absent when it could not be read, when Postgres has none, and in
    /// earlier records. Not covered by the digest: it is not part of what is reviewed.
    #[serde(rename = "tableRowsEstimate", default, skip_serializing_if = "Option::is_none")]
    pub table_rows_estimate: Option<i64>,
    /// The name the agent's MCP client gave itself when it connected (design section 26.13).
    /// Text chosen by the agent: shown escaped, with tokens, cut to 40 characters, and never
    /// used for a decision. Absent when none was given and in earlier records. Not covered
    /// by the digest.
    #[serde(rename = "agentName", default, skip_serializing_if = "Option::is_none")]
    pub agent_name: Option<String>,
    /// What a person recorded when they closed a change Chopmark could not decide from the
    /// database (ruling R1 of the owner's decisions): "written", "not written", or closed without
    /// an outcome, and when. Chopmark's own status stays "unknown": this is the person's record
    /// beside it, never a verdict of Chopmark's. Absent on every other change and in earlier
    /// records. Not covered by the digest: it is written after the review.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub closed: Option<Closed>,
}

/// What a person recorded when they closed a change Chopmark could not decide (ruling R1).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Recorded {
    /// "It was written".
    #[serde(rename = "written")]
    Written,
    /// "It was not written".
    #[serde(rename = "not written")]
    NotWritten,
    /// "Dismiss": closed without an outcome.
    #[serde(rename = "dismissed")]
    Dismissed,
}

impl Recorded {
    /// The word the record keeps.
    pub fn as_str(self) -> &'static str {
        match self {
            Recorded::Written => "written",
            Recorded::NotWritten => "not written",
            Recorded::Dismissed => "dismissed",
        }
    }

    /// The word a page's address and form carry (`?decide=written`, `recorded=not-written`).
    pub fn form_word(self) -> &'static str {
        match self {
            Recorded::Written => "written",
            Recorded::NotWritten => "not-written",
            Recorded::Dismissed => "dismiss",
        }
    }

    pub fn from_form_word(word: &str) -> Option<Recorded> {
        [Recorded::Written, Recorded::NotWritten, Recorded::Dismissed].into_iter().find(|r| r.form_word() == word)
    }
}

/// A person's record of a change Chopmark could not decide (ruling R1): what they recorded, and
/// when (UTC, as every time in a record).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Closed {
    pub recorded: Recorded,
    pub at: String,
}

/// How many changed cells of each stale row the record keeps (design section 24.13, M3).
pub const STALE_CELLS: usize = 8;
/// How many rows of a stale change the record names (design section 24.15, M2).
pub const STALE_ROWS: usize = 20;

/// The rows apply found with other values than their before-images, or gone, from the rows
/// it read for that comparison (design section 24.15, M2): at most STALE_ROWS, in the
/// change's order, and how many more. Each cell's text when the change was proposed is the
/// row's before-image; only the text at approval is new.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StaleRows {
    pub rows: Vec<StaleEntry>,
    /// How many more of the change's rows had changed or were gone.
    #[serde(default)]
    pub more_rows: usize,
}

/// One row of `StaleRows`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StaleEntry {
    /// The row's place in `rows`.
    pub row: usize,
    /// No row had the reviewed key: it no longer exists, or its key changed.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub gone: bool,
    /// Its first STALE_CELLS changed cells, in column order; none for a row that is gone.
    #[serde(default)]
    pub cells: Vec<StaleCell>,
    /// How many more cells of the row had changed.
    #[serde(default)]
    pub more_cells: usize,
}

impl StaleRows {
    /// The facts of every reviewed row that differs from its before-image or is gone, as
    /// `current` holds them (the rows apply read, by `key_text` of their key). None when no
    /// row differs, or when a row's cells do not line up with the change's columns (the
    /// table's shape is then what changed).
    pub fn of(change: &Change, current: &std::collections::HashMap<String, Vec<Cell>>) -> Option<StaleRows> {
        let mut rows = Vec::new();
        let mut more_rows = 0;
        for (r, row) in change.rows.iter().enumerate() {
            let entry = match current.get(&key_text(&change.primary_key, &row.key)) {
                None => StaleEntry { row: r, gone: true, cells: Vec::new(), more_cells: 0 },
                Some(now) if *now == row.before => continue,
                Some(now) => {
                    if row.before.len() != change.columns.len() || now.len() != row.before.len() {
                        return None;
                    }
                    let changed: Vec<usize> = (0..now.len()).filter(|i| row.before[*i] != now[*i]).collect();
                    StaleEntry {
                        row: r,
                        gone: false,
                        cells: changed.iter().take(STALE_CELLS).map(|i| StaleCell::kept(*i, &now[*i])).collect(),
                        more_cells: changed.len().saturating_sub(STALE_CELLS),
                    }
                }
            };
            if rows.len() < STALE_ROWS {
                rows.push(entry);
            } else {
                more_rows += 1;
            }
        }
        (!rows.is_empty()).then_some(StaleRows { rows, more_rows })
    }

    /// The one row a record of the build before this one holds, in this form.
    pub fn from_earlier(earlier: &StaleRow) -> StaleRows {
        StaleRows {
            rows: vec![StaleEntry { row: earlier.row, gone: false, cells: earlier.cells.clone(), more_cells: earlier.more_cells }],
            more_rows: earlier.more_rows,
        }
    }
}

/// The first row apply found with other values than its before-image, as the build of
/// design section 24.13 (M3) recorded it. Read, never written (`StaleRows` replaces it).
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StaleRow {
    /// The row's place in `rows`.
    pub row: usize,
    /// Its first STALE_CELLS changed cells, in column order.
    pub cells: Vec<StaleCell>,
    /// How many more cells of the row had changed.
    #[serde(default)]
    pub more_cells: usize,
    /// How many more of the change's rows had changed or were gone.
    #[serde(default)]
    pub more_rows: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StaleCell {
    /// The column's place in `columns`.
    pub column: usize,
    /// The cell's text when the person approved. Longer than FOLD_AT characters with
    /// nothing in it drawn marked, only its first FOLD_AT (white space at the cut dropped).
    pub now: Cell,
    /// The whole text's length in characters, when `now` holds only its first part.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub now_chars: Option<usize>,
}

impl StaleCell {
    /// The cell as the record keeps it: whole, unless it is long and nothing in it is
    /// drawn marked (no token, no mixed word), so the cut can hide nothing flagged and the
    /// part kept is drawn as it would be in the whole text.
    pub fn kept(column: usize, now: &Cell) -> StaleCell {
        let cut = crate::page::FOLD_AT;
        match now {
            Some(t) if t.chars().count() > cut && !crate::page::anything_marked(t) => {
                let first: String = t.chars().take(cut).collect();
                StaleCell { column, now: Some(first.trim_end().to_string()), now_chars: Some(t.chars().count()) }
            }
            _ => StaleCell { column, now: now.clone(), now_chars: None },
        }
    }
}

impl Change {
    pub fn action(&self) -> Action {
        self.action.unwrap_or_default()
    }

    /// The engine the change was reviewed on: "postgresql" when the record names none.
    pub fn engine_id(&self) -> &str {
        self.engine.as_deref().unwrap_or(crate::engine::POSTGRESQL)
    }

    /// Whether the record no longer holds what it held when the change was made: its digest, computed
    /// again, is not the one it carries (ruling R6-DIGEST-1), or the rows it says were read back are
    /// not the ones the digest covers (ruling R7-UNDO-1). Asked whatever else the record holds: a mark
    /// of the earlier rules takes nothing from it (ruling R7-EARLIER-1), so a record from before release
    /// 0.1 that holds one is edited by this measure. Without one, such a record is held to its own
    /// digest, `digest_before_0_1`. The digest has no key: whoever changes a record can compute a new
    /// digest for it, and this does not see that (design section 35).
    pub fn edited(&self) -> bool {
        !(change_digest(self) == self.digest || (self.earlier_marks().is_none() && self.as_made_before_0_1())) || self.read_back_differs()
    }

    /// Whether people and the agent are told that the record was changed (ruling R8-MARK-1). Of a
    /// change that waits and holds a mark of the earlier rules, those are said instead: it is never
    /// applied for them. Of a decided change an edit is said whatever marks it holds, but for a record
    /// that is as a build before release 0.1 made it, by the digest such a build computed.
    pub fn called_changed(&self) -> bool {
        self.edited() && if self.status == Status::Pending { self.earlier_marks().is_none() } else { !self.as_made_before_0_1() }
    }

    /// Whether the record holds what it held when a build before release 0.1 made it. Its `format` is
    /// 1, as today's, so only the digest tells the two forms apart. A mark put into a later record does
    /// not make it one of these: its digest did not cover the marks.
    fn as_made_before_0_1(&self) -> bool {
        digest_before_0_1(self) == self.digest
    }

    /// The rows as the change left them, or for a delete the rows it took, from the images the digest
    /// covers: apply commits only when the rows it read back are these, byte for byte. An undo takes
    /// what it writes, and what it expects to find, from here alone (ruling R7-UNDO-1).
    pub fn written_rows(&self) -> impl Iterator<Item = &Vec<Cell>> {
        let delete = self.action() == Action::Delete;
        self.rows.iter().map(move |row| if delete { &row.before } else { &row.after })
    }

    /// The rows for `appliedRows` when the outcome was learned later, from an attempt that had read them
    /// back: the covered images, not what the attempt's record says now (ruling R7-UNDO-2). None when
    /// the attempt holds no rows.
    pub fn learned_rows(&self) -> Option<Vec<Vec<Cell>>> {
        self.attempt.as_ref().and_then(|a| a.read_back.as_ref())?;
        Some(self.written_rows().cloned().collect())
    }

    /// Whether `appliedRows` or `attempt.readBack`, which the digest does not cover, says that other
    /// values were written than `written_rows`. A list with another number of rows says nothing.
    fn read_back_differs(&self) -> bool {
        [self.applied_rows.as_ref(), self.attempt.as_ref().and_then(|a| a.read_back.as_ref())]
            .into_iter()
            .flatten()
            .any(|read| read.len() == self.rows.len() && !read.iter().eq(self.written_rows()))
    }

    /// What a build before release 0.1 recorded for this change that this release does
    /// not support (design section 21.2), as a sentence; None for any other change.
    pub fn earlier_rules(&self) -> Option<String> {
        self.earlier_marks().map(|held| {
            format!(
                "this change was previewed by an earlier version of Chopmark under rules that are {NOT_IN_THIS_RELEASE}: {held}. Chopmark never applies such a change; ask the agent to propose it again"
            )
        })
    }

    /// The marks of those rules that the record holds, in words.
    pub fn earlier_marks(&self) -> Option<String> {
        let mut held = Vec::new();
        if !self.earlier_acknowledged_triggers.is_empty() {
            held.push(format!("acknowledged triggers ({})", self.earlier_acknowledged_triggers.join(", ")));
        }
        if !self.earlier_automatic_columns.is_empty() {
            held.push(format!("automatic columns ({})", self.earlier_automatic_columns.join(", ")));
        }
        if self.earlier_accept_unseen_effects {
            held.push("accept unseen effects".to_string());
        }
        (!held.is_empty()).then(|| held.join("; "))
    }
}

/// The fields the change digest covers (interface section 10). Records made before
/// release 0.1 also covered automaticColumns, acknowledgedTriggers and
/// acceptUnseenEffects; their digests were computed then and are kept as they are.
/// `action` is covered from release 0.3 on; a record release 0.2 wrote has none, so its
/// digest is what it was (design section 23, D9). `engine` and `documents` the same way: a
/// Postgres record has neither, so its digest is what it was (plan 3.1).
const DIGESTED: [&str; 19] = [
    "format",
    "engine",
    "id",
    "kind",
    "undoOf",
    "createdAt",
    "database",
    "table",
    "reason",
    "shape",
    "columns",
    "primaryKey",
    "action",
    "undoNote",
    "undoSummary",
    "utcTimes",
    "operations",
    "rows",
    "documents",
];

/// Columns of a new row filled with the time in UTC, and the database's ordinary time zone.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct UtcTimes {
    pub columns: Vec<String>,
    /// The zone's name as Postgres gives it, and whether it is UTC all year.
    pub zone: String,
    #[serde(rename = "zoneIsUtc")]
    pub zone_is_utc: bool,
}

pub fn change_digest(change: &Change) -> String {
    digest_with(change, serde_json::Map::new())
}

/// The digest as a build before release 0.1 computed it: over the three fields of its rules as well,
/// which its records always held, also when they said nothing.
fn digest_before_0_1(change: &Change) -> String {
    let marks = serde_json::json!({
        "automaticColumns": change.earlier_automatic_columns,
        "acknowledgedTriggers": change.earlier_acknowledged_triggers,
        "acceptUnseenEffects": change.earlier_accept_unseen_effects,
    });
    let serde_json::Value::Object(marks) = marks else { unreachable!("an object") };
    digest_with(change, marks)
}

/// The digest of the fields of `DIGESTED` and of `content`.
fn digest_with(change: &Change, mut content: serde_json::Map<String, serde_json::Value>) -> String {
    let full = serde_json::to_value(change).expect("a change always serialises");
    if let serde_json::Value::Object(map) = full {
        for name in DIGESTED {
            if let Some(v) = map.get(name) {
                content.insert(name.to_string(), v.clone());
            }
        }
    }
    digest_of(&serde_json::Value::Object(content))
}

/// Hex SHA-256 of the canonical JSON of a row's cells, in column order.
pub fn row_digest(cells: &[Cell]) -> String {
    digest_of(&serde_json::to_value(cells).expect("cells always serialise"))
}

/// The digest of each row as read back, keyed by its key after the change (moved from apply.rs).
pub fn row_digests_of(change: &Change, read_back: Option<&Vec<Vec<Cell>>>) -> Vec<RowDigest> {
    let Some(read_back) = read_back else { return Vec::new() };
    change
        .rows
        .iter()
        .enumerate()
        .map(|(i, row)| RowDigest { key: row.after_key.clone(), digest: read_back.get(i).map(|r| row_digest(r)).unwrap_or_default() })
        .collect()
}

/// Classifies every cell of a row from its images.
pub fn classify_row(columns: &[ChangeColumn], row: &RowImages) -> Vec<CellKind> {
    if row.after.is_empty() {
        return columns.iter().map(|_| CellKind::Deleted).collect();
    }
    // The asked and filled cells by name, made once per row, each keeping the first entry of a
    // name as `OrderedMap::get` finds it: the work grows with the cells, not with columns times
    // cells (audit M7-54, ruling G2).
    let asked = row.asked.first_by_name();
    let filled = row.filled.first_by_name();
    columns
        .iter()
        .enumerate()
        .map(|(i, column)| {
            if row.before.is_empty() && !asked.contains_key(column.name.as_str()) {
                let how = match filled.get(column.name.as_str()).map(|v| v.as_str()) {
                    Some("default") => "default",
                    Some("time") => "time",
                    Some("uuid") => "uuid",
                    Some("sequence") => "sequence",
                    Some("generated") => "generated",
                    _ => "null",
                };
                return CellKind::Filled(how);
            }
            let before = row.before.get(i).cloned().flatten();
            let after = row.after.get(i).cloned().flatten();
            if let Some(asked) = asked.get(column.name.as_str()) {
                if **asked == after { CellKind::Asked } else { CellKind::AskedDiffers }
            } else if before == after {
                CellKind::Unchanged
            } else {
                CellKind::Database
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use Status::*;

    #[test]
    fn only_the_documented_transitions_exist() {
        let all = [Pending, Approved, Applied, Rejected, Stale, NotApplied, Unknown];
        let allowed: Vec<(Status, Status)> = all.iter().flat_map(|a| all.iter().map(move |b| (*a, *b))).filter(|(a, b)| can_transition(*a, *b)).collect();
        assert_eq!(
            allowed,
            vec![
                (Pending, Approved),
                (Pending, Rejected),
                (Approved, Applied),
                (Approved, Stale),
                (Approved, NotApplied),
                (Approved, Unknown),
                (Unknown, Applied),
                (Unknown, NotApplied)
            ]
        );
        for s in all {
            if s.is_final() {
                assert!(all.iter().all(|t| !can_transition(s, *t)), "{s:?} is final");
            }
        }
        assert_eq!(serde_json::to_string(&NotApplied).unwrap(), "\"not applied\"");
    }

    #[test]
    fn classifies_cells_by_their_texts() {
        let columns: Vec<ChangeColumn> =
            ["id", "flag", "code", "note", "updated_at", "version"].iter().map(|n| ChangeColumn { name: n.to_string(), type_name: "text".into() }).collect();
        let s = |v: &str| Some(v.to_string());
        let row = RowImages {
            key: OrderedMap(vec![("id".into(), "1".into())]),
            after_key: OrderedMap(vec![("id".into(), "1".into())]),
            asked: OrderedMap(vec![("flag".into(), s("true")), ("code".into(), s("ab   ")), ("note".into(), None)]),
            before: vec![s("1"), s("f"), s("zz   "), s("x"), s("2026"), s("1")],
            after: vec![s("1"), s("t"), s("ab   "), None, s("2027"), s("2")],
            filled: OrderedMap::default(),
        };
        let kinds = classify_row(&columns, &row);
        assert_eq!(kinds, vec![CellKind::Unchanged, CellKind::AskedDiffers, CellKind::Asked, CellKind::Asked, CellKind::Database, CellKind::Database]);
    }

    #[test]
    fn a_new_row_and_a_row_to_delete_are_classified_by_what_filled_them() {
        // Design section 23, D8 and A9.
        let columns: Vec<ChangeColumn> = ["id", "body", "made", "n"].iter().map(|n| ChangeColumn { name: n.to_string(), type_name: "text".into() }).collect();
        let s = |v: &str| Some(v.to_string());
        let inserted = RowImages {
            key: OrderedMap(vec![("id".into(), "7".into())]),
            after_key: OrderedMap(vec![("id".into(), "7".into())]),
            asked: OrderedMap(vec![("body".into(), s("hi")), ("n".into(), s("1.005"))]),
            before: vec![],
            after: vec![s("7"), s("hi"), s("2026-12-15 10:00:00+00"), s("1.01")],
            filled: OrderedMap(vec![("id".into(), "sequence".into()), ("made".into(), "time".into())]),
        };
        assert_eq!(classify_row(&columns, &inserted), vec![CellKind::Filled("sequence"), CellKind::Asked, CellKind::Filled("time"), CellKind::AskedDiffers]);
        assert!(CellKind::Filled("time").note().contains("set by the database when the change was proposed"));
        assert_eq!(CellKind::Filled("time").as_str(), "database");
        let deleted = RowImages { after: vec![], before: inserted.after.clone(), asked: OrderedMap::default(), filled: OrderedMap::default(), ..inserted.clone() };
        assert_eq!(classify_row(&columns, &deleted), vec![CellKind::Deleted; 4]);
        // Neither image is written when there is none; an update row is written as before.
        let text = serde_json::to_string(&inserted).unwrap();
        assert!(!text.contains("\"before\"") && text.contains("\"filled\""));
        let text = serde_json::to_string(&deleted).unwrap();
        assert!(!text.contains("\"after\"") && !text.contains("\"filled\""));
    }

    #[test]
    fn the_digest_covers_the_action_and_a_record_without_one_is_an_update() {
        // Design section 23, D1 and D9.
        let mut change = crate::store::tests::sample("00000000-0000-4000-8000-000000000031", Status::Pending, "2026-12-12T00:00:00.000Z");
        let without = change_digest(&change);
        assert_eq!(change.action(), Action::Update);
        change.action = Some(Action::Delete);
        assert_ne!(change_digest(&change), without);
        change.action = None;
        assert_eq!(change_digest(&change), without, "a record of release 0.2 keeps its digest");
        assert!(!serde_json::to_string(&change).unwrap().contains("\"action\""));
    }

    #[test]
    fn r8_a_record_made_before_release_0_1_is_told_from_one_that_was_given_its_marks() {
        // Ruling R8-MARK-1, on the fixture in the form such a build wrote. Its format is 1, as today's.
        let old: Change = serde_json::from_str(include_str!("../tests/fixtures/records/pre-0.1-update-pending.json")).unwrap();
        assert!(old.format == 1 && old.earlier_marks().is_some() && old.as_made_before_0_1());
        let decided = [Status::Applied, Status::Rejected, Status::Stale, Status::NotApplied, Status::Unknown];
        for status in decided {
            let mut change = old.clone();
            change.status = status;
            assert!(!change.called_changed(), "{status:?}: as it was made");
            // The rows an automatic column's write left were never the previewed ones.
            change.applied_rows = Some(change.rows.iter().map(|r| r.before.clone()).collect());
            assert!(!change.called_changed(), "{status:?}: other rows read back");
            change.reason = "another".into();
            assert!(change.called_changed(), "{status:?}: edited");
        }
        // While it waits, its rules are said, and an approval is refused as before.
        assert!(old.edited() && !old.called_changed());
        // One that says nothing of those rules is held to its own digest, and only to that.
        let mut plain = old.clone();
        plain.earlier_automatic_columns.clear();
        plain.digest = digest_before_0_1(&plain);
        assert!(plain.digest != change_digest(&plain) && !plain.edited() && !plain.called_changed());
        plain.reason = "another".into();
        assert!(plain.edited() && plain.called_changed());
        // A later record that was edited and given the mark is not one of these.
        for status in decided {
            let mut later: Change = serde_json::from_str(include_str!("../tests/fixtures/records/0.2.0-update-pending.json")).unwrap();
            later.status = status;
            later.earlier_automatic_columns = vec!["updated_at".into()];
            assert!(!later.called_changed(), "{status:?}: the mark alone");
            later.reason = "another".into();
            assert!(later.called_changed() && later.earlier_marks().is_some(), "{status:?}");
        }
    }

    #[test]
    fn a_new_record_holds_no_earlier_rules_and_an_earlier_one_is_named() {
        // Design section 21.2: new records leave the three fields out, and the digest no
        // longer covers them; an earlier record that holds them is never applied.
        let mut change = crate::store::tests::sample("00000000-0000-4000-8000-000000000021", Status::Pending, "2026-12-12T00:00:00.000Z");
        let text = serde_json::to_string(&change).unwrap();
        for field in ["automaticColumns", "acknowledgedTriggers", "acceptUnseenEffects"] {
            assert!(!text.contains(field), "{field} in {text}");
        }
        assert_eq!(change.earlier_rules(), None);
        let digest = change_digest(&change);
        let mut value: serde_json::Value = serde_json::from_str(&text).unwrap();
        value["acknowledgedTriggers"] = serde_json::json!(["touch"]);
        value["automaticColumns"] = serde_json::json!(["updated_at"]);
        value["acceptUnseenEffects"] = serde_json::json!(true);
        change = serde_json::from_value(value).unwrap();
        let said = change.earlier_rules().unwrap();
        assert!(said.contains("acknowledged triggers (touch); automatic columns (updated_at); accept unseen effects"), "{said}");
        assert!(said.contains("not supported in this release"), "{said}");
        // Saved again, the record keeps them, so the refusal survives a restart.
        let again: Change = serde_json::from_str(&serde_json::to_string(&change).unwrap()).unwrap();
        assert_eq!(again.earlier_rules(), Some(said));
        // An earlier record with empty fields holds nothing.
        let mut empty: serde_json::Value = serde_json::from_str(&text).unwrap();
        empty["acknowledgedTriggers"] = serde_json::json!([]);
        empty["automaticColumns"] = serde_json::json!([]);
        empty["acceptUnseenEffects"] = serde_json::json!(false);
        let empty: Change = serde_json::from_value(empty).unwrap();
        assert_eq!(empty.earlier_rules(), None);
        assert_eq!(change_digest(&empty), digest);
    }

    fn stale_sample() -> Change {
        let mut change = crate::store::tests::sample("00000000-0000-4000-8000-000000000051", Status::Approved, "2026-12-17T00:00:00.000Z");
        change.columns = ["id", "v", "w"].iter().map(|n| ChangeColumn { name: n.to_string(), type_name: "text".into() }).collect();
        change.primary_key = vec!["id".into()];
        let s = |v: &str| Some(v.to_string());
        let key: Key = OrderedMap(vec![("id".into(), "1".into())]);
        change.rows = vec![RowImages {
            key: key.clone(),
            after_key: key,
            asked: OrderedMap(vec![("v".into(), s("uno"))]),
            before: vec![s("1"), s("one"), None],
            after: vec![s("1"), s("uno"), None],
            filled: OrderedMap::default(),
        }];
        change.digest = change_digest(&change);
        change
    }

    /// The rows apply read, by `key_text` of their key, as `compare_before` holds them.
    fn read_as(change: &Change, rows: &[(usize, Vec<Cell>)]) -> std::collections::HashMap<String, Vec<Cell>> {
        rows.iter().map(|(r, cells)| (key_text(&change.primary_key, &change.rows[*r].key), cells.clone())).collect()
    }

    /// An update of `rows` rows over `columns` text columns, id first; every before-image "a".
    fn stale_wide(rows: usize, columns: usize) -> Change {
        let mut change = stale_sample();
        change.columns = (0..columns).map(|i| ChangeColumn { name: if i == 0 { "id".into() } else { format!("c{i}") }, type_name: "text".into() }).collect();
        change.rows = (0..rows)
            .map(|r| {
                let key: Key = OrderedMap(vec![("id".into(), r.to_string())]);
                RowImages {
                    key: key.clone(),
                    after_key: key,
                    asked: OrderedMap(vec![("c1".into(), Some("b".into()))]),
                    before: (0..columns).map(|i| Some(if i == 0 { r.to_string() } else { "a".to_string() })).collect(),
                    after: (0..columns).map(|i| Some(if i == 0 { r.to_string() } else if i == 1 { "b".to_string() } else { "a".to_string() })).collect(),
                    filled: OrderedMap::default(),
                }
            })
            .collect();
        change.digest = change_digest(&change);
        change
    }

    #[test]
    fn the_stale_rows_are_not_in_the_digest_and_records_with_one_row_or_none_load() {
        // Design section 24.15, M2: written when the change goes stale, after the review.
        let mut change = stale_wide(3, 3);
        let without = change_digest(&change);
        let text_without = serde_json::to_string(&change).unwrap();
        assert!(!text_without.contains("staleRow"), "an absent field is not written");
        // Row 0 as reviewed, row 1 changed in c1 and c2, row 2 gone.
        let s = |v: &str| Some(v.to_string());
        let current = read_as(&change, &[(0, change.rows[0].before.clone()), (1, vec![s("1"), s("changed behind back"), s("x")])]);
        change.stale_rows = StaleRows::of(&change, &current);
        assert_eq!(change_digest(&change), without, "the digest is the same with and without the field");
        let text = serde_json::to_string(&change).unwrap();
        assert!(
            text.contains("\"staleRows\":{\"rows\":[{\"row\":1,\"cells\":[{\"column\":1,\"now\":\"changed behind back\"},{\"column\":2,\"now\":\"x\"}],\"moreCells\":0},{\"row\":2,\"gone\":true,\"cells\":[],\"moreCells\":0}],\"moreRows\":0}"),
            "{text}"
        );
        assert!(!text.contains("\"staleRow\""), "the one-row field of the build before is never written");
        let again: Change = serde_json::from_str(&text).unwrap();
        assert_eq!(again.stale_rows, change.stale_rows);
        assert_eq!(change_digest(&again), without);
        // A record without either (from release 0.2.0, 0.3.0 or a build before them) loads
        // with none, and keeps its digest.
        let earlier: Change = serde_json::from_str(&text_without).unwrap();
        assert_eq!((earlier.stale_row.clone(), earlier.stale_rows.clone()), (None, None));
        assert_eq!(change_digest(&earlier), without);
        // A record the build before this one wrote, with its one row, loads with that row and
        // the same digest; read in this form, it is one row and a count of more.
        let mut one: serde_json::Value = serde_json::from_str(&text_without).unwrap();
        one["staleRow"] = serde_json::json!({"row": 1, "cells": [{"column": 1, "now": "changed behind back"}], "moreCells": 1, "moreRows": 1});
        let one: Change = serde_json::from_value(one).unwrap();
        let old = one.stale_row.clone().expect("the one-row field is read");
        assert_eq!((old.row, old.cells.len(), old.more_cells, old.more_rows), (1, 1, 1, 1));
        assert_eq!(one.stale_rows, None);
        assert_eq!(change_digest(&one), without);
        let read = StaleRows::from_earlier(&old);
        assert_eq!(read.rows, vec![StaleEntry { row: 1, gone: false, cells: old.cells.clone(), more_cells: 1 }]);
        assert_eq!(read.more_rows, 1);
        // Saved again, it keeps the field as it was.
        assert!(serde_json::to_string(&one).unwrap().contains("\"staleRow\":{\"row\":1,"));
        // The digest list names neither.
        assert!(!DIGESTED.contains(&"staleRow") && !DIGESTED.contains(&"staleRows"));
        for later in ["dismissedAt", "tableRowsEstimate", "agentName"] {
            assert!(!DIGESTED.contains(&later), "{later} is not reviewed, so not digested");
        }
    }

    #[test]
    fn the_stale_rows_keep_20_rows_of_8_cells_and_count_the_rest() {
        // Design section 24.15, M2: at most STALE_ROWS rows, STALE_CELLS cells a row, then counts.
        let n = STALE_CELLS + 3;
        let rows = STALE_ROWS + 5;
        let change = stale_wide(rows, n);
        // Every row: every cell but the key changed; row 3 and the last row gone.
        let current = read_as(
            &change,
            &(0..rows).filter(|r| *r != 3 && *r != rows - 1).map(|r| (r, (0..n).map(|i| Some(if i == 0 { r.to_string() } else { format!("b{i}") })).collect())).collect::<Vec<_>>(),
        );
        let facts = StaleRows::of(&change, &current).unwrap();
        assert_eq!(facts.rows.len(), STALE_ROWS);
        assert_eq!(facts.more_rows, rows - STALE_ROWS, "the rows past the first 20 are counted, a gone one included");
        assert_eq!(facts.rows.iter().map(|e| e.row).collect::<Vec<_>>(), (0..STALE_ROWS).collect::<Vec<_>>(), "in the change's order");
        for e in &facts.rows {
            if e.row == 3 {
                assert!(e.gone && e.cells.is_empty() && e.more_cells == 0, "{e:?}");
            } else {
                assert!(!e.gone);
                assert_eq!(e.cells.len(), STALE_CELLS);
                assert_eq!(e.cells[0].column, 1);
                assert_eq!(e.more_cells, n - 1 - STALE_CELLS);
            }
        }
        // Exactly 20 rows that differ: no count beyond.
        let current = read_as(&change, &(0..rows).map(|r| (r, if r < STALE_ROWS { vec![Some(r.to_string()); n] } else { change.rows[r].before.clone() })).collect::<Vec<_>>());
        let facts = StaleRows::of(&change, &current).unwrap();
        assert_eq!((facts.rows.len(), facts.more_rows), (STALE_ROWS, 0));
        // Every row as reviewed: no facts. Cells that do not line up with the columns: none.
        let same = read_as(&change, &(0..rows).map(|r| (r, change.rows[r].before.clone())).collect::<Vec<_>>());
        assert_eq!(StaleRows::of(&change, &same), None);
        let mut short = same.clone();
        short.insert(key_text(&change.primary_key, &change.rows[2].key), vec![Some("2".into())]);
        assert_eq!(StaleRows::of(&change, &short), None);
        // Every row gone: each named, with no cells.
        let gone = StaleRows::of(&change, &std::collections::HashMap::new()).unwrap();
        assert!(gone.rows.iter().all(|e| e.gone) && gone.more_rows == rows - STALE_ROWS);
    }

    #[test]
    fn a_stale_cell_keeps_its_text_whole_unless_it_is_long_and_unmarked() {
        // A long text with nothing marked keeps its first part and says its length.
        let long = format!("{} {}", "x".repeat(119), "y".repeat(2_000));
        let kept = StaleCell::kept(1, &Some(long.clone()));
        assert_eq!(kept.now, Some("x".repeat(119)), "the space at the cut is dropped");
        assert_eq!(kept.now_chars, Some(long.chars().count()));
        // Anything marked anywhere, a short text, null and empty text: kept whole.
        for whole in [format!("{}\u{200b}", "x".repeat(3_000)), format!("{}\u{200b}{}", "x".repeat(10), "y".repeat(3_000)), format!("{} ", "x".repeat(300)), format!("p\u{0430}ypal {}", "x".repeat(300)), "short".to_string(), String::new()] {
            let kept = StaleCell::kept(1, &Some(whole.clone()));
            assert_eq!((kept.now, kept.now_chars), (Some(whole), None));
        }
        assert_eq!(StaleCell::kept(1, &None), StaleCell { column: 1, now: None, now_chars: None });
    }

    #[test]
    fn ordered_maps_keep_their_order_and_the_last_repeated_key() {
        let m: OrderedMap<String> = serde_json::from_str(r#"{"b":"1","a":"2","b":"3"}"#).unwrap();
        assert_eq!(m.0, vec![("b".to_string(), "3".to_string()), ("a".to_string(), "2".to_string())]);
        assert_eq!(serde_json::to_string(&m).unwrap(), r#"{"b":"3","a":"2"}"#);
        assert_eq!(key_text(&["a".into(), "b".into()], &m), r#"["2","3"]"#);
    }

    #[test]
    fn row_digest_is_over_the_cells_in_column_order() {
        let cells = vec![Some("42".to_string()), Some("Grace".into()), Some("pro".into()), Some("2026-01-01 00:00:00+00".into())];
        assert_eq!(row_digest(&cells), "8a4e46503e6f3ac5ca3c6f64154942359689f041e5a433911952141289a485e0");
    }
}
