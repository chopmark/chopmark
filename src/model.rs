// The change record kept in the local data directory, its digest, and the
// status transitions (interface sections 4, 8 and 10).

use crate::canonical::digest_of;
use crate::catalog::{DatabaseIdentity, TableShape};
use crate::pg::Cell;
use serde::de::{MapAccess, Visitor};
use serde::ser::SerializeMap;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::fmt;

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
    pub format: u32,
    pub id: String,
    /// "change" or "undo".
    pub kind: String,
    pub undo_of: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub database: DatabaseIdentity,
    pub table: TableName,
    pub reason: String,
    pub shape: TableShape,
    pub columns: Vec<ChangeColumn>,
    pub primary_key: Vec<String>,
    /// What the change does (design section 23, D1). Absent from a record release 0.2
    /// wrote, which is an update; its digest was computed without it and is kept.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<Action>,
    /// For a delete that Chopmark could not undo by the rules it knows when the change is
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
    /// For a change that went stale because a row it compared had other values: that row
    /// and its changed cells (design section 24.13, M3). Absent when it went stale for
    /// another reason and in earlier records. Not covered by the digest: it is written
    /// after the review.
    #[serde(rename = "staleRow", default, skip_serializing_if = "Option::is_none")]
    pub stale_row: Option<StaleRow>,
}

/// How many changed cells of a stale row the record keeps (design section 24.13, M3).
pub const STALE_CELLS: usize = 8;

/// The first row apply found with other values than its before-image, as apply compared
/// it (design section 24.13, M3). Each cell's text when the change was proposed is the
/// row's before-image; only the text at approval is new.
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

impl StaleRow {
    /// The facts of row `row` of `change`, read as `now`: None when its cells do not line
    /// up with the change's columns (the table's shape is then what changed) or none differ.
    pub fn of(change: &Change, row: usize, now: &[Cell], more_rows: usize) -> Option<StaleRow> {
        let before = &change.rows.get(row)?.before;
        if before.len() != change.columns.len() || now.len() != before.len() {
            return None;
        }
        let changed: Vec<usize> = (0..before.len()).filter(|i| before[*i] != now[*i]).collect();
        if changed.is_empty() {
            return None;
        }
        Some(StaleRow {
            row,
            cells: changed.iter().take(STALE_CELLS).map(|i| StaleCell::kept(*i, &now[*i])).collect(),
            more_cells: changed.len().saturating_sub(STALE_CELLS),
            more_rows,
        })
    }
}

impl Change {
    pub fn action(&self) -> Action {
        self.action.unwrap_or_default()
    }

    /// What a build before release 0.1 recorded for this change that this release does
    /// not support (design section 21.2), as a sentence; None for any other change.
    pub fn earlier_rules(&self) -> Option<String> {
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
        (!held.is_empty()).then(|| {
            format!(
                "this change was previewed by an earlier version of Chopmark under rules that are {}: {}. Chopmark never applies such a change; ask the agent to propose it again",
                crate::catalog::NOT_IN_THIS_RELEASE,
                held.join("; ")
            )
        })
    }
}

/// The fields the change digest covers (interface section 10). Records made before
/// release 0.1 also covered automaticColumns, acknowledgedTriggers and
/// acceptUnseenEffects; their digests were computed then and are kept as they are.
/// `action` is covered from release 0.3 on; a record release 0.2 wrote has none, so its
/// digest is what it was (design section 23, D9).
const DIGESTED: [&str; 17] = [
    "format",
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
    let full = serde_json::to_value(change).expect("a change always serialises");
    let mut content = serde_json::Map::new();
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

/// Classifies every cell of a row from its images.
pub fn classify_row(columns: &[ChangeColumn], row: &RowImages) -> Vec<CellKind> {
    if row.after.is_empty() {
        return columns.iter().map(|_| CellKind::Deleted).collect();
    }
    columns
        .iter()
        .enumerate()
        .map(|(i, column)| {
            if row.before.is_empty() && !row.asked.contains_key(&column.name) {
                let how = match row.filled.get(&column.name).map(String::as_str) {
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
            if let Some(asked) = row.asked.get(&column.name) {
                if *asked == after { CellKind::Asked } else { CellKind::AskedDiffers }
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

    #[test]
    fn the_stale_row_is_not_in_the_digest_and_a_record_without_it_loads() {
        // Design section 24.13, M3: written when the change goes stale, after the review.
        let mut change = stale_sample();
        let without = change_digest(&change);
        let text_without = serde_json::to_string(&change).unwrap();
        assert!(!text_without.contains("staleRow"), "an absent field is not written");
        let now = vec![Some("1".to_string()), Some("changed behind back".into()), Some("x".into())];
        change.stale_row = StaleRow::of(&change, 0, &now, 2);
        assert_eq!(change_digest(&change), without, "the digest is the same with and without the field");
        let text = serde_json::to_string(&change).unwrap();
        assert!(text.contains("\"staleRow\":{\"row\":0,\"cells\":[{\"column\":1,\"now\":\"changed behind back\"},{\"column\":2,\"now\":\"x\"}],\"moreCells\":0,\"moreRows\":2}"), "{text}");
        let again: Change = serde_json::from_str(&text).unwrap();
        assert_eq!(again.stale_row, change.stale_row);
        assert_eq!(change_digest(&again), without);
        // A record without it (from release 0.2.0, 0.3.0 or a build before this field) loads
        // with none, and keeps its digest.
        let earlier: Change = serde_json::from_str(&text_without).unwrap();
        assert_eq!(earlier.stale_row, None);
        assert_eq!(change_digest(&earlier), without);
        // The digest list does not name it.
        assert!(!DIGESTED.contains(&"staleRow"));
    }

    #[test]
    fn the_stale_row_keeps_a_few_cells_and_cuts_only_a_long_unmarked_text() {
        let mut change = stale_sample();
        let n = STALE_CELLS + 3;
        change.columns = (0..n).map(|i| ChangeColumn { name: format!("c{i}"), type_name: "text".into() }).collect();
        change.rows[0].before = (0..n).map(|_| Some("a".to_string())).collect();
        // Every cell but the first changed.
        let now: Vec<Cell> = (0..n).map(|i| Some(if i == 0 { "a".to_string() } else { format!("b{i}") })).collect();
        let facts = StaleRow::of(&change, 0, &now, 0).unwrap();
        assert_eq!(facts.cells.len(), STALE_CELLS);
        assert_eq!(facts.cells[0].column, 1);
        assert_eq!(facts.more_cells, n - 1 - STALE_CELLS);
        // Cells that do not line up with the columns, or a row that did not change: no facts.
        assert_eq!(StaleRow::of(&change, 0, &now[..n - 1], 0), None);
        assert_eq!(StaleRow::of(&change, 0, &change.rows[0].before.clone(), 0), None);
        assert_eq!(StaleRow::of(&change, 5, &now, 0), None);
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
