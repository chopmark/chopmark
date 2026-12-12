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

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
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

/// One operation as the agent asked: the row with this primary key, set these cells to these texts.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Operation {
    pub key: Key,
    pub set: OrderedMap<Cell>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CellKind {
    Asked,
    AskedDiffers,
    Database,
    Automatic,
    Unchanged,
}

impl CellKind {
    pub fn as_str(self) -> &'static str {
        match self {
            CellKind::Asked => "asked",
            CellKind::AskedDiffers => "asked-differs",
            CellKind::Database => "database",
            CellKind::Automatic => "automatic",
            CellKind::Unchanged => "unchanged",
        }
    }

    pub fn note(self) -> &'static str {
        match self {
            CellKind::Asked => "stored as asked",
            CellKind::AskedDiffers => "asked, but the database stored a different text",
            CellKind::Database => "not asked: changed by the database",
            CellKind::Automatic => "set by the database at write time",
            CellKind::Unchanged => "unchanged",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RowImages {
    /// Primary key texts of the row before the change.
    pub key: Key,
    /// Primary key texts of the row after the change.
    pub after_key: Key,
    /// Cells asked for this row, as the agent sent them.
    pub asked: OrderedMap<Cell>,
    /// Every column's text before, in column order.
    pub before: Vec<Cell>,
    /// Every column's text after, as Postgres produced it in the preview, in column order.
    pub after: Vec<Cell>,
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
    pub automatic_columns: Vec<String>,
    pub acknowledged_triggers: Vec<String>,
    pub accept_unseen_effects: bool,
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
}

/// The fields the change digest covers (interface section 10).
const DIGESTED: [&str; 16] = [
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
    "automaticColumns",
    "acknowledgedTriggers",
    "acceptUnseenEffects",
    "operations",
    "rows",
];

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

/// Classifies every cell of a row from its images. A declared automatic column
/// is classified first, before any comparison (design section 15.1, finding
/// 12): its text in the preview says nothing about what the database writes
/// later, so it is always shown as set at write time, even when the preview
/// left it as it was.
pub fn classify_row(columns: &[ChangeColumn], row: &RowImages, automatic_columns: &[String]) -> Vec<CellKind> {
    columns
        .iter()
        .enumerate()
        .map(|(i, column)| {
            let before = row.before.get(i).cloned().flatten();
            let after = row.after.get(i).cloned().flatten();
            if automatic_columns.contains(&column.name) {
                CellKind::Automatic
            } else if let Some(asked) = row.asked.get(&column.name) {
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
        };
        let kinds = classify_row(&columns, &row, &["updated_at".to_string()]);
        assert_eq!(kinds, vec![CellKind::Unchanged, CellKind::AskedDiffers, CellKind::Asked, CellKind::Asked, CellKind::Automatic, CellKind::Database]);
    }

    #[test]
    fn an_automatic_column_is_set_at_write_time_even_when_the_preview_left_it_alone() {
        // Finding 12: a coarse automatic value (a date) can equal its before text in the
        // preview and still change at apply, where it is not compared.
        let columns: Vec<ChangeColumn> = ["id", "v", "touched_on"].iter().map(|n| ChangeColumn { name: n.to_string(), type_name: "text".into() }).collect();
        let s = |v: &str| Some(v.to_string());
        let row = RowImages {
            key: OrderedMap(vec![("id".into(), "1".into())]),
            after_key: OrderedMap(vec![("id".into(), "1".into())]),
            asked: OrderedMap(vec![("v".into(), s("y"))]),
            before: vec![s("1"), s("x"), s("2026-12-12")],
            after: vec![s("1"), s("y"), s("2026-12-12")],
        };
        assert_eq!(classify_row(&columns, &row, &["touched_on".to_string()]), vec![CellKind::Unchanged, CellKind::Asked, CellKind::Automatic]);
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
