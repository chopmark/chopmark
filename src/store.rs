// Changes in the local data directory: one JSON file per change, written
// atomically and durably. A record is read from disk each time it is needed.
//
// An index of every record's status, times, size and the few fields the Inbox and
// History show is built once, when the store opens, and kept up to date by every save
// (design sections 15.1, finding 13, and 24.12): recovery, which runs every few seconds,
// reads only the records it needs; the Inbox and History read none, and take their rows
// in order from sorted sets, so their work is bounded by the page they show; the limits
// on pending changes are counted without reading any. Only one serve uses a data
// directory at a time (it holds a lock), so the index sees every change that is made.

use crate::config::{changes_dir, ensure_data_dir, write_atomic};
use crate::flags::FlagCount;
use crate::model::{Action, Change, HistoryEntry, Status, TableName};
use crate::util::{is_change_id, ms_from_iso};
use serde::Deserialize;
use serde::de::{Deserializer, IgnoredAny, SeqAccess, Visitor};
use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// What the Inbox and History show of a change (design sections 20, item 6, and 24.12):
/// kept in the index, so that listing reads no record.
#[derive(Clone, Debug, PartialEq)]
pub struct ChangeSummary {
    pub id: String,
    pub kind: String,
    pub undo_of: Option<String>,
    pub table: TableName,
    pub reason: String,
    pub status: Status,
    pub created_at: String,
    pub updated_at: String,
    /// When the change took its present status (for an unknown change, when it was
    /// approved), from its history.
    pub decided_at: Option<String>,
    /// The person's message on a reject (design section 24.5); absent in earlier records.
    pub reject_message: Option<String>,
    /// The person dismissed it from the Inbox (design section 26.12).
    pub dismissed: bool,
    /// It was not applied because its rows were locked by another session.
    pub locked: bool,
    /// The agent's name, as the record keeps it.
    pub agent_name: Option<String>,
    /// For a change waiting for review: what the Inbox says of its flags.
    pub flags: Option<FlagCount>,
    /// Absent in a record release 0.2 wrote: an update.
    pub action: Option<Action>,
    pub row_count: usize,
    /// The transaction an applied change was written in, for History's list (craft S16).
    pub transaction_id: Option<String>,
    /// The bytes of the record on disk.
    pub bytes: u64,
}

/// When a change took its present status: the last history entry with that status (for
/// an unknown change, the approval).
fn decided_at(status: Status, history: &[HistoryEntry]) -> Option<String> {
    let wanted = if status == Status::Unknown { Status::Approved } else { status };
    history.iter().rev().find(|h| h.status == wanted).map(|h| h.at.clone())
}

impl ChangeSummary {
    pub fn of(change: &Change, bytes: u64) -> ChangeSummary {
        ChangeSummary {
            id: change.id.clone(),
            kind: change.kind.clone(),
            undo_of: change.undo_of.clone(),
            table: change.table.clone(),
            reason: change.reason.clone(),
            status: change.status,
            created_at: change.created_at.clone(),
            updated_at: change.updated_at.clone(),
            decided_at: decided_at(change.status, &change.history),
            reject_message: change.reject_message.clone(),
            dismissed: change.dismissed_at.is_some(),
            locked: was_locked(change.status, change.status_reason.as_deref()),
            agent_name: change.agent_name.clone(),
            flags: flags_of(change),
            action: change.action,
            row_count: change.rows.len(),
            transaction_id: change.execution.as_ref().map(|e| e.transaction_id.clone()),
            bytes,
        }
    }
}

/// The fields of a record the index reads when the store opens; the row images are
/// counted and skipped, not kept.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    id: String,
    #[serde(default)]
    kind: String,
    #[serde(default)]
    undo_of: Option<String>,
    table: TableName,
    reason: String,
    status: Status,
    created_at: String,
    updated_at: String,
    #[serde(default)]
    history: Vec<HistoryEntry>,
    #[serde(default)]
    reject_message: Option<String>,
    #[serde(rename = "dismissedAt", default)]
    dismissed_at: Option<String>,
    #[serde(rename = "statusReason", default)]
    status_reason: Option<String>,
    #[serde(rename = "agentName", default)]
    agent_name: Option<String>,
    #[serde(default)]
    action: Option<Action>,
    #[serde(rename = "rows", deserialize_with = "count_items")]
    row_count: usize,
    #[serde(default)]
    execution: Option<ExecutionId>,
}

/// The one field of a receipt's execution the index keeps.
#[derive(Deserialize)]
struct ExecutionId {
    #[serde(rename = "transactionId")]
    transaction_id: String,
}

/// The flags of a change waiting for review, for the Inbox.
fn flags_of(change: &Change) -> Option<FlagCount> {
    (change.status == Status::Pending).then(|| crate::flags::count(&crate::view::change_view(change, String::new())))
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

/// What History lists: every change, one status, or what needs attention.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Listing {
    /// Every change, pending ones included.
    #[allow(dead_code)]
    All,
    Status(Status),
    /// As the Inbox's Needs attention: unknown and approved changes, and changes that went
    /// stale or were not applied in the last 24 hours.
    Attention,
    /// Every change of any of these statuses, most recently updated first (History's filters,
    /// design section 26.5).
    Any(&'static [Status]),
}

/// Whether a change was not applied because another session held a lock on its rows: apply's
/// own sentence for SQLSTATE 55P03 (`apply.rs`), read, never written here.
pub fn was_locked(status: Status, reason: Option<&str>) -> bool {
    // Only a reason that begins with apply's own sentence: the rest of a reason can quote the
    // database's error, and so values the agent chose (design section 26.14, D2).
    status == Status::NotApplied && reason.is_some_and(|r| r.starts_with(LOCKED_REASON))
}

/// How apply's reason for a change stopped by a row lock begins (apply.rs).
pub const LOCKED_REASON: &str = "The rows or this change were locked by another session (";

/// What History lists by default: every change the person has decided.
pub const DECIDED: &[Status] = &[Status::Approved, Status::Applied, Status::Rejected, Status::Stale, Status::NotApplied, Status::Unknown];
/// History's "Not applied": a change that went stale and one that was not applied.
pub const UNWRITTEN: &[Status] = &[Status::Stale, Status::NotApplied];

/// A key that sorts records by when they were last updated (then by id).
type Order = (String, String);

/// The index: every record's summary, and the same records in order of their last update,
/// all together and per status.
#[derive(Default)]
struct Index {
    entries: HashMap<String, ChangeSummary>,
    all: BTreeSet<Order>,
    by_status: HashMap<Status, BTreeSet<Order>>,
}

impl Index {
    fn insert(&mut self, summary: ChangeSummary) {
        self.remove(&summary.id.clone());
        let order = (summary.updated_at.clone(), summary.id.clone());
        self.all.insert(order.clone());
        self.by_status.entry(summary.status).or_default().insert(order);
        self.entries.insert(summary.id.clone(), summary);
    }

    fn remove(&mut self, id: &str) {
        if let Some(old) = self.entries.remove(id) {
            let order = (old.updated_at.clone(), old.id.clone());
            self.all.remove(&order);
            if let Some(set) = self.by_status.get_mut(&old.status) {
                set.remove(&order);
            }
        }
    }

    /// The ids of one status, most recently updated first.
    fn newest(&self, status: Status) -> impl Iterator<Item = &Order> {
        self.by_status.get(&status).into_iter().flat_map(|s| s.iter().rev())
    }

    /// What needs attention, most recently updated first, and how many there are: the
    /// first `take` after `skip`, merged from the sorted sets, so the work is bounded by
    /// what is asked for and by the changes that need attention (design section 24.12).
    fn attention(&self, now_ms: i64, skip: usize, take: usize) -> (usize, Vec<String>) {
        let recent = |o: &&Order| ms_from_iso(&o.0).is_some_and(|at| now_ms - at <= 86_400_000);
        let wanted = skip.saturating_add(take);
        let mut candidates: Vec<&Order> = Vec::new();
        let mut total = 0;
        for status in [Status::Unknown, Status::Approved] {
            total += self.by_status.get(&status).map_or(0, |s| s.len());
            candidates.extend(self.newest(status).take(wanted));
        }
        for status in [Status::Stale, Status::NotApplied] {
            // A change the person dismissed has left the Inbox; History keeps it.
            let shown = |o: &&Order| !self.entries.get(&o.1).is_some_and(|e| e.dismissed);
            let recent_ones: Vec<&Order> = self.newest(status).take_while(recent).filter(shown).collect();
            total += recent_ones.len();
            candidates.extend(recent_ones.into_iter().take(wanted));
        }
        candidates.sort_by(|a, b| b.cmp(a));
        (total, candidates.into_iter().skip(skip).take(take).map(|o| o.1.clone()).collect())
    }

    /// The changes of any of `statuses`, most recently updated first, and how many there are:
    /// the first `take` after `skip`, merged from the sorted sets, so the work is bounded by
    /// what is asked for.
    fn any(&self, statuses: &[Status], skip: usize, take: usize) -> (usize, Vec<String>) {
        let wanted = skip.saturating_add(take);
        let mut candidates: Vec<&Order> = Vec::new();
        let mut total = 0;
        for status in statuses {
            total += self.by_status.get(status).map_or(0, |s| s.len());
            candidates.extend(self.newest(*status).take(wanted));
        }
        candidates.sort_by(|a, b| b.cmp(a));
        (total, candidates.into_iter().skip(skip).take(take).map(|o| o.1.clone()).collect())
    }

    fn summaries(&self, ids: impl IntoIterator<Item = String>) -> Vec<ChangeSummary> {
        ids.into_iter().filter_map(|id| self.entries.get(&id).cloned()).collect()
    }
}

/// How many changes Needs attention shows at most (design section 24.12).
pub const ATTENTION_SHOWN: usize = 50;

pub struct ChangeStore {
    dir: PathBuf,
    index: Mutex<Index>,
    /// How many records were read from disk, for tests.
    #[cfg(test)]
    reads: std::sync::atomic::AtomicUsize,
}

impl ChangeStore {
    pub fn new(dir: &Path) -> Result<ChangeStore, String> {
        ensure_data_dir(dir).map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
        let mut index = Index::default();
        let folder = changes_dir(dir);
        let entries = fs::read_dir(&folder).map_err(|e| format!("Could not read {}: {e}", folder.display()))?;
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(id) = name.strip_suffix(".json") else { continue };
            if !is_change_id(id) {
                continue;
            }
            let Ok(text) = fs::read_to_string(entry.path()) else { continue };
            let Ok(record) = serde_json::from_str::<Record>(&text) else { continue };
            if record.id != id {
                continue;
            }
            // Only a change waiting for review is read whole, for its flags.
            let flags = if record.status == Status::Pending { serde_json::from_str::<Change>(&text).ok().and_then(|c| flags_of(&c)) } else { None };
            index.insert(ChangeSummary {
                decided_at: decided_at(record.status, &record.history),
                id: record.id,
                kind: record.kind,
                undo_of: record.undo_of,
                table: record.table,
                reason: record.reason,
                status: record.status,
                created_at: record.created_at,
                updated_at: record.updated_at,
                reject_message: record.reject_message,
                dismissed: record.dismissed_at.is_some(),
                locked: was_locked(record.status, record.status_reason.as_deref()),
                agent_name: record.agent_name,
                flags,
                action: record.action,
                row_count: record.row_count,
                transaction_id: record.execution.map(|e| e.transaction_id),
                bytes: text.len() as u64,
            });
        }
        Ok(ChangeStore {
            dir: dir.to_path_buf(),
            index: Mutex::new(index),
            #[cfg(test)]
            reads: std::sync::atomic::AtomicUsize::new(0),
        })
    }

    /// Ids of one status from the index, most recently updated first.
    fn ids(&self, status: Status) -> Vec<String> {
        self.index.lock().expect("index").newest(status).map(|o| o.1.clone()).collect()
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
        self.index.lock().expect("index").insert(ChangeSummary::of(change, text.len() as u64));
        Ok(())
    }

    /// How many changes wait for review, and the bytes of their records, from the index.
    pub fn pending(&self) -> (usize, u64) {
        let index = self.index.lock().expect("index");
        index.newest(Status::Pending).filter_map(|o| index.entries.get(&o.1)).fold((0, 0), |(n, bytes), e| (n + 1, bytes + e.bytes))
    }

    /// What the Inbox shows (design sections 24.6 and 24.12): every change waiting for
    /// review, newest first (at most maxPendingChanges); up to ATTENTION_SHOWN changes that
    /// need attention, most recently updated first; and how many need attention in all.
    /// From the index alone.
    pub fn inbox(&self, now_ms: i64) -> Result<(Vec<ChangeSummary>, Vec<ChangeSummary>, usize), String> {
        let index = self.index.lock().expect("index");
        let waiting: Vec<String> = index.newest(Status::Pending).map(|o| o.1.clone()).collect();
        let (total, attention) = index.attention(now_ms, 0, ATTENTION_SHOWN);
        Ok((index.summaries(waiting), index.summaries(attention), total))
    }

    /// One change's summary from the index, without reading its record.
    pub fn summary(&self, id: &str) -> Option<ChangeSummary> {
        self.index.lock().expect("index").entries.get(id).cloned()
    }

    /// How many records the data directory holds, of any status, from the index.
    pub fn total(&self) -> usize {
        self.index.lock().expect("index").entries.len()
    }

    /// How many changes were proposed at or after `since_ms`, from the index (design section
    /// 26.13: the Agent page's "Changes proposed today").
    pub fn proposed_since(&self, since_ms: i64) -> usize {
        self.index.lock().expect("index").entries.values().filter(|e| ms_from_iso(&e.created_at).is_some_and(|at| at >= since_ms)).count()
    }


    /// One page of History (design sections 24.7 and 24.12), most recently updated first,
    /// and how many there are in all. From the index alone, without sorting.
    pub fn history(&self, listing: Listing, page: usize, per_page: usize, now_ms: i64) -> Result<(usize, Vec<ChangeSummary>), String> {
        let index = self.index.lock().expect("index");
        let skip = page.saturating_sub(1).saturating_mul(per_page);
        let (total, ids): (usize, Vec<String>) = match listing {
            Listing::All => (index.all.len(), index.all.iter().rev().skip(skip).take(per_page).map(|o| o.1.clone()).collect()),
            Listing::Status(s) => (index.by_status.get(&s).map_or(0, |set| set.len()), index.newest(s).skip(skip).take(per_page).map(|o| o.1.clone()).collect()),
            Listing::Attention => index.attention(now_ms, skip, per_page),
            Listing::Any(statuses) => index.any(statuses, skip, per_page),
        };
        Ok((total, index.summaries(ids)))
    }

    /// The changes with this status, most recently updated first; only their records are read.
    pub fn with_status(&self, status: Status) -> Result<Vec<Change>, String> {
        self.load(self.ids(status))
    }

    /// Removes decided changes older than the retention period, and returns their ids.
    /// Pending, approved and unknown changes are kept.
    pub fn sweep(&self, retention_days: u64, now_ms: i64) -> Result<Vec<String>, String> {
        let limit = (retention_days as i64).saturating_mul(86_400_000);
        let old: Vec<String> = {
            let index = self.index.lock().expect("index");
            // Oldest first, and only as far as the records are old enough.
            [Status::Pending, Status::Approved, Status::Applied, Status::Rejected, Status::Stale, Status::NotApplied, Status::Unknown]
                .into_iter()
                .filter(|s| s.is_final())
                .flat_map(|s| {
                    index.by_status.get(&s).into_iter().flat_map(|set| set.iter().take_while(|o| ms_from_iso(&o.0).is_some_and(|updated| now_ms - updated > limit)))
                })
                .map(|o| o.1.clone())
                .collect()
        };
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
            reject_message: None,
            stale_row: None,
            stale_rows: None,
            dismissed_at: None,
            table_rows_estimate: None,
            agent_name: None,
        }
    }

    fn temp_dir() -> PathBuf {
        std::env::temp_dir().join(format!("chopmark-unit-{}", crate::util::hex(&crate::util::random_bytes::<6>())))
    }

    #[test]
    fn rows_locked_is_read_only_from_the_start_of_applys_own_sentence() {
        // Design section 26.14, D2: the rest of a reason can quote a value the agent chose.
        let own = format!("{LOCKED_REASON}canceling statement due to lock timeout). Nothing was written.");
        assert!(was_locked(Status::NotApplied, Some(&own)));
        let quoted = "The database refused the change: duplicate key value violates unique constraint \"refs_label_key\" Key (label)=(Q locked by another session) already exists. (SQLSTATE 23505). Nothing was written.";
        assert!(!was_locked(Status::NotApplied, Some(quoted)));
        assert!(!was_locked(Status::NotApplied, Some(&format!("x {own}"))));
        assert!(!was_locked(Status::Stale, Some(&own)));
        assert!(include_str!("apply.rs").contains(&format!("format!(\"{LOCKED_REASON}{{e}}). Nothing was written.\")")), "apply's sentence and this check stay the same");
    }

    #[test]
    fn the_inbox_and_history_take_their_rows_from_the_index_alone() {
        // Design section 24.12: a record that cannot be read after the store opened still
        // lists, because the listing reads no record.
        let dir = temp_dir();
        let store = ChangeStore::new(&dir).unwrap();
        let mut change = sample("00000000-0000-4000-8000-000000000005", Status::Stale, &crate::util::now_iso());
        change.reason = "Kept in the index.".into();
        store.save(&change).unwrap();
        store.save(&sample("00000000-0000-4000-8000-000000000006", Status::Pending, &crate::util::now_iso())).unwrap();
        std::fs::write(changes_dir(&dir).join("00000000-0000-4000-8000-000000000005.json"), "{ not a record").unwrap();
        std::fs::write(changes_dir(&dir).join("00000000-0000-4000-8000-000000000006.json"), "{ not a record").unwrap();
        let (waiting, attention, needing) = store.inbox(crate::util::now_ms()).unwrap();
        assert_eq!((waiting.len(), attention.len(), needing), (1, 1, 1));
        assert_eq!(attention[0].reason, "Kept in the index.");
        let (total, page) = store.history(Listing::All, 1, 50, crate::util::now_ms()).unwrap();
        assert_eq!((total, page.len()), (2, 2));
        std::fs::remove_dir_all(&dir).unwrap();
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
        let (waiting, attention, needing) = store.inbox(crate::util::now_ms()).unwrap();
        assert_eq!((waiting.len(), attention.len(), needing), (1, 0, 0));
        assert_eq!(waiting[0].row_count, 3);
        assert_eq!(waiting[0].reason, "r");
        assert_eq!(waiting[0].flags, Some(FlagCount::default()), "the flags come from the index");
        let (total, page) = store.history(Listing::All, 1, 50, crate::util::now_ms()).unwrap();
        assert_eq!((total, page.len()), (1, 1));
        assert_eq!(store.reads.load(std::sync::atomic::Ordering::SeqCst), 0, "the Inbox and History read whole records");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_listing_of_several_statuses_merges_them_newest_first_and_counts_them_all() {
        // Design section 26.5: History's "All" and "Not applied" filters.
        let dir = std::env::temp_dir().join(format!("chopmark-any-{}", crate::util::random_token()));
        let store = ChangeStore::new(&dir).unwrap();
        let at = |m: u32| format!("2026-12-16T10:{m:02}:00.000Z");
        for (i, status) in [Status::Pending, Status::Stale, Status::Applied, Status::NotApplied, Status::Stale, Status::Rejected].into_iter().enumerate() {
            let mut c = sample(&format!("00000000-0000-4000-8000-{:012}", i + 1), status, &at(i as u32));
            c.updated_at = at(i as u32);
            store.save(&c).unwrap();
        }
        let (n, items) = store.history(Listing::Any(UNWRITTEN), 1, 2, crate::util::now_ms()).unwrap();
        assert_eq!(n, 3);
        assert_eq!(items.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), ["00000000-0000-4000-8000-000000000005", "00000000-0000-4000-8000-000000000004"]);
        let (n, items) = store.history(Listing::Any(UNWRITTEN), 2, 2, crate::util::now_ms()).unwrap();
        assert_eq!((n, items.len()), (3, 1));
        let (n, items) = store.history(Listing::Any(DECIDED), 1, 50, crate::util::now_ms()).unwrap();
        assert_eq!(n, 5, "every change but the pending one");
        assert!(items.iter().all(|c| c.status != Status::Pending));
        assert_eq!(store.summary("00000000-0000-4000-8000-000000000003").map(|c| c.status), Some(Status::Applied));
        let _ = std::fs::remove_dir_all(&dir);
    }


    #[test]
    fn a_record_without_the_later_fields_loads_and_a_dismissed_change_leaves_needs_a_look() {
        // Records of earlier builds have no dismissedAt, tableRowsEstimate or agentName.
        let dir = std::env::temp_dir().join(format!("chopmark-later-{}", crate::util::random_token()));
        let store = ChangeStore::new(&dir).unwrap();
        let now = crate::util::now_ms();
        let at = crate::util::iso_from_ms(now - 60_000);
        let mut c = sample("00000000-0000-4000-8000-000000000071", Status::Stale, &at);
        c.updated_at = at.clone();
        let mut json: serde_json::Value = serde_json::from_str(&record_text(&c).unwrap()).unwrap();
        for later in ["dismissedAt", "tableRowsEstimate", "agentName"] {
            assert!(json.get(later).is_none(), "{later} is not written when absent");
        }
        json["format"] = serde_json::json!(1);
        let digest = crate::model::change_digest(&c);
        std::fs::write(changes_dir(&dir).join(format!("{}.json", c.id)), serde_json::to_string(&json).unwrap()).unwrap();
        let store2 = ChangeStore::new(&dir).unwrap();
        let loaded = store2.get(&c.id).unwrap().unwrap();
        assert_eq!((loaded.dismissed_at.clone(), loaded.table_rows_estimate, loaded.agent_name.clone()), (None, None, None));
        assert_eq!(store2.inbox(now).unwrap().2, 1, "needs a look");
        let mut dismissed = loaded;
        dismissed.dismissed_at = Some(crate::util::now_iso());
        dismissed.table_rows_estimate = Some(10);
        dismissed.agent_name = Some("claude-code".into());
        assert_eq!(crate::model::change_digest(&dismissed), digest, "the later fields are not digested");
        store2.save(&dismissed).unwrap();
        assert_eq!(store2.inbox(now).unwrap().2, 0, "a dismissed change has left the Inbox");
        assert_eq!(store2.history(Listing::Any(UNWRITTEN), 1, 50, now).unwrap().0, 1, "History keeps it");
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

}
