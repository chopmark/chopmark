// Changes in the local data directory: one JSON file per change, written
// atomically and durably. A record is read from disk each time it is needed.
//
// An index of every record's status, times and size is built once, when the
// store opens, and kept up to date by every save (design section 15.1,
// finding 13): recovery, which runs every few seconds, and the index page read
// only the records they show, and the limits on pending changes are counted
// without reading any. Only one serve uses a data directory at a time (it
// holds a lock), so the index sees every change that is made.

use crate::config::{changes_dir, ensure_data_dir, write_atomic};
use crate::model::{Change, Status, TableName};
use crate::util::{is_change_id, ms_from_iso};
use serde::de::{Deserializer, IgnoredAny, SeqAccess, Visitor};
use serde::Deserialize;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// What the index keeps of a record.
#[derive(Clone, Debug)]
struct Entry {
    status: Status,
    created_at: String,
    updated_at: String,
    bytes: u64,
}

/// The fields of a record the index needs; the rest (row images) is skipped, not kept.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Summary {
    status: Status,
    created_at: String,
    updated_at: String,
}

/// What the index page shows of a change (design section 20, item 6): read from its
/// record without keeping the row images, which can be large.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeSummary {
    pub id: String,
    #[serde(default)]
    pub kind: String,
    pub table: TableName,
    pub reason: String,
    pub status: Status,
    pub created_at: String,
    /// Absent in a record release 0.2 wrote: an update.
    #[serde(default)]
    pub action: Option<crate::model::Action>,
    /// How many rows the change has; the rows themselves are skipped.
    #[serde(rename = "rows", deserialize_with = "count_items")]
    pub row_count: usize,
}

/// Counts the items of a JSON array without keeping them.
fn count_items<'de, D: Deserializer<'de>>(d: D) -> Result<usize, D::Error> {
    struct Counter;
    impl<'de> Visitor<'de> for Counter {
        type Value = usize;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("an array")
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<usize, A::Error> {
            let mut n = 0;
            while seq.next_element::<IgnoredAny>()?.is_some() {
                n += 1;
            }
            Ok(n)
        }
    }
    d.deserialize_seq(Counter)
}

pub struct ChangeStore {
    dir: PathBuf,
    index: Mutex<HashMap<String, Entry>>,
    /// How many records were read from disk, for tests.
    #[cfg(test)]
    reads: std::sync::atomic::AtomicUsize,
}

impl ChangeStore {
    pub fn new(dir: &Path) -> Result<ChangeStore, String> {
        ensure_data_dir(dir).map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
        let mut index = HashMap::new();
        let folder = changes_dir(dir);
        let entries = fs::read_dir(&folder).map_err(|e| format!("Could not read {}: {e}", folder.display()))?;
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(id) = name.strip_suffix(".json") else { continue };
            if !is_change_id(id) {
                continue;
            }
            let Ok(text) = fs::read_to_string(entry.path()) else { continue };
            if let Ok(summary) = serde_json::from_str::<Summary>(&text) {
                index.insert(
                    id.to_string(),
                    Entry { status: summary.status, created_at: summary.created_at, updated_at: summary.updated_at, bytes: text.len() as u64 },
                );
            }
        }
        Ok(ChangeStore {
            dir: dir.to_path_buf(),
            index: Mutex::new(index),
            #[cfg(test)]
            reads: std::sync::atomic::AtomicUsize::new(0),
        })
    }

    /// Ids from the index, newest first, that pass the filter.
    fn ids(&self, keep: impl Fn(&Entry) -> bool) -> Vec<String> {
        let index = self.index.lock().expect("index");
        let mut found: Vec<(&String, &Entry)> = index.iter().filter(|(_, e)| keep(e)).collect();
        found.sort_by(|a, b| b.1.created_at.cmp(&a.1.created_at).then_with(|| a.0.cmp(b.0)));
        found.into_iter().map(|(id, _)| id.clone()).collect()
    }

    fn load(&self, ids: Vec<String>) -> Result<Vec<Change>, String> {
        let mut out = Vec::new();
        for id in ids {
            if let Some(change) = self.get(&id)? {
                out.push(change);
            }
        }
        Ok(out)
    }

    fn path(&self, id: &str) -> Option<PathBuf> {
        is_change_id(id).then(|| changes_dir(&self.dir).join(format!("{id}.json")))
    }

    pub fn get(&self, id: &str) -> Result<Option<Change>, String> {
        let Some(path) = self.path(id) else { return Ok(None) };
        #[cfg(test)]
        self.reads.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let text = match fs::read_to_string(&path) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(format!("Could not read {}: {e}", path.display())),
        };
        serde_json::from_str(&text).map(Some).map_err(|e| format!("{} is not a Chopmark change record: {e}", path.display()))
    }

    pub fn save(&self, change: &Change) -> Result<(), String> {
        let path = self.path(&change.id).ok_or("Not a change id.")?;
        let text = record_text(change)?;
        write_atomic(&path, text.as_bytes()).map_err(|e| format!("Could not write {}: {e}", path.display()))?;
        self.index.lock().expect("index").insert(
            change.id.clone(),
            Entry { status: change.status, created_at: change.created_at.clone(), updated_at: change.updated_at.clone(), bytes: text.len() as u64 },
        );
        Ok(())
    }

    /// How many changes wait for review, and the bytes of their records, from the index.
    pub fn pending(&self) -> (usize, u64) {
        let index = self.index.lock().expect("index");
        let pending = index.values().filter(|e| e.status == Status::Pending);
        pending.fold((0, 0), |(n, bytes), e| (n + 1, bytes + e.bytes))
    }

    /// What the index page shows: every pending change, and up to 50 decided ones, newest first.
    /// Only their summaries are read: no record's row images are kept (design section 20, item 6).
    pub fn list_for_index(&self) -> Result<Vec<ChangeSummary>, String> {
        let mut ids = self.ids(|e| e.status == Status::Pending);
        ids.extend(self.ids(|e| e.status != Status::Pending).into_iter().take(50));
        let mut out = Vec::new();
        for id in ids {
            let Some(path) = self.path(&id) else { continue };
            let text = match fs::read_to_string(&path) {
                Ok(t) => t,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(format!("Could not read {}: {e}", path.display())),
            };
            out.push(serde_json::from_str(&text).map_err(|e| format!("{} is not a Chopmark change record: {e}", path.display()))?);
        }
        Ok(out)
    }

    /// The changes with this status, newest first; only their records are read.
    pub fn with_status(&self, status: Status) -> Result<Vec<Change>, String> {
        self.load(self.ids(|e| e.status == status))
    }

    /// Removes decided changes older than the retention period, and returns their ids.
    /// Pending, approved and unknown changes are kept.
    pub fn sweep(&self, retention_days: u64, now_ms: i64) -> Result<Vec<String>, String> {
        let limit = (retention_days as i64).saturating_mul(86_400_000);
        let old = self.ids(|e| e.status.is_final() && ms_from_iso(&e.updated_at).is_some_and(|updated| now_ms - updated > limit));
        let mut removed = Vec::new();
        for id in old {
            if let Some(path) = self.path(&id)
                && fs::remove_file(path).is_ok()
            {
                self.index.lock().expect("index").remove(&id);
                removed.push(id);
            }
        }
        Ok(removed)
    }
}

/// A change's record as it is written to disk.
fn record_text(change: &Change) -> Result<String, String> {
    let mut text = serde_json::to_string_pretty(change).map_err(|e| e.to_string())?;
    text.push('\n');
    Ok(text)
}

/// The bytes a change's record takes on disk.
pub fn record_bytes(change: &Change) -> Result<u64, String> {
    Ok(record_text(change)?.len() as u64)
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::catalog::{DatabaseIdentity, TableShape};
    use crate::model::{OrderedMap, RowImages};

    pub fn sample(id: &str, status: Status, created_at: &str) -> Change {
        Change {
            format: 1,
            id: id.into(),
            kind: "change".into(),
            undo_of: None,
            created_at: created_at.into(),
            updated_at: created_at.into(),
            database: DatabaseIdentity {
                label: "app on h:1".into(),
                host: "h".into(),
                port: "1".into(),
                database: "app".into(),
                database_oid: "1".into(),
                system_identifier: None,
                server_version: "16".into(),
                installation_id: None,
            },
            table: TableName { schema: "public".into(), name: "t".into() },
            reason: "r".into(),
            shape: TableShape {
                table_oid: "1".into(),
                columns: vec![],
                primary_key: vec![],
                triggers: vec![],
                row_security: false,
                rules: vec![],
                foreign_keys: vec![],
                code: vec![],
                inheritance: vec![],
                extension_code: vec![],
                unlogged: false,
                code_search_stopped: vec![],
                statistics: None,
            },
            columns: vec![],
            primary_key: vec![],
            action: None,
            undo_note: None,
            undo_summary: None,
            utc_times: None,
            earlier_automatic_columns: vec![],
            earlier_acknowledged_triggers: vec![],
            earlier_accept_unseen_effects: false,
            operations: vec![],
            rows: vec![],
            digest: String::new(),
            status,
            status_reason: None,
            history: vec![],
            authorisation: None,
            attempt: None,
            execution: None,
            applied_rows: None,
            recovery: None,
            keyed_lock: false,
        }
    }

    fn temp_dir() -> PathBuf {
        std::env::temp_dir().join(format!("chopmark-unit-{}", crate::util::hex(&crate::util::random_bytes::<6>())))
    }

    #[test]
    fn finding_changes_by_status_reads_only_those_records() {
        // Finding 13: recovery runs every two seconds; it must not load every record to find the few it needs.
        let dir = temp_dir();
        let store = ChangeStore::new(&dir).unwrap();
        for i in 0..40 {
            store.save(&sample(&format!("00000000-0000-4000-8000-{i:012}"), Status::Applied, "2026-12-12T00:00:00.000Z")).unwrap();
        }
        store.save(&sample("00000000-0000-4000-8000-999999999999", Status::Unknown, "2026-12-12T00:00:01.000Z")).unwrap();
        let store = ChangeStore::new(&dir).unwrap();
        store.reads.store(0, std::sync::atomic::Ordering::SeqCst);
        let unknown = store.with_status(Status::Unknown).unwrap();
        assert_eq!(unknown.len(), 1);
        let reads = store.reads.load(std::sync::atomic::Ordering::SeqCst);
        assert!(reads <= 1, "finding one unknown change read {reads} records");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_index_reads_summaries_not_whole_records() {
        // Design section 20, item 6: the index page needs no row images.
        let dir = temp_dir();
        let store = ChangeStore::new(&dir).unwrap();
        let mut change = sample("00000000-0000-4000-8000-000000000001", Status::Pending, "2026-12-12T00:00:00.000Z");
        let row = RowImages {
            key: OrderedMap(vec![]),
            after_key: OrderedMap(vec![]),
            asked: OrderedMap(vec![]),
            before: vec![],
            after: vec![],
            filled: OrderedMap::default(),
        };
        change.rows = vec![row.clone(), row.clone(), row];
        store.save(&change).unwrap();
        store.reads.store(0, std::sync::atomic::Ordering::SeqCst);
        let listed = store.list_for_index().unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].row_count, 3);
        assert_eq!(listed[0].reason, "r");
        assert_eq!(store.reads.load(std::sync::atomic::Ordering::SeqCst), 0, "the index read whole records");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
