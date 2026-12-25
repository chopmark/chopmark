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

use crate::config::{Found, changes_dir, ensure_data_dir, json_place, read_plain, write_atomic};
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
    /// It went stale because it was reviewed on another kind of database (audit R1-13).
    pub other_engine: bool,
    /// What the Inbox notes of a MySQL "not applied" that rests on what Chopmark read, in place of
    /// "nothing was written" (audit M7-12; `engine::words::not_applied_note`).
    pub read_note: Option<&'static str>,
    /// An unknown change Chopmark cannot decide from the database: a person must look (ruling U5
    /// of the page states; `engine::words::cannot_decide`).
    pub cannot_decide: bool,
    /// What a person recorded when they closed it (ruling R1 of the owner's decisions): it has left
    /// the Inbox, and recovery no longer reads it.
    pub closed: Option<crate::model::Closed>,
    /// Its record is of a format this build reads (format 1). Another format's is listed and
    /// shown as unreadable, and never read by recovery or at start-up (audit R1-5, R1-6, R1-9).
    pub readable: bool,
    /// The agent's name, as the record keeps it.
    pub agent_name: Option<String>,
    /// For a change waiting for review: what the Inbox says of its flags.
    pub flags: Option<FlagCount>,
    /// Its record is called changed (`Change::called_changed`), when it was last looked at
    /// (`look_again`).
    pub edited: bool,
    /// Its record holds a mark of the rules before release 0.1 (`Change::earlier_rules`).
    pub earlier: bool,
    /// The record's file when it was last read, for `edited`; None before that.
    seen: Option<FileStamp>,
    /// Absent in a record release 0.2 wrote: an update.
    pub action: Option<Action>,
    pub row_count: usize,
    /// The engine the change was reviewed on, as the record names it (none: Postgres), so a
    /// list draws its table's name as that engine shows it.
    pub engine: Option<String>,
    /// The transaction an applied change was written in, for History's list (craft S16).
    pub transaction_id: Option<String>,
    /// The bytes of the record on disk.
    pub bytes: u64,
}

/// What tells one state of a record's file from another without reading it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct FileStamp {
    bytes: u64,
    modified: Option<std::time::SystemTime>,
    /// The file's number and the time of its last change of any kind, which no program sets: a file
    /// put in its place, or given an older time, is seen.
    place: (u64, i64, i64),
}

impl FileStamp {
    /// None when no plain file is there: a link is not followed (ruling R8-LIST-1).
    fn of(path: &Path) -> Option<FileStamp> {
        let m = fs::symlink_metadata(path).ok().filter(|m| m.is_file())?;
        #[cfg(unix)]
        let place = (std::os::unix::fs::MetadataExt::ino(&m), std::os::unix::fs::MetadataExt::ctime(&m), std::os::unix::fs::MetadataExt::ctime_nsec(&m));
        #[cfg(not(unix))]
        let place = (0, 0, 0);
        Some(FileStamp { bytes: m.len(), modified: m.modified().ok(), place })
    }
}

/// A record's text; None when nothing is there. Only a plain file is read, never through a link and
/// without waiting on a named pipe (ruling R8-LIST-1): every read of a record goes through here.
fn read_record(path: &Path) -> std::io::Result<Option<String>> {
    match read_plain(path)? {
        Found::Missing => Ok(None),
        Found::Odd(what) => Err(std::io::Error::other(format!("it is {what}, and Chopmark reads its records from plain files only"))),
        Found::Plain { content, .. } => String::from_utf8(content).map(Some).map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e)),
    }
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
            other_engine: was_other_engine(change.status, change.status_reason.as_deref()),
            read_note: crate::engine::words::not_applied_note(change.engine.as_deref(), change.status, change.status_reason.as_deref()),
            cannot_decide: change.status == Status::Unknown && crate::engine::words::cannot_decide(change.engine.as_deref(), change.status_reason.as_deref()),
            closed: change.closed.clone(),
            readable: true,
            agent_name: change.agent_name.clone(),
            flags: flags_of(change),
            edited: change.status == Status::Pending && change.called_changed(),
            earlier: change.earlier_marks().is_some(),
            seen: None,
            action: change.action,
            engine: change.engine.clone(),
            row_count: if change.format == 2 { change.documents.as_ref().and_then(serde_json::Value::as_array).map_or(0, Vec::len) } else { change.rows.len() },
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
    #[serde(default)]
    engine: Option<String>,
    /// Absent only in a format 2 record (documents), whose documents are counted instead.
    #[serde(rename = "rows", default, deserialize_with = "count_some")]
    row_count: Option<usize>,
    #[serde(default)]
    format: Option<serde_json::Value>,
    #[serde(rename = "documents", default, deserialize_with = "count_some")]
    document_count: Option<usize>,
    #[serde(default)]
    execution: Option<ExecutionId>,
    #[serde(default)]
    closed: Option<crate::model::Closed>,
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

/// Counts the items of a JSON array that is there.
fn count_some<'de, D: Deserializer<'de>>(d: D) -> Result<Option<usize>, D::Error> {
    count_items(d).map(Some)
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
    /// As the Inbox's Needs a look: unknown changes Chopmark cannot decide and no person has
    /// closed, and changes that went stale or were not applied in the last 24 hours (rulings R1
    /// and R6 of the owner's decisions).
    Attention,
    /// Every change of any of these statuses (History's filters, design section 26.5), in History's
    /// order (ruling R46 of the owner's decisions).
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

/// How the reason begins for a change that went stale because it was reviewed on another
/// kind of database than this install's (`AnyEngine::other_engine`, plan 3.1).
pub const OTHER_ENGINE_REASON: &str = "This change was reviewed on a ";

/// Whether a change went stale because it was reviewed on another kind of database, from the
/// start of the core's own sentence, as `was_locked` reads apply's (audit R1-13). It is never
/// written here: the pages use it to say why such a change is not written.
pub fn was_other_engine(status: Status, reason: Option<&str>) -> bool {
    status == Status::Stale && reason.is_some_and(|r| r.starts_with(OTHER_ENGINE_REASON))
}

/// What History lists by default: every change the person has decided.
pub const DECIDED: &[Status] = &[Status::Approved, Status::Applied, Status::Rejected, Status::Stale, Status::NotApplied, Status::Unknown];
/// History's "Not applied": a change that went stale and one that was not applied.
pub const UNWRITTEN: &[Status] = &[Status::Stale, Status::NotApplied];

/// A key that sorts records by when they were last updated (then by id).
type Order = (String, String);

/// A key that sorts records by the exact time behind the time History shows on each (when it
/// took its present status, or for an unknown change when it was approved; else its last update),
/// to the millisecond, then by id (ruling R46 of the owner's decisions, made exact). Records with
/// the same time to the millisecond (copies of one record, never two decisions) keep the order of
/// their last update between them, as Needs a look does (ruling R39), then their id.
type Shown = (i64, String, String);

/// The time History shows on a change's item (`app::history_pane`), as a key.
fn shown_key(summary: &ChangeSummary) -> Shown {
    let at = summary.decided_at.as_deref().unwrap_or(&summary.updated_at);
    (ms_from_iso(at).unwrap_or(i64::MIN), summary.updated_at.clone(), summary.id.clone())
}

/// The index: every record's summary, and the same records in order of their last update,
/// all together and per status, and per status in the order History shows them.
#[derive(Default)]
struct Index {
    entries: HashMap<String, ChangeSummary>,
    all: BTreeSet<Order>,
    by_status: HashMap<Status, BTreeSet<Order>>,
    shown: HashMap<Status, BTreeSet<Shown>>,
}

impl Index {
    fn insert(&mut self, summary: ChangeSummary) {
        self.remove(&summary.id.clone());
        let order = (summary.updated_at.clone(), summary.id.clone());
        self.all.insert(order.clone());
        self.by_status.entry(summary.status).or_default().insert(order);
        self.shown.entry(summary.status).or_default().insert(shown_key(&summary));
        self.entries.insert(summary.id.clone(), summary);
    }

    fn remove(&mut self, id: &str) {
        if let Some(old) = self.entries.remove(id) {
            let order = (old.updated_at.clone(), old.id.clone());
            self.all.remove(&order);
            if let Some(set) = self.by_status.get_mut(&old.status) {
                set.remove(&order);
            }
            if let Some(set) = self.shown.get_mut(&old.status) {
                set.remove(&shown_key(&old));
            }
        }
    }

    /// History's listings (ruling R46 of the owner's decisions): one order that does not move
    /// while recovery saves its rounds, by the exact time behind the time each item shows
    /// (`Shown`), newest first. The first `take` after `skip` of the changes of any of `statuses`,
    /// merged from the sorted sets, and how many there are.
    fn shown_newest(&self, statuses: &[Status], skip: usize, take: usize) -> (usize, Vec<String>) {
        let wanted = skip.saturating_add(take);
        let mut candidates: Vec<&Shown> = Vec::new();
        let mut total = 0;
        for status in statuses {
            if let Some(set) = self.shown.get(status) {
                total += set.len();
                candidates.extend(set.iter().rev().take(wanted));
            }
        }
        candidates.sort_by(|a, b| b.cmp(a));
        (total, candidates.into_iter().skip(skip).take(take).map(|o| o.2.clone()).collect())
    }

    /// The ids of one status, most recently updated first.
    fn newest(&self, status: Status) -> impl Iterator<Item = &Order> {
        self.by_status.get(&status).into_iter().flat_map(|s| s.iter().rev())
    }

    /// What needs a look, and how many there are: the first `take` after `skip`, from the changes
    /// that need a look (design section 24.12). Ruling R6 of the owner's decisions: a change
    /// Chopmark is still settling ("Checking") is not here (`checking`); ruling R1: nor is one a
    /// person closed. Ruling R39: in one order that does not move while recovery saves its rounds,
    /// by the time each change was proposed, newest first as "Waiting for you" is, then by its id.
    fn attention(&self, now_ms: i64, skip: usize, take: usize) -> (usize, Vec<String>) {
        let recent = |o: &&Order| ms_from_iso(&o.0).is_some_and(|at| now_ms - at <= 86_400_000);
        let mut candidates: Vec<&Order> = Vec::new();
        let open = |o: &&Order| self.entries.get(&o.1).is_some_and(|e| e.cannot_decide && e.closed.is_none());
        candidates.extend(self.newest(Status::Unknown).filter(open));
        for status in [Status::Stale, Status::NotApplied] {
            // A change the person dismissed has left the Inbox; History keeps it.
            let shown = |o: &&Order| !self.entries.get(&o.1).is_some_and(|e| e.dismissed);
            candidates.extend(self.newest(status).take_while(recent).filter(shown));
        }
        let total = candidates.len();
        // Records proposed in the same millisecond (copies of one record, never two proposals) keep
        // the order of their last update between them, as before, then their id.
        let proposed = |o: &Order| self.entries.get(&o.1).map(|e| e.created_at.as_str()).unwrap_or("");
        candidates.sort_by(|a, b| (proposed(b), b.0.as_str(), b.1.as_str()).cmp(&(proposed(a), a.0.as_str(), a.1.as_str())));
        (total, candidates.into_iter().skip(skip).take(take).map(|o| o.1.clone()).collect())
    }

    /// The changes Chopmark is still settling by itself ("Checking", ruling R6 of the owner's
    /// decisions), most recently updated first: approved ones being written, and unknown ones it
    /// has not given up on. The Inbox shows them with the changes that wait, as the approved mock
    /// does.
    fn checking(&self) -> Vec<String> {
        let settling = |o: &&Order| self.entries.get(&o.1).is_some_and(|e| e.status == Status::Approved || (!e.cannot_decide && e.closed.is_none()));
        let mut out: Vec<&Order> = self.newest(Status::Approved).chain(self.newest(Status::Unknown)).filter(settling).collect();
        out.sort_by(|a, b| b.cmp(a));
        out.into_iter().map(|o| o.1.clone()).collect()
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
            // Taken before the read, as `look_again` does.
            let stamp = FileStamp::of(&entry.path());
            let Ok(Some(text)) = read_record(&entry.path()) else { continue };
            let Ok(record) = serde_json::from_str::<Record>(&text) else { continue };
            if record.id != id {
                continue;
            }
            // A rows record without rows is skipped, as release 0.3.0 skipped it. A record of
            // another format is listed, to be shown as unreadable (a documents record with its
            // documents counted), and is never read by recovery or at start-up.
            let (count, readable) = match (record.format.as_ref().and_then(serde_json::Value::as_u64), record.row_count, record.document_count) {
                (Some(2), _, documents) => (documents.unwrap_or(0), false),
                (Some(n), rows, _) if n != 1 => (rows.unwrap_or(0), false),
                (_, Some(rows), _) => (rows, true),
                (_, None, _) => continue,
            };
            // Only a change waiting for review is read whole, for its flags and its digest.
            let whole = if record.status == Status::Pending { parse_change(&text).ok() } else { None };
            let (flags, edited, earlier) = whole.as_ref().map_or((None, false, false), |c| (flags_of(c), c.called_changed(), c.earlier_marks().is_some()));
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
                other_engine: was_other_engine(record.status, record.status_reason.as_deref()),
                read_note: crate::engine::words::not_applied_note(record.engine.as_deref(), record.status, record.status_reason.as_deref()),
                cannot_decide: record.status == Status::Unknown && crate::engine::words::cannot_decide(record.engine.as_deref(), record.status_reason.as_deref()),
                closed: record.closed,
                readable,
                agent_name: record.agent_name,
                flags,
                edited,
                earlier,
                seen: whole.and(stamp),
                action: record.action,
                row_count: count,
                engine: record.engine,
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

    /// The data directory.
    #[cfg(test)]
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// Ids of one status from the index, most recently updated first; records of a format this
    /// build does not read are left out, so recovery and start-up never take one.
    fn ids(&self, status: Status) -> Vec<String> {
        let index = self.index.lock().expect("index");
        index.newest(status).filter(|o| index.entries.get(&o.1).is_none_or(|e| e.readable)).map(|o| o.1.clone()).collect()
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
        let text = match read_record(&path) {
            Ok(Some(t)) => t,
            Ok(None) => return Ok(None),
            Err(e) => return Err(format!("Could not read {}: {e}", path.display())),
        };
        // Unit tests only (ruling P1-1, seam S1): a record that holds this text panics here.
        #[cfg(test)]
        assert!(!text.contains(crate::engine::fake::PANICS_WHEN_READ), "a scripted fault in the store");
        // The parser gives a place, and its words can hold the record's text; what Chopmark itself
        // says of a record (`Unreadable`) has none.
        parse_change(&text).map(Some).map_err(|e| match json_place(&e) {
            place if place.is_empty() => format!("{} is not a Chopmark change record: {e}", path.display()),
            place => format!("{} is not a Chopmark change record{place}.", path.display()),
        })
    }

    pub fn save(&self, change: &Change) -> Result<(), String> {
        let path = self.path(&change.id).ok_or("Not a change id.")?;
        let text = record_text(change)?;
        let replaced = FileStamp::of(&path);
        write_atomic(&path, text.as_bytes()).map_err(|e| format!("Could not write {}: {e}", path.display()))?;
        let mut entry = ChangeSummary::of(change, text.len() as u64);
        let mut index = self.index.lock().expect("index");
        // A list need not read back what Chopmark wrote itself: what was found of the file this one
        // replaces still holds, since Chopmark changes no field the digest covers. A waiting change
        // was looked at just now, in `ChangeSummary::of`.
        match index.entries.get(&change.id).filter(|was| was.seen.is_some() && was.seen == replaced) {
            Some(was) => (entry.edited, entry.earlier, entry.seen) = (was.edited, was.earlier, FileStamp::of(&path)),
            None if change.status == Status::Pending => entry.seen = FileStamp::of(&path),
            None => {}
        }
        index.insert(entry);
        Ok(())
    }

    /// How many changes wait for review, and the bytes of their records, from the index.
    pub fn pending(&self) -> (usize, u64) {
        let index = self.index.lock().expect("index");
        index.newest(Status::Pending).filter_map(|o| index.entries.get(&o.1)).fold((0, 0), |(n, bytes), e| (n + 1, bytes + e.bytes))
    }

    /// What the Inbox shows (design sections 24.6 and 24.12): every change waiting for
    /// review, newest first (at most maxPendingChanges); up to ATTENTION_SHOWN changes that
    /// need a look, most recently updated first, then every change Chopmark is still settling
    /// (ruling R6 of the owner's decisions: the Inbox shows those with the changes that wait);
    /// and how many need a look in all. From the index alone.
    pub fn inbox(&self, now_ms: i64) -> Result<(Vec<ChangeSummary>, Vec<ChangeSummary>, usize), String> {
        let index = self.index.lock().expect("index");
        let waiting: Vec<String> = index.newest(Status::Pending).map(|o| o.1.clone()).collect();
        let (total, mut attention) = index.attention(now_ms, 0, ATTENTION_SHOWN);
        attention.extend(index.checking());
        Ok((index.summaries(waiting), index.summaries(attention), total))
    }

    /// One change's summary from the index, without reading its record.
    pub fn summary(&self, id: &str) -> Option<ChangeSummary> {
        self.index.lock().expect("index").entries.get(id).cloned()
    }

    /// Keeps in the index what was found when a record was read: whether it is called changed, and
    /// whether it holds a mark of the earlier rules.
    pub fn note_edited(&self, id: &str, edited: bool, earlier: bool) {
        if let Some(entry) = self.index.lock().expect("index").entries.get_mut(id) {
            entry.edited = edited;
            entry.earlier = earlier;
        }
    }

    /// Brings `edited` and `earlier` up to date for the items a list is about to show (ruling
    /// R7-LISTS-1): a record can be changed while serve runs, and one of a decided change is not read
    /// whole at start. A record is read only when its file is not the one last looked at, so a list
    /// shown again costs one look at each file's metadata. One that does not parse is not read again
    /// either until it is another (ruling R8-LIST-1). What cannot be read, or is no plain file, is
    /// left as it is: its own page says so.
    pub fn look_again<'a>(&self, items: impl Iterator<Item = &'a mut ChangeSummary>) {
        for item in items.filter(|i| i.readable) {
            let Some(path) = self.path(&item.id) else { continue };
            // Taken before the read: a file written in between is looked at again next time.
            let now = FileStamp::of(&path);
            if now.is_none() || now == item.seen {
                continue;
            }
            let parsed = match read_record(&path) {
                Ok(Some(text)) => parse_change(&text).ok(),
                Err(e) if e.kind() == std::io::ErrorKind::InvalidData => None,
                _ => continue,
            };
            if let Some(change) = parsed {
                (item.edited, item.earlier) = (change.called_changed(), change.earlier_marks().is_some());
            }
            item.seen = now;
            if let Some(entry) = self.index.lock().expect("index").entries.get_mut(&item.id) {
                (entry.edited, entry.earlier, entry.seen) = (item.edited, item.earlier, item.seen);
            }
        }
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


    /// One page of History (design sections 24.7 and 24.12), by the exact time behind the time each
    /// item shows, newest first, then by id (ruling R46 of the owner's decisions; what needs a look
    /// keeps the order of ruling R39), and how many there are in all. From the index alone.
    pub fn history(&self, listing: Listing, page: usize, per_page: usize, now_ms: i64) -> Result<(usize, Vec<ChangeSummary>), String> {
        let index = self.index.lock().expect("index");
        let skip = page.saturating_sub(1).saturating_mul(per_page);
        let (total, ids): (usize, Vec<String>) = match listing {
            Listing::All => (index.all.len(), index.all.iter().rev().skip(skip).take(per_page).map(|o| o.1.clone()).collect()),
            Listing::Status(s) => index.shown_newest(&[s], skip, per_page),
            // As the Inbox's Needs a look, in its order (ruling R39); ruling R46 is History's own lists.
            Listing::Attention => index.attention(now_ms, skip, per_page),
            Listing::Any(statuses) => index.shown_newest(statuses, skip, per_page),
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

/// A change's record as it is written to disk: the change's own JSON, as release 0.3.0 wrote
/// it. Only rows records (format 1) are written: this build has no document support, and
/// never writes a record of format 2 or of a format it does not know (audit R1-5, R1-6).
fn record_text(change: &Change) -> Result<String, String> {
    if change.format != 1 {
        return Err(format!("Chopmark does not write a record of format {}: this build writes only records of rows (format 1).", change.format));
    }
    let mut text = serde_json::to_string_pretty(change).map_err(|e| e.to_string())?;
    text.push('\n');
    Ok(text)
}

/// Why a record cannot be read: a format this build does not read, or a format, an engine
/// and a content that do not fit together (audit R1-2, R1-7, R1-9).
#[derive(Debug)]
pub enum Unreadable {
    /// A format above the ones this build knows: a newer version made it.
    NewerFormat(u64),
    /// A format below 1, which no version of Chopmark writes.
    UnknownFormat(u64),
    /// A record of documents (format 2): this build has no document support.
    Documents,
    /// A record of documents that names an engine whose changes are rows.
    DocumentsOfRowsEngine(String),
    /// A record of rows that holds documents.
    RowsWithDocuments,
    /// A record of rows that names an engine whose changes are documents.
    RowsOfDocumentsEngine(String),
}

impl std::fmt::Display for Unreadable {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        let json = crate::refusal::json_string;
        match self {
            Unreadable::NewerFormat(n) => write!(f, "it is a record of format {n}, made by a newer version of Chopmark, which this version cannot read"),
            Unreadable::UnknownFormat(n) => write!(f, "it is a record of format {n}, a format this version of Chopmark does not know"),
            Unreadable::Documents => write!(f, "it is a record of documents (format 2), which this build of Chopmark cannot read; it is kept as it is"),
            Unreadable::DocumentsOfRowsEngine(e) => {
                write!(f, "it is a record of documents (format 2) that names the engine {}, whose changes are rows: its format and its engine do not fit together", json(e))
            }
            Unreadable::RowsWithDocuments => write!(f, "it is a record of rows (format 1) that holds documents: its format and its content do not fit together"),
            Unreadable::RowsOfDocumentsEngine(e) => {
                write!(f, "it is a record of rows (format 1) that names the engine {}, whose changes are documents: its format and its engine do not fit together", json(e))
            }
        }
    }
}

/// A record's text as a change (plan 3.1). Format 1 (every rows record): read exactly as
/// release 0.3.0 read it (rows, columns and primaryKey required), its engine and its content
/// checked to fit the format, and settled by its engine (`engine::settle_record`). Every other
/// format is refused here: format 2 (documents) because this build has no document support,
/// any other number because no version or only a newer one writes it. A refused record stays
/// on disk as it is; the index lists it, and it is shown as unreadable.
fn parse_change(text: &str) -> Result<Change, serde_json::Error> {
    #[derive(Deserialize)]
    struct Peek {
        #[serde(default)]
        format: Option<serde_json::Value>,
        #[serde(default)]
        engine: Option<serde_json::Value>,
    }
    let peek = serde_json::from_str::<Peek>(text).ok();
    let format = peek.as_ref().and_then(|p| p.format.as_ref()).and_then(serde_json::Value::as_u64);
    let engine = peek.as_ref().and_then(|p| p.engine.as_ref()).and_then(serde_json::Value::as_str);
    let refuse = |why: Unreadable| -> Result<Change, serde_json::Error> { Err(serde::de::Error::custom(why)) };
    match format {
        Some(2) => {
            if let Some(e) = engine.filter(|e| crate::engine::documents_family(e) == Some(false)) {
                return refuse(Unreadable::DocumentsOfRowsEngine(e.to_string()));
            }
            return refuse(Unreadable::Documents);
        }
        Some(0) => return refuse(Unreadable::UnknownFormat(0)),
        Some(n) if n != 1 => return refuse(Unreadable::NewerFormat(n)),
        _ => {}
    }
    let mut change: Change = serde_json::from_str(text)?;
    if change.documents.is_some() {
        return refuse(Unreadable::RowsWithDocuments);
    }
    if crate::engine::documents_family(change.engine_id()) == Some(true) {
        return refuse(Unreadable::RowsOfDocumentsEngine(change.engine_id().to_string()));
    }
    crate::engine::settle_record(&mut change, text)?;
    Ok(change)
}

/// Whether a new record reads back as it is written: the store's own reading of it succeeds,
/// and writing what it read gives the same bytes (audit point 6, item 4). Checked before a
/// new change is kept, so that a record the store would refuse is never written.
pub fn reads_back(change: &Change) -> Result<(), String> {
    let text = record_text(change)?;
    let read = parse_change(&text).map_err(|e| format!("the store could not read it back ({e})"))?;
    if record_text(&read)? != text {
        return Err("the store would write it back with other bytes".into());
    }
    Ok(())
}

/// The bytes a change's record takes on disk.
pub fn record_bytes(change: &Change) -> Result<u64, String> {
    Ok(record_text(change)?.len() as u64)
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::catalog::{DatabaseIdentity, TableShape};
    use crate::model::Shape;
    use serde::Serialize;
    use crate::model::{OrderedMap, RowImages};

    pub fn sample(id: &str, status: Status, created_at: &str) -> Change {
        let mut change = Change {
            format: 1,
            engine: None,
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
            shape: Shape::of(&TableShape {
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
            })
            .unwrap(),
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
            documents: None,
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
            closed: None,
        };
        // The digest of what it holds, as every record has it.
        change.digest = crate::model::change_digest(&change);
        change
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
        assert!(include_str!("engine/postgres/apply.rs").contains(&format!("format!(\"{LOCKED_REASON}{{e}}). Nothing was written.\")")), "apply's sentence and this check stay the same");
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
    fn r7_a_list_looks_at_a_record_again_only_when_its_file_is_another() {
        // Ruling R7-LISTS-1. A record Chopmark wrote itself is not read back for a list.
        let dir = temp_dir();
        let id = "00000000-0000-4000-8000-000000000001";
        let mut change = sample(id, Status::Pending, "2026-12-12T00:00:00.000Z");
        change.digest = crate::model::change_digest(&change);
        let store = ChangeStore::new(&dir).unwrap();
        let listed = |store: &ChangeStore| {
            let (_, mut page) = store.history(Listing::All, 1, 50, crate::util::now_ms()).unwrap();
            let known = page[0].seen.is_some() && page[0].seen == FileStamp::of(&store.path(id).unwrap());
            store.look_again(page.iter_mut());
            (known, page[0].edited)
        };
        store.save(&change).unwrap();
        assert_eq!(listed(&store), (true, false));
        change.status = Status::Rejected;
        store.save(&change).unwrap();
        assert_eq!(listed(&store), (true, false), "what was known of the file it replaced still holds");
        // Edited by something else, then saved again by Chopmark: the mark stays.
        change.reason = "another".into();
        std::fs::write(store.path(id).unwrap(), record_text(&change).unwrap()).unwrap();
        assert_eq!(listed(&store), (false, true));
        store.save(&change).unwrap();
        assert_eq!(listed(&store), (true, true));
        // After a start: a decided record is looked at when a list first shows it, and then known.
        let store = ChangeStore::new(&dir).unwrap();
        assert_eq!((listed(&store), listed(&store)), ((false, true), (true, true)));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn r8_a_record_that_does_not_parse_is_read_once_until_its_file_changes() {
        // Ruling R8-LIST-1. What a list knows of a file is its stamp: a file whose stamp is kept is not
        // opened again, and one that did not parse kept none, so every load read it.
        let dir = temp_dir();
        let store = ChangeStore::new(&dir).unwrap();
        let ids = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
        for (id, status) in ids.into_iter().zip([Status::Pending, Status::Rejected]) {
            let change = sample(id, status, "2026-12-12T00:00:00.000Z");
            store.save(&change).unwrap();
            let path = store.path(id).unwrap();
            // Whether the list knew the file before it looked, and marks it as edited after.
            let listed = || {
                let mut item = store.summary(id).unwrap();
                let known = item.seen.is_some() && item.seen == FileStamp::of(&path);
                store.look_again(std::iter::once(&mut item));
                (known, item.edited)
            };
            std::fs::write(&path, "{ not a record").unwrap();
            assert_eq!(listed(), (false, false));
            assert_eq!(listed(), (true, false), "{status:?}: a file that did not parse is read again at the next load");
            // Another file: looked at again, whatever the last one was.
            let mut edited = change.clone();
            edited.reason = "another".into();
            std::fs::write(&path, record_text(&edited).unwrap()).unwrap();
            assert_eq!(listed(), (false, true));
            assert_eq!(listed(), (true, true));
        }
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


    /// A shape with every kind of field filled, as a preview of release 0.3.0 records it.
    fn full_shape() -> TableShape {
        serde_json::from_value(serde_json::json!({
            "tableOid": "16390",
            "columns": [{ "name": "id", "typeOid": "23", "type": "integer", "generated": false }, { "name": "note \"x\"\n", "typeOid": "25", "type": "text", "generated": true }],
            "primaryKey": ["id"],
            "triggers": [],
            "rowSecurity": false,
            "rules": [],
            "foreignKeys": [],
            "code": [],
            "inheritance": [],
            "statistics": []
        }))
        .unwrap()
    }

    #[test]
    fn a_postgres_record_keeps_release_0_3_0s_bytes_and_digest() {
        // Plan 3.1, REF-2 and REF-3: the shape is kept as JSON the core never reads, written
        // exactly as the typed field of release 0.3.0 wrote it, and digested the same.
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Typed<'a> {
            id: &'a str,
            shape: &'a TableShape,
            columns: Vec<u8>,
        }
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw<'a> {
            id: &'a str,
            shape: &'a Shape,
            columns: Vec<u8>,
        }
        let typed = full_shape();
        let raw = Shape::of(&typed).unwrap();
        let a = serde_json::to_string_pretty(&Typed { id: "x", shape: &typed, columns: vec![] }).unwrap();
        let b = serde_json::to_string_pretty(&Raw { id: "x", shape: &raw, columns: vec![] }).unwrap();
        assert_eq!(a, b, "the record's bytes");
        assert_eq!(serde_json::to_value(&typed).unwrap(), serde_json::to_value(&raw).unwrap(), "what the digest is taken over");
        // A whole record: loaded, saved again, the same text; its digest is the one the 17
        // fields of release 0.3.0 give.
        let mut change = sample("00000000-0000-4000-8000-0000000000c1", Status::Pending, "2026-12-18T00:00:00.000Z");
        change.shape = raw;
        change.digest = crate::model::change_digest(&change);
        let text = record_text(&change).unwrap();
        let loaded = parse_change(&text).unwrap();
        assert_eq!(record_text(&loaded).unwrap(), text);
        const DIGESTED_0_3_0: [&str; 17] =
            ["format", "id", "kind", "undoOf", "createdAt", "database", "table", "reason", "shape", "columns", "primaryKey", "action", "undoNote", "undoSummary", "utcTimes", "operations", "rows"];
        let full = serde_json::to_value(&loaded).unwrap();
        let content: serde_json::Map<String, serde_json::Value> = DIGESTED_0_3_0.iter().filter_map(|k| full.get(*k).map(|v| (k.to_string(), v.clone()))).collect();
        assert_eq!(crate::canonical::digest_of(&serde_json::Value::Object(content)), change.digest);
        assert!(!text.contains("\"engine\"") && !text.contains("\"documents\""), "a Postgres record names no engine and holds no documents");
    }

    #[test]
    fn a_postgres_record_is_read_as_release_0_3_0_read_it() {
        // Plan 3.1: a shape that release 0.3.0's typed record would not take makes the record
        // unreadable, with 0.3.0's error; one it would take is written again as 0.3.0 wrote it
        // (fields it fills in by default included, unknown ones dropped).
        let change = sample("00000000-0000-4000-8000-0000000000c2", Status::Pending, "2026-12-18T00:00:00.000Z");
        let mut value = serde_json::to_value(&change).unwrap();
        value["shape"] = serde_json::json!({ "tableOid": "1", "columns": [], "primaryKey": [], "triggers": [], "rowSecurity": false, "rules": [], "later": 1 });
        let text = serde_json::to_string(&value).unwrap();
        let loaded = parse_change(&text).unwrap();
        let saved: serde_json::Value = serde_json::from_str(&record_text(&loaded).unwrap()).unwrap();
        assert_eq!(saved["shape"], serde_json::to_value(&loaded.shape).unwrap());
        assert_eq!(saved["shape"]["foreignKeys"], serde_json::json!([]), "filled in as 0.3.0 does");
        assert!(saved["shape"].get("later").is_none(), "dropped as 0.3.0 does");
        assert_eq!(record_text(&loaded).unwrap(), record_text(&parse_change(&record_text(&loaded).unwrap()).unwrap()).unwrap());
        value["shape"] = serde_json::json!({ "columns": [] });
        let broken = serde_json::to_string_pretty(&value).unwrap();
        let e = parse_change(&broken).unwrap_err().to_string();
        assert!(e.starts_with("missing field `tableOid` at line "), "{e}");
        value["shape"] = serde_json::Value::Null;
        let e = parse_change(&serde_json::to_string(&value).unwrap()).unwrap_err().to_string();
        assert!(e.starts_with("invalid type: null, expected struct TableShape"), "{e}");
    }

    #[test]
    fn formats_other_than_rows_are_read_by_their_rules() {
        // Plan 3.1 and REF-8: format 1 needs rows, columns and primaryKey, as before; any other
        // format is never read by this build: format 2 (documents) because it has no document
        // support (audit R1-5, R1-6), any other number because a newer version or none wrote it.
        // Each is listed, and shown as unreadable.
        let change = sample("00000000-0000-4000-8000-0000000000c3", Status::Pending, "2026-12-18T00:00:00.000Z");
        let value = serde_json::to_value(&change).unwrap();
        let without = |field: &str, mut v: serde_json::Value| {
            v.as_object_mut().unwrap().remove(field);
            serde_json::to_string(&v).unwrap()
        };
        assert!(parse_change(&without("rows", value.clone())).unwrap_err().to_string().starts_with("missing field `rows`"));
        let mut newer = value.clone();
        newer["format"] = serde_json::json!(3);
        assert_eq!(parse_change(&serde_json::to_string(&newer).unwrap()).unwrap_err().to_string(), "it is a record of format 3, made by a newer version of Chopmark, which this version cannot read");
        let mut documents = value.clone();
        documents["format"] = serde_json::json!(2);
        documents["engine"] = serde_json::json!("mongodb");
        documents["documents"] = serde_json::json!([{ "id": "1" }, { "id": "2" }]);
        documents["shape"] = serde_json::json!({ "options": {} });
        let text = without("primaryKey", serde_json::from_str(&without("columns", serde_json::from_str(&without("rows", documents.clone())).unwrap())).unwrap());
        assert_eq!(
            parse_change(&text).unwrap_err().to_string(),
            "it is a record of documents (format 2), which this build of Chopmark cannot read; it is kept as it is"
        );
        let mut as_format_2 = change.clone();
        as_format_2.format = 2;
        assert!(record_text(&as_format_2).unwrap_err().contains("does not write a record of format 2"), "nor written");
        // The index counts the documents, and lists both to be shown as unreadable.
        let dir = temp_dir();
        std::fs::create_dir_all(changes_dir(&dir)).unwrap();
        let documents_id = change.id.clone();
        std::fs::write(changes_dir(&dir).join(format!("{documents_id}.json")), &text).unwrap();
        let newer_id = "00000000-0000-4000-8000-0000000000c4";
        newer["id"] = serde_json::json!(newer_id);
        std::fs::write(changes_dir(&dir).join(format!("{newer_id}.json")), serde_json::to_string(&newer).unwrap()).unwrap();
        let store = ChangeStore::new(&dir).unwrap();
        assert_eq!(store.summary(&documents_id).map(|s| (s.row_count, s.readable)), Some((2, false)));
        assert!(store.get(&documents_id).unwrap_err().contains("cannot read"), "unreadable");
        assert_eq!(store.summary(newer_id).map(|s| s.readable), Some(false), "listed");
        assert!(store.get(newer_id).unwrap_err().contains("made by a newer version of Chopmark"), "and unreadable");
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A record's JSON with some fields set (`Value::Null` removes one).
    fn record_with(change: &Change, fields: &[(&str, serde_json::Value)]) -> String {
        let mut v = serde_json::to_value(change).unwrap();
        for (k, x) in fields {
            if x.is_null() {
                v.as_object_mut().unwrap().remove(*k);
            } else {
                v[*k] = x.clone();
            }
        }
        serde_json::to_string_pretty(&v).unwrap()
    }

    #[test]
    fn r1_2_a_record_whose_format_engine_and_content_do_not_fit_is_unreadable() {
        // Audit R1-2: format 2 is the documents family's; a record of a rows engine in that
        // format, or a rows record holding documents or naming a documents engine, is refused
        // when read, never handed to an engine as a change of no rows.
        let change = sample("00000000-0000-4000-8000-0000000000d1", Status::Pending, "2026-12-18T00:00:00.000Z");
        let documents = serde_json::json!([{ "id": "1" }, { "id": "2" }, { "id": "3" }]);
        let null = serde_json::Value::Null;
        for engine in ["postgresql", "mysql"] {
            let text = record_with(&change, &[("format", 2.into()), ("engine", engine.into()), ("documents", documents.clone()), ("rows", null.clone()), ("columns", null.clone()), ("primaryKey", null.clone())]);
            let e = parse_change(&text).err().map(|e| e.to_string());
            assert!(e.as_deref().is_some_and(|e| e.contains("format 2") && e.contains(engine)), "format 2 naming {engine}: {e:?}");
        }
        let e = parse_change(&record_with(&change, &[("documents", documents.clone())])).err().map(|e| e.to_string());
        assert!(e.as_deref().is_some_and(|e| e.contains("documents")), "a rows record holding documents: {e:?}");
        let e = parse_change(&record_with(&change, &[("engine", "mongodb".into())])).err().map(|e| e.to_string());
        assert!(e.as_deref().is_some_and(|e| e.contains("mongodb")), "a rows record naming a documents engine: {e:?}");
        // A rows record of a rows engine still loads.
        assert!(parse_change(&record_with(&change, &[("engine", "mysql".into())])).is_ok());
    }

    #[test]
    fn r1_5_r1_6_a_document_record_is_listed_unread_and_never_written_again() {
        // Audit R1-5 and R1-6: this build has no document support, so a format 2 record is
        // listed with the reason it cannot be read, is never taken by recovery or at start-up,
        // and its file keeps its bytes.
        let change = sample("00000000-0000-4000-8000-0000000000d2", Status::Unknown, "2026-12-18T00:00:00.000Z");
        let null = serde_json::Value::Null;
        let text = record_with(
            &change,
            &[
                ("format", 2.into()),
                ("engine", "mongodb".into()),
                ("documents", serde_json::json!([{ "id": "1", "after": "AAAA" }])),
                ("shape", serde_json::json!({ "z": 1, "a": 2 })),
                ("rows", null.clone()),
                ("columns", null.clone()),
                ("primaryKey", null),
            ],
        );
        let dir = temp_dir();
        std::fs::create_dir_all(changes_dir(&dir)).unwrap();
        let path = changes_dir(&dir).join(format!("{}.json", change.id));
        std::fs::write(&path, &text).unwrap();
        let store = ChangeStore::new(&dir).unwrap();
        assert!(store.summary(&change.id).is_some(), "listed");
        let e = store.get(&change.id).err().unwrap_or_default();
        assert!(e.contains("documents") && e.contains("cannot read"), "with its reason: {e}");
        assert!(store.with_status(Status::Unknown).unwrap().is_empty(), "not taken by recovery");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), text, "its bytes");
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn r1_7_format_0_is_not_called_newer() {
        // Audit R1-7: a format below 1 is one this version does not know, not a newer one's.
        let change = sample("00000000-0000-4000-8000-0000000000d3", Status::Pending, "2026-12-18T00:00:00.000Z");
        let e = parse_change(&record_with(&change, &[("format", 0.into())])).err().map(|e| e.to_string()).unwrap_or_default();
        assert!(!e.contains("newer"), "{e}");
        assert!(e.contains("format 0") && e.contains("does not know"), "{e}");
    }

    #[test]
    fn r1_9_a_newer_record_without_rows_is_listed_as_unreadable() {
        // Audit R1-9 and plan 3.1: a record of a format this version does not read is listed
        // and shown as unreadable, rows or no rows; a format 1 record without rows is still
        // skipped, as release 0.3.0 skipped it.
        let change = sample("00000000-0000-4000-8000-0000000000d4", Status::Pending, "2026-12-18T00:00:00.000Z");
        let dir = temp_dir();
        std::fs::create_dir_all(changes_dir(&dir)).unwrap();
        let newer = record_with(&change, &[("format", 3.into()), ("rows", serde_json::Value::Null)]);
        std::fs::write(changes_dir(&dir).join(format!("{}.json", change.id)), &newer).unwrap();
        let old_id = "00000000-0000-4000-8000-0000000000d5";
        let mut old = change.clone();
        old.id = old_id.into();
        std::fs::write(changes_dir(&dir).join(format!("{old_id}.json")), record_with(&old, &[("rows", serde_json::Value::Null)])).unwrap();
        let store = ChangeStore::new(&dir).unwrap();
        assert!(store.summary(&change.id).is_some(), "the newer record is listed");
        assert!(store.get(&change.id).unwrap_err().contains("newer version"), "and unreadable");
        assert!(store.summary(old_id).is_none(), "a format 1 record without rows is skipped, as before");
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
