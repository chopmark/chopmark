// The change lifecycle: propose, approve or reject, apply, recover, undo.
//
//   pending  -> approved (a person approved) -> applied | stale | not applied | unknown
//   pending  -> rejected (a person rejected)
//   unknown  -> applied | not applied        (recovery, once it holds the change's lock)
//   approved -> unknown                      (Chopmark stopped while applying; at start-up)
//   approved -> applied | not applied        (recovery: no apply is working on it, and
//                                             its outcome was never saved)
//
// An unknown change Chopmark cannot decide from the database may be closed by a person (ruling
// R1 of the owner's decisions): its status stays unknown, the person's record is kept beside it
// (`Change::closed`), and recovery no longer reads it. Nothing reopens it.
//
// Section 15.1, finding 10: an outcome that could not be saved is kept in
// memory, saved again by every recovery round, and recovery also looks at
// approved records that no apply holds. Finding 13: changes waiting for
// review are limited in number and bytes, and so is the database work done
// for the agent at one time.

use crate::model::row_digests_of;
use crate::config::{Config, Limits};
use crate::engine::{AnyEngine, ApplyOutcome, Described, PreviewOptions, ReadAnswer, RecoveryOutcome, Work};
use crate::model::{Attempt, Authorisation, Change, Execution, HistoryEntry, Recovery, Status, TableName, can_transition, change_digest};
use crate::refusal::{Refusal, parse_reason};
use crate::store::ChangeStore;
use crate::util::now_iso;
use crate::view::{ChangeView, ProposalResult, StatusView, change_view, proposal_result, status_view};
use serde_json::Value;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// The most characters a person's message to the agent may hold (design section 24).
pub const MESSAGE_MAX_CHARS: usize = 500;
/// The row estimate gives up after this long, connecting included (design section 26.14, D4).
#[cfg(test)]
pub use crate::engine::ESTIMATE_TIMEOUT;

/// A person's message to the agent as it is kept: every run of line breaks (and of the
/// other characters that end a line) is one space, and white space at either end is
/// trimmed. None when nothing is left.
pub fn one_line_message(text: &str) -> Option<String> {
    let mut out = String::with_capacity(text.len());
    let mut in_break = false;
    for c in text.chars() {
        if matches!(c, '\r' | '\n' | '\u{0B}' | '\u{0C}' | '\u{85}' | '\u{2028}' | '\u{2029}') {
            if !in_break {
                out.push(' ');
            }
            in_break = true;
        } else {
            out.push(c);
            in_break = false;
        }
    }
    let trimmed = out.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

pub const PASSPHRASE_NOTE: &str = "Unsigned. Approved with the passphrase, the weaker mode: it shows that someone who knew the passphrase approved this digest; it does not prove who, and it does not show that the change committed.";

/// What can go wrong when a person decides.
#[derive(Debug)]
pub enum Decision {
    NotFound,
    Conflict(String),
    Failed(String),
    /// The change was decided (the status), but saving that failed; it is kept and saved later.
    Unrecorded {
        status: Status,
        error: String,
    },
    /// Nothing was decided: serve knows that deciding is off (ruling U2 of the page states). No
    /// attempt was made, nothing of the change was saved, and it is still waiting.
    Off(DecidingOff),
}

/// Why deciding is off, as serve last found it (ruling U2 of the page states): the last health
/// check, made as the writer, failed (rulings X1 and Y1). Approving waits, on every engine; a
/// rejection, which needs no database, is taken in as at any other time (ruling R2 of the owner's
/// decisions), and so is a person's close of a change Chopmark cannot decide (ruling R1). The
/// reader alone never turns deciding off.
#[derive(Clone, Debug, PartialEq)]
pub enum DecidingOff {
    /// The database did not answer the writer, or refused its login.
    NotReachable,
    /// The database answered, and serve refuses its sessions until it is started again (ruling
    /// F1 of round P3).
    Refused,
}

/// Saves of an outcome are tried this many times, with these pauses, before it is left to recovery.
const SAVE_PAUSES_MS: [u64; 4] = [100, 300, 700, 1500];

pub struct ChangeService {
    pub config: Config,
    pub limits: Limits,
    pub store: ChangeStore,
    pub base_url: String,
    /// The database engine: everything the service asks of the database goes through it.
    engine: AnyEngine,
    locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// Database work for the agent at one time.
    agent_work: std::sync::Arc<tokio::sync::Semaphore>,
    /// Taken while a new change is checked against the pending limits and saved.
    creating: Mutex<()>,
    /// Outcomes decided but not yet saved, by change id.
    unsaved: Mutex<HashMap<String, Change>>,
    /// Unknown changes whose last recovery round took no verdict (Postgres, ruling G1), with what
    /// that round could not do, by change id. In memory only: nothing of it is saved.
    no_verdict: Mutex<HashMap<String, String>>,
    /// When insert previews took sequence numbers in the last hour, and how many (design
    /// section 23, A3: maxSequenceValuesPerHour).
    sequence_window: Mutex<std::collections::VecDeque<(Instant, u64)>>,
    /// The agent as the review app shows it: its name, when it was last heard from, and its
    /// last calls. In memory only; never used for a decision (design section 26.13).
    pub agent: crate::agent::AgentLog,
    /// Why deciding is off, from the last health check, or None (ruling U2 of the page states).
    /// Set by whoever checks the health (the web layer); read where a decision is taken in.
    deciding_off: Mutex<Option<DecidingOff>>,
}

/// The window of maxSequenceValuesPerHour.
const SEQUENCE_WINDOW: Duration = Duration::from_secs(3600);

/// Counts `n` more sequence numbers taken now, or says when there will be room (design
/// section 23, A3). `window` holds earlier takes, oldest first.
pub fn take_from_window(window: &mut std::collections::VecDeque<(Instant, u64)>, now: Instant, n: u64, limit: u64) -> Result<(), String> {
    while window.front().is_some_and(|(at, _)| now.duration_since(*at) >= SEQUENCE_WINDOW) {
        window.pop_front();
    }
    let taken: u64 = window.iter().fold(0u64, |sum, (_, k)| sum.saturating_add(*k));
    // A sum past the largest number counts as past the limit (design section 23.15, R8).
    if taken.checked_add(n).is_some_and(|total| total <= limit) {
        window.push_back((now, n));
        return Ok(());
    }
    if n > limit {
        return Err(format!(
            "This insert would leave a column fed by a sequence to the database in {n} rows, and previews may take at most {limit} sequence numbers an hour (maxSequenceValuesPerHour). Split it into smaller changes. Nothing was proposed."
        ));
    }
    // Room comes when enough of the oldest takes are an hour old.
    let mut freed: u64 = 0;
    let mut when = now;
    for (at, k) in window.iter() {
        freed = freed.saturating_add(*k);
        when = *at + SEQUENCE_WINDOW;
        if taken.saturating_sub(freed).saturating_add(n) <= limit {
            break;
        }
    }
    let minutes = when.saturating_duration_since(now).as_secs().div_ceil(60).max(1);
    Err(format!(
        "Insert previews have taken {taken} numbers from sequences in the last hour, and this one would take {n} more, past the limit of {limit} (maxSequenceValuesPerHour): Postgres does not give a sequence's numbers back when a preview rolls back. Try again in {minutes} minute{}. Nothing was proposed.",
        if minutes == 1 { "" } else { "s" }
    ))
}

/// Saves an outcome, trying again after each pause while saving fails. Returns
/// the last error when every try failed (design section 15.1, finding 10).
pub async fn save_with_retries(mut save: impl FnMut() -> Result<(), String>, pauses_ms: &[u64]) -> Result<(), String> {
    let mut last_error = String::new();
    for pause in pauses_ms.iter().map(|ms| Some(*ms)).chain([None]) {
        match save() {
            Ok(()) => return Ok(()),
            Err(e) => last_error = e,
        }
        if let Some(ms) = pause {
            tokio::time::sleep(Duration::from_millis(ms)).await;
        }
    }
    Err(last_error)
}

/// Whether the record holds as many rows read back as it has rows: an undo needs that proof.
fn holds_applied_rows(change: &Change) -> bool {
    matches!(&change.applied_rows, Some(rows) if rows.len() == change.rows.len())
}

impl ChangeService {
    /// `engine`: opened from this configuration, and checked at serve start.
    pub fn new(config: Config, limits: Limits, dir: &Path, base_url: String, engine: AnyEngine) -> Result<ChangeService, String> {
        let work = limits.max_concurrent_database_work.clamp(1, 1024) as usize;
        Ok(ChangeService {
            store: ChangeStore::new(dir)?,
            config,
            limits,
            base_url,
            engine,
            locks: Mutex::new(HashMap::new()),
            agent_work: std::sync::Arc::new(tokio::sync::Semaphore::new(work)),
            creating: Mutex::new(()),
            unsaved: Mutex::new(HashMap::new()),
            no_verdict: Mutex::new(HashMap::new()),
            sequence_window: Mutex::new(std::collections::VecDeque::new()),
            agent: crate::agent::AgentLog::new(crate::util::now_ms()),
            deciding_off: Mutex::new(None),
        })
    }

    /// What the last health check found (ruling U2 of the page states): None when the database
    /// answered and serve accepts its sessions, else why deciding is off until the next check.
    pub fn set_deciding_off(&self, off: Option<DecidingOff>) {
        *self.deciding_off.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = off;
    }

    /// Why deciding is off, as serve last found it, or None.
    pub fn deciding_off(&self) -> Option<DecidingOff> {
        self.deciding_off.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone()
    }

    /// A permit for one piece of database work for the agent, or a plain refusal when all are taken.
    /// Owned, so that work stopped early can hold it until its statement is cancelled (design section 22.4).
    fn agent_permit(&self) -> Result<tokio::sync::OwnedSemaphorePermit, Refusal> {
        self.agent_work.clone().try_acquire_owned().map_err(|_| {
            Refusal(format!(
                "Chopmark is already doing {} things in the database for the agent, the most it does at once. Try again when one has finished.",
                self.limits.max_concurrent_database_work
            ))
        })
    }

    /// Refuses before any database work when as many changes, or as many bytes
    /// of them, as allowed are waiting already (design section 16.1, "Limits").
    fn room_for_one_more(&self) -> Result<(), Refusal> {
        let (count, bytes) = self.store.pending();
        if count as u64 >= self.limits.max_pending_changes {
            return Err(Refusal(format!(
                "{count} changes are waiting for review, the most Chopmark keeps. A person must approve or reject one before the agent proposes another."
            )));
        }
        if bytes >= self.limits.max_pending_bytes {
            return Err(Refusal(format!(
                "The changes waiting for review already hold {bytes} bytes, as much as Chopmark keeps (the limit is {} bytes); nothing was previewed. A person must approve or reject some first.",
                self.limits.max_pending_bytes
            )));
        }
        Ok(())
    }

    /// The engine itself, for a test to read what the test adapter was asked.
    #[cfg(test)]
    pub fn engine_for_tests(&self) -> &AnyEngine {
        &self.engine
    }

    /// The id of this install's engine. Tests only, since ruling P1-1: the MCP layer no longer
    /// asks which engine it serves.
    #[cfg(test)]
    pub fn engine_id(&self) -> &'static str {
        self.engine.id()
    }

    /// What the Database page says of the marker table's seal column (ruling P2-2), and when the
    /// engine last looked, or None.
    pub fn marker_note(&self) -> Option<(&'static str, i64)> {
        self.engine.marker_note()
    }

    /// The words of this install's engine, for what the pages and the agent are told.
    pub fn words(&self) -> &'static crate::engine::words::Words {
        crate::engine::words::words_for(self.config.engine.as_deref())
    }

    /// The data directory, for tests.
    #[cfg(test)]
    fn store_dir(&self) -> std::path::PathBuf {
        self.store.dir().to_path_buf()
    }

    pub fn review_url(&self, id: &str) -> String {
        format!("{}/changes/{id}", self.base_url)
    }

    pub fn view(&self, change: &Change) -> ChangeView {
        let mut view = change_view(change, self.review_url(&change.id));
        // The digest is computed again when a record is loaded to be shown or answered for (ruling
        // R6-DIGEST-1). Recovery, a rejection, a close and a dismissal do not ask: they write
        // nothing to a table.
        let edited = change.edited();
        // While a change waits, the earlier rules come first (ruling R7-EARLIER-1); once it is decided,
        // a mark of them hides no edit (ruling R8-MARK-1).
        let called_changed = change.called_changed();
        self.store.note_edited(&change.id, called_changed, change.earlier_marks().is_some());
        view.earlier_rules = change.earlier_rules().map(|why| format!("{}.", crate::engine::capitalise(&why)));
        // What `propose_undo` refuses for the record alone is not offered on the receipt.
        view.undo_refused = edited || view.earlier_rules.is_some() || !holds_applied_rows(change);
        view.record_changed = called_changed.then_some(if change.status == Status::Pending { crate::view::RECORD_CHANGED_PENDING } else { crate::view::RECORD_CHANGED });
        // An unknown change whose last recovery round could not ask the database (ruling G1): its
        // reason says so while that lasts; its record is unchanged. Not once a person closed it
        // (ruling R1): recovery no longer reads it.
        // Ruling R27 of the owner's decisions (audit A16-1): nor for a change Chopmark could not
        // decide, which stays so, with what Chopmark found, while the database cannot be reached.
        if view.status == Status::Unknown
            && change.closed.is_none()
            && !crate::engine::words::cannot_decide(change.engine.as_deref(), change.status_reason.as_deref())
            && let Some(said) = self.no_verdict.lock().unwrap_or_else(|e| e.into_inner()).get(&change.id)
        {
            view.status_reason = Some(format!("Unknown. {said}"));
        }
        view
    }

    /// About how many rows the table holds, as the database estimates it, for the page
    /// (design sections 26.12 and 26.14). The read counts against the agent's limit of
    /// database work: it takes one of the agent's permits, and is skipped when none is free.
    /// The engine reads it within ESTIMATE_TIMEOUT, connecting included. It decides nothing.
    async fn size_estimate(&self, table: &TableName) -> Option<i64> {
        let permit = self.agent_work.clone().try_acquire_owned().ok()?;
        self.engine.size_estimate(table, permit).await
    }

    /// Whether the database answers the writer, within `timeout` (design section 26.12; rulings X1
    /// and Y1 of the page states). The time it took, or why not. Read only; the web layer bounds
    /// how often it runs. What it finds is what turns deciding off.
    pub async fn ping(&self, timeout: Duration) -> Result<Duration, crate::engine::PingFailed> {
        self.engine.ping(timeout).await
    }

    /// Whether the reader can log in, within `timeout` (rulings X2 and Y1 of the page states):
    /// for the page only. It never turns deciding off.
    pub async fn reader_can_log_in(&self, timeout: Duration) -> Option<bool> {
        self.engine.reader_can_log_in(timeout).await
    }

    /// Takes a change that was not applied out of the Inbox; History keeps it (design section
    /// 26.12). It writes nothing to the database and changes no status: it marks the record.
    pub async fn dismiss(&self, id: &str) -> Result<Change, Decision> {
        // An id with no record leaves nothing behind: no per-change lock is made for it
        // (design section 26.14, A4). Only a stale or not applied change can be dismissed, and
        // neither status changes again, so reading it first decides nothing.
        if self.store.get(id).map_err(Decision::Failed)?.is_none() {
            return Err(Decision::NotFound);
        }
        let lock = self.lock_for(id);
        let _guard = lock.lock().await;
        let Some(mut change) = self.store.get(id).map_err(Decision::Failed)? else { return Err(Decision::NotFound) };
        if !matches!(change.status, Status::Stale | Status::NotApplied) {
            return Err(Decision::Conflict(format!("This change is {}. Only a change that was not applied can be dismissed.", change.status.as_str())));
        }
        if change.dismissed_at.is_none() {
            change.dismissed_at = Some(now_iso());
            self.store.save(&change).map_err(Decision::Failed)?;
        }
        Ok(change)
    }

    /// One step for a change at a time within this process.
    fn lock_for(&self, id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.locks.lock().expect("lock map");
        locks.entry(id.to_string()).or_default().clone()
    }

    /// Removes decided changes older than the retention period, and their per-change
    /// locks (design section 20, item 6). Returns how many were removed.
    pub fn sweep(&self, retention_days: u64, now_ms: i64) -> Result<usize, String> {
        let removed = self.store.sweep(retention_days, now_ms)?;
        prune_locks(&mut self.locks.lock().expect("lock map"), &removed);
        Ok(removed.len())
    }

    fn set_status(&self, change: &mut Change, status: Status, reason: Option<String>) -> Result<(), String> {
        if !can_transition(change.status, status) {
            return Err(format!("Chopmark refused to move change {} from {} to {}.", change.id, change.status.as_str(), status.as_str()));
        }
        let at = now_iso();
        change.status = status;
        change.status_reason = reason.clone();
        change.updated_at = at.clone();
        change.history.push(HistoryEntry { at, status, note: reason });
        self.store.save(change)?;
        if status.is_final() {
            self.engine.forget_proposed(&change.id);
        }
        Ok(())
    }

    // ---- agent tools ------------------------------------------------------

    pub async fn describe(&self) -> Result<Described, Refusal> {
        let permit = self.agent_permit()?;
        self.engine.describe(Work { limits: &self.limits, permit: Some(permit) }, false).await
    }

    /// What describe gives the agent, for the review app's Database page (design section
    /// 26.13): the same catalog reads, as the reader role, without taking one of the agent's
    /// permits. The web layer runs it for an unlocked session only, at most once in 30
    /// seconds, never two at once. The page stops waiting after a few seconds by dropping
    /// this read; its statement is then cancelled in the database (fix round 1, audit A10).
    pub async fn describe_for_page(&self) -> Result<Described, Refusal> {
        self.engine.describe(Work { limits: &self.limits, permit: None }, true).await
    }

    /// One read. What the roles can reach is asked again first when the last
    /// check is older than privilegeCheckIntervalMs (design section 16.1).
    /// `args`: the tool's arguments as the agent sent them.
    pub async fn read(&self, args: &Value) -> Result<ReadAnswer, Refusal> {
        let permit = self.agent_permit()?;
        self.engine.read(Work { limits: &self.limits, permit: Some(permit) }, args).await
    }

    fn take_sequence_values(&self, n: u64) -> Result<(), String> {
        take_from_window(&mut self.sequence_window.lock().expect("sequence window"), Instant::now(), n, self.limits.max_sequence_values_per_hour)
    }

    fn create(&self, mut change: Change) -> Result<Change, Refusal> {
        // What the engine returned is checked, not trusted (audit point 6, item 4): its own
        // engine id, the format of its family, and a record the store reads back as it is.
        if change.engine_id() != self.engine.id() {
            return Err(Refusal(format!(
                "Chopmark could not keep this preview: the engine returned a change of the engine {} where this install's is {}. Nothing was proposed.",
                crate::refusal::json_string(change.engine_id()),
                crate::refusal::json_string(self.engine.id())
            )));
        }
        let format = match self.engine.family() {
            crate::engine::Family::Rows => 1,
            crate::engine::Family::Documents => 2,
        };
        if change.format != format {
            return Err(Refusal(format!(
                "Chopmark could not keep this preview: the engine returned a record of format {} where its changes are of format {format}. Nothing was proposed.",
                change.format
            )));
        }
        change.digest = change_digest(&change);
        change.status = Status::Pending;
        change.status_reason = Some("Waiting for a person to review it.".into());
        change.history = vec![HistoryEntry { at: change.created_at.clone(), status: Status::Pending, note: Some("proposed".into()) }];
        change.updated_at = change.created_at.clone();
        // The limits are checked again here, with the record's size, under one lock.
        let _creating = self.creating.lock().expect("creating");
        self.room_for_one_more()?;
        crate::store::reads_back(&change).map_err(|why| Refusal(format!("Chopmark could not keep this preview: {why}. Nothing was proposed.")))?;
        let bytes = crate::store::record_bytes(&change).map_err(Refusal)?;
        let (_, pending_bytes) = self.store.pending();
        if pending_bytes + bytes > self.limits.max_pending_bytes {
            return Err(Refusal(format!(
                "The changes waiting for review would hold {} bytes with this one ({bytes} bytes), more than the limit of {} bytes. A person must approve or reject some first, or the agent can split this change.",
                pending_bytes + bytes,
                self.limits.max_pending_bytes
            )));
        }
        self.store.save(&change).map_err(Refusal)?;
        Ok(change)
    }

    /// `agent_name`: the name the agent's client gave itself, kept on the record for the
    /// review app to show (design section 26.13). Outside the digest; never used for a decision.
    pub async fn propose(&self, args: &Value, agent_name: Option<String>) -> Result<ProposalResult, Refusal> {
        let input = self.engine.parse_proposal(args, &self.limits)?;
        self.room_for_one_more()?;
        let permit = self.agent_permit()?;
        let take = |n: u64| self.take_sequence_values(n);
        let content = self.engine.preview(Work { limits: &self.limits, permit: Some(permit) }, input, PreviewOptions::change(), &take).await?;
        let mut content = content;
        content.table_rows_estimate = self.size_estimate(&content.table).await;
        content.agent_name = agent_name;
        // Digesting, checking and saving a large record: off the runtime's threads, a few at a
        // time (ruling G2).
        crate::util::agent_heavy(|| {
            let change = self.create(content)?;
            Ok(proposal_result(&change, self.view(&change)))
        })
        .await
    }

    pub async fn propose_undo(&self, id: Option<&Value>, reason: Option<&Value>, agent_name: Option<String>) -> Result<ProposalResult, Refusal> {
        let Some(Value::String(id)) = id else { return Err(Refusal("Give the change id.".into())) };
        // The same checks as propose (design section 17, finding 4).
        let text = parse_reason(reason)?;
        let original = self.store.get(id).map_err(Refusal)?.ok_or_else(|| Refusal("No such change.".into()))?;
        self.room_for_one_more()?;
        let permit = self.agent_permit()?;
        // Ruling R1 of the owner's decisions: a change Chopmark could not decide holds no proof
        // that it was written, whatever a person recorded of it.
        if original.status == Status::Unknown && original.closed.is_some() {
            return Err(Refusal(
                "Only an applied change can be undone. Chopmark has no proof that this change was written: it could not decide this from the database, and a person closed it. Nothing was proposed.".into(),
            ));
        }
        if original.status != Status::Applied {
            return Err(Refusal(format!("Only an applied change can be undone; this one is {}.", original.status.as_str())));
        }
        // Ruling R7-EARLIER-1: before the digest, which such a build computed over other fields.
        if let Some(held) = original.earlier_marks() {
            return Err(Refusal(format!(
                "Chopmark does not undo this change: it was previewed by an earlier version of Chopmark under rules that are {}: {held}. Nothing was proposed.",
                crate::model::NOT_IN_THIS_RELEASE
            )));
        }
        // Rulings R6-DIGEST-1 and R7-UNDO-1: the values an undo would write back, and those it
        // expects to find, come from the images the digest covers; appliedRows must say the same.
        if original.edited() {
            return Err(Refusal(
                "Chopmark does not undo this change: its record was changed after it was made, so the values it holds may not be the ones that were there before. Nothing was proposed.".into(),
            ));
        }
        if !holds_applied_rows(&original) {
            return Err(Refusal("Chopmark does not hold the rows as this change wrote them, so it cannot check that they are still true.".into()));
        }
        // The opposite action, built by the engine from the record (design section 23, D7).
        let (input, options) = self.engine.undo_proposal(&original, text)?;
        let take = |n: u64| self.take_sequence_values(n);
        let content = self.engine.preview(Work { limits: &self.limits, permit: Some(permit) }, input, options, &take).await?;
        let mut content = content;
        content.table_rows_estimate = self.size_estimate(&content.table).await;
        content.agent_name = agent_name;
        // Digesting, checking and saving a large record: off the runtime's threads, a few at a
        // time (ruling G2).
        crate::util::agent_heavy(|| {
            let change = self.create(content)?;
            Ok(proposal_result(&change, self.view(&change)))
        })
        .await
    }

    /// The bytes of a change's record, from the index, without reading it; None when there is no
    /// such change.
    pub fn record_bytes(&self, id: Option<&Value>) -> Option<u64> {
        let Some(Value::String(id)) = id else { return None };
        self.store.summary(id).map(|s| s.bytes)
    }

    pub fn status(&self, id: Option<&Value>) -> Result<StatusView, Refusal> {
        let Some(Value::String(id)) = id else { return Err(Refusal("Give the change id.".into())) };
        let change = self.store.get(id).map_err(Refusal)?.ok_or_else(|| Refusal("No such change.".into()))?;
        Ok(status_view(self.view(&change)))
    }

    // ---- the person -------------------------------------------------------

    fn pending_with_digest(&self, id: &str, digest: &str, verb: &str) -> Result<Change, Decision> {
        let change = self.store.get(id).map_err(Decision::Failed)?.ok_or(Decision::NotFound)?;
        if change.status != Status::Pending {
            return Err(Decision::Conflict(format!("This change is {}; only a pending change can be {verb}.", change.status.as_str())));
        }
        if digest != change.digest {
            return Err(Decision::Conflict("This page showed a different version of the change. Reload it and review again.".into()));
        }
        Ok(change)
    }

    /// Ruling U2 of the page states, the rule above the engines (V4): while serve knows that
    /// deciding is off, a decision is taken in as nothing: no attempt, no record of one, and the
    /// change stays waiting. Checked under the change's lock, after the change is read and found
    /// waiting (ruling X3: a change that no longer waits gets the answer that says what happened
    /// to it), before anything of it is saved. A database that fails during an attempt is the
    /// attempt's outcome, as before.
    fn deciding_on(&self) -> Result<(), Decision> {
        match self.deciding_off() {
            Some(off) => Err(Decision::Off(off)),
            None => Ok(()),
        }
    }

    /// Approves and applies. The caller has already checked the passphrase.
    pub async fn approve(&self, id: &str, digest: &str) -> Result<Change, Decision> {
        let lock = self.lock_for(id);
        let _guard = lock.lock().await;
        let mut change = self.pending_with_digest(id, digest, "approved")?;
        // Ruling R6-DIGEST-1: read once, checked, and applied as it was read. A rejection is taken
        // all the same: it writes nothing, and closes the change.
        if change.edited() {
            // Ruling R7-EARLIER-1: a mark of the earlier rules never lets an edited record through; it
            // only names the reason. One that fits its digest is taken, and ends stale, unwritten.
            return Err(Decision::Conflict(match change.earlier_rules() {
                Some(why) => format!("{}. Nothing was written.", crate::engine::capitalise(&why)),
                None => crate::view::RECORD_CHANGED_PENDING.into(),
            }));
        }
        self.deciding_on()?;
        let as_it_was = change.clone();
        change.authorisation = Some(Authorisation {
            change_id: change.id.clone(),
            digest: change.digest.clone(),
            database: change.database.label.clone(),
            approver: self.config.approver_label.clone(),
            method: "passphrase".into(),
            approved_at: now_iso(),
            note: PASSPHRASE_NOTE.into(),
        });
        // Saved with the approval: apply takes the key derived with the secret, and so must recovery.
        change.keyed_lock = true;
        self.set_status(&mut change, Status::Approved, Some("Approved; applying now.".into())).map_err(Decision::Failed)?;

        let snapshot = change.clone();
        let mut saved: Option<Attempt> = None;
        let store = &self.store;
        let mut save_attempt = |attempt: Attempt| {
            let mut with_attempt = snapshot.clone();
            with_attempt.attempt = Some(attempt.clone());
            store.save(&with_attempt)?;
            saved = Some(attempt);
            Ok(())
        };
        // What the engine holds for the change until its outcome is saved is let go on every way
        // out of this call (MySQL, ruling R4-3; nothing for any other engine).
        let _until_saved = UntilSaved { engine: &self.engine, id: change.id.clone() };
        let outcome = self.engine.apply(&snapshot, &self.config.approver_label, &mut save_attempt).await;
        // The engine did not get the change's lock, and sent no statement of the change: the
        // change is put back exactly as it was, pending (rulings R3-2, R4-3). Only MySQL gives it.
        if let ApplyOutcome::Busy(reason) = outcome {
            if saved.is_some() {
                return self.unknown_after_busy(change, reason, None).await;
            }
            return match save_with_retries(|| self.store.save(&as_it_was), &SAVE_PAUSES_MS).await {
                Ok(()) => Err(Decision::Conflict(format!("{reason} {BUSY_PENDING}"))),
                Err(e) => self.unknown_after_busy(change, reason, Some(e)).await,
            };
        }
        // An engine saves its attempt before it sends the commit (audit point 6, item 9): an
        // outcome learned from the commit reply without one is the engine's fault, and is not
        // taken. The change stays unknown, for recovery to settle from the marker.
        let outcome = match outcome {
            ApplyOutcome::Applied { execution, .. } if execution.learned_from == "commit reply" && saved.is_none() => ApplyOutcome::Unknown(
                "The engine said the change committed, but it did not save its attempt first, as it must before it commits. Chopmark does not take that outcome: the change stays unknown until recovery reads the marker."
                    .into(),
            ),
            other => other,
        };
        // Ruling R12 of the owner's decisions (audit M7), a backstop above the engine: on MySQL a
        // change is applied only from the server's OK to COMMIT that Chopmark itself received. The
        // MySQL engine gives no other "applied"; were it ever to, the change would not be taken as
        // applied.
        let outcome = no_mysql_applied_but_from_commit(change.engine.as_deref(), outcome);
        if saved.is_some() {
            change.attempt = saved;
        }
        let (status, reason) = match outcome {
            ApplyOutcome::Applied { execution, applied_rows } => {
                let note = if execution.learned_from == "commit reply" {
                    "Applied.".to_string()
                } else {
                    format!("Applied by an earlier attempt: the marker row for this change was already in {}. Nothing was written now.", crate::engine::words::words_for(change.engine.as_deref()).marker_place)
                };
                change.execution = Some(execution);
                change.applied_rows = applied_rows;
                (Status::Applied, note)
            }
            ApplyOutcome::Stale(reason, rows) => {
                // For the page only (design section 24.15, M2); the digest does not cover it.
                change.stale_rows = rows;
                (Status::Stale, reason)
            }
            ApplyOutcome::NotApplied(reason) => (Status::NotApplied, reason),
            ApplyOutcome::Unknown(reason) | ApplyOutcome::Busy(reason) => (Status::Unknown, reason),
        };
        self.decide_in_memory(&mut change, status, Some(reason)).map_err(Decision::Failed)?;
        // The outcome is saved, again and again for a while; if that keeps failing it is
        // kept, and every recovery round tries to save it.
        let last_error = match save_with_retries(|| self.store.save(&change), &SAVE_PAUSES_MS).await {
            Ok(()) => return Ok(change),
            Err(e) => e,
        };
        crate::term::Printer::err().error(&format!("Change {} is {}, but saving that failed ({last_error}); Chopmark keeps it and tries again.", change.id, status.as_str()));
        self.unsaved.lock().expect("unsaved").insert(change.id.clone(), change);
        Err(Decision::Unrecorded { status, error: last_error })
    }

    /// A busy apply whose change could not be put back: it is left to recovery, as unknown, and
    /// its reason says one thing, the true one (audit M6-17): what the engine read, then that the
    /// change could not be saved back as pending.
    async fn unknown_after_busy(&self, mut change: Change, reason: String, error: Option<String>) -> Result<Change, Decision> {
        let then = match error {
            Some(e) => format!("Then Chopmark could not save this change back as pending ({e}), so it is unknown here, and recovery will read whether it was applied."),
            None => "The engine had saved an attempt for it all the same, so it is unknown here, and recovery will read whether it was applied.".to_string(),
        };
        self.decide_in_memory(&mut change, Status::Unknown, Some(format!("{reason} {then}"))).map_err(Decision::Failed)?;
        save_with_retries(|| self.store.save(&change), &SAVE_PAUSES_MS).await.map_err(Decision::Failed)?;
        Ok(change)
    }

    /// Moves a change to a new status in memory, with its history entry; the caller saves it.
    fn decide_in_memory(&self, change: &mut Change, status: Status, reason: Option<String>) -> Result<(), String> {
        if !can_transition(change.status, status) {
            return Err(format!("Chopmark refused to move change {} from {} to {}.", change.id, change.status.as_str(), status.as_str()));
        }
        let at = now_iso();
        change.status = status;
        change.status_reason = reason.clone();
        change.updated_at = at.clone();
        change.history.push(HistoryEntry { at, status, note: reason });
        Ok(())
    }

    /// Rejects, with the person's message to the agent when there is one (design section
    /// 24). The caller has already checked the passphrase and the message's length. A rejection
    /// needs no database: it saves the record and nothing else, so it is taken in while deciding
    /// is off as at any other time (ruling R2 of the owner's decisions).
    pub async fn reject(&self, id: &str, digest: &str, message: Option<String>) -> Result<Change, Decision> {
        let lock = self.lock_for(id);
        let _guard = lock.lock().await;
        let mut change = self.pending_with_digest(id, digest, "rejected")?;
        change.reject_message = message;
        self.set_status(&mut change, Status::Rejected, Some("Rejected by a person. Nothing was written.".into())).map_err(Decision::Failed)?;
        Ok(change)
    }

    /// A person closes a change Chopmark cannot decide from the database (ruling R1 of the owner's
    /// decisions): "It was written", "It was not written" or "Dismiss". The caller has already
    /// checked the passphrase. Under the change's lock, the record is read again: only an unknown
    /// change whose reason says Chopmark cannot decide it, and that no person has closed, is
    /// taken; a change recovery settled meanwhile keeps recovery's answer. Chopmark's own status
    /// and reason stay as they are; what is added is the person's record and its time. Nothing is
    /// sent to the database, so it works while deciding is off. Nothing reopens it.
    pub async fn close(&self, id: &str, digest: &str, recorded: crate::model::Recorded) -> Result<Change, Decision> {
        // An id with no record leaves no lock behind (design section 26.14, A4).
        if self.store.get(id).map_err(Decision::Failed)?.is_none() {
            return Err(Decision::NotFound);
        }
        let lock = self.lock_for(id);
        let _guard = lock.lock().await;
        let mut change = self.store.get(id).map_err(Decision::Failed)?.ok_or(Decision::NotFound)?;
        if let Some(closed) = &change.closed {
            return Err(Decision::Conflict(format!("A person already closed this change: they recorded {}. It cannot be reopened.", closed_words(closed.recorded))));
        }
        if change.status != Status::Unknown || !crate::engine::words::cannot_decide(change.engine.as_deref(), change.status_reason.as_deref()) {
            // Ruling R27: while Chopmark cannot reach the database it is not finding anything out.
            let unreached = self.deciding_off().is_some() || self.no_verdict.lock().unwrap_or_else(|e| e.into_inner()).contains_key(id);
            let now = match change.status {
                Status::Unknown if unreached => "Chopmark could not reach the database just now to find out whether it was written".to_string(),
                Status::Unknown => "Chopmark is still finding out whether it was written".to_string(),
                other => format!("it is {}", other.as_str()),
            };
            return Err(Decision::Conflict(format!("Only a change Chopmark cannot decide can be closed, and {now}.")));
        }
        if digest != change.digest {
            return Err(Decision::Conflict("This page showed a different version of the change. Reload it and look again.".into()));
        }
        // An outcome kept in memory because saving it failed is newer than this record.
        if self.unsaved.lock().expect("unsaved").contains_key(id) {
            return Err(Decision::Conflict("Chopmark holds a newer outcome of this change that it has not saved yet. Reload it and look again.".into()));
        }
        let at = now_iso();
        change.closed = Some(crate::model::Closed { recorded, at: at.clone() });
        change.updated_at = at;
        self.store.save(&change).map_err(Decision::Failed)?;
        self.no_verdict.lock().unwrap_or_else(|e| e.into_inner()).remove(id);
        self.engine.forget_proposed(id);
        Ok(change)
    }

    // ---- recovery ---------------------------------------------------------

    /// At start-up: a change left "approved" was being applied when Chopmark stopped. Its outcome is unknown.
    pub fn mark_interrupted(&self) -> Result<usize, String> {
        let mut count = 0;
        for mut change in self.store.with_status(Status::Approved)? {
            // Ruling R34 of the owner's decisions: on MySQL a marker row never shows that a change
            // committed, so its words say what can happen; Postgres keeps its own.
            let reason = if change.engine.as_deref() == Some(crate::engine::MYSQL) {
                format!("Chopmark stopped while applying this change. {} {}", crate::engine::words::MYSQL_IF_NO_MARKER, crate::engine::words::MYSQL_IF_MARKER)
            } else {
                "Chopmark stopped while applying this change. Recovery will find out whether it committed.".to_string()
            };
            self.set_status(&mut change, Status::Unknown, Some(reason))?;
            count += 1;
        }
        Ok(count)
    }

    /// One recovery round: saves outcomes that could not be saved, resolves every
    /// change whose outcome is unknown, and every approved change that no apply
    /// is working on (its outcome was decided but never saved, and is not held).
    pub async fn recover_unknown(&self) -> Result<(), String> {
        let unsaved: Vec<Change> = self.unsaved.lock().expect("unsaved").values().cloned().collect();
        for change in unsaved {
            if self.store.save(&change).is_ok() {
                self.unsaved.lock().expect("unsaved").remove(&change.id);
            }
        }
        for candidate in self.store.with_status(Status::Approved)? {
            if self.unsaved.lock().expect("unsaved").contains_key(&candidate.id) {
                continue;
            }
            let lock = self.lock_for(&candidate.id);
            // An apply holds this lock from approval to its saved outcome: if it is taken, one is working.
            let Ok(_guard) = lock.try_lock() else { continue };
            let Some(change) = self.store.get(&candidate.id)? else { continue };
            if change.status != Status::Approved {
                continue;
            }
            if let Err(e) = self.resolve_caught(change).await {
                crate::term::Printer::err().error(&format!("Recovery of change {} failed: {e}", candidate.id));
            }
        }
        for candidate in self.store.with_status(Status::Unknown)? {
            // A change a person closed is not read again (ruling R1 of the owner's decisions).
            if candidate.closed.is_some() {
                continue;
            }
            let lock = self.lock_for(&candidate.id);
            let _guard = lock.lock().await;
            // Read again under the lock: a close that took the lock first stands.
            let Some(change) = self.store.get(&candidate.id)? else { continue };
            if change.status != Status::Unknown || change.closed.is_some() {
                continue;
            }
            if let Err(e) = self.resolve_caught(change).await {
                crate::term::Printer::err().error(&format!("Recovery of change {} failed: {e}", candidate.id));
            }
        }
        Ok(())
    }

    /// One change's recovery round, with a panic in it caught (audit P2A-9, ruling E8): it is
    /// logged through the filtered log line, the change stays as it was, and the round goes on
    /// with the other changes; the next round tries it again.
    async fn resolve_caught(&self, change: Change) -> Result<(), String> {
        let id = change.id.clone();
        match crate::util::CatchPanic(Box::pin(self.resolve(change))).await {
            Ok(result) => result,
            Err(said) => {
                crate::util::log_line(&format!(
                    "chopmark: recovery of change {} stopped on an internal error (a panic): {}",
                    crate::util::for_the_log(&id),
                    crate::util::for_the_log(&said)
                ));
                Ok(())
            }
        }
    }

    /// Whether the change's record on disk is no longer the one `change` was read from.
    fn changed_meanwhile(&self, change: &Change) -> bool {
        match self.store.get(&change.id) {
            Ok(Some(now)) => serde_json::to_value(&now).ok() != serde_json::to_value(change).ok(),
            _ => false,
        }
    }

    /// Decides an unknown or orphaned approved change from the marker, under the change's lock in the database.
    async fn resolve(&self, mut change: Change) -> Result<(), String> {
        let orphan = change.status == Status::Approved;
        {
            let _until_saved = UntilSaved { engine: &self.engine, id: change.id.clone() };
            let outcome = self.engine.recover(&change).await;
            // Ruling R12 of the owner's decisions, a backstop above the engine: recovery never makes
            // a MySQL change applied (it did not get the server's OK to COMMIT itself).
            let outcome = no_mysql_recovered_applied(change.engine.as_deref(), outcome);
            // No verdict (Postgres, ruling G1: Chopmark could not ask the database): nothing is
            // saved, the change's record stays as it is, and its sentence is shown while it lasts.
            if let RecoveryOutcome::NoVerdict(said) = &outcome {
                self.no_verdict.lock().unwrap_or_else(|e| e.into_inner()).insert(change.id.clone(), said.clone());
                return Ok(());
            }
            // A round that was not due (MySQL's pace: Later) read nothing, so the sentence of the
            // last round that could not reach the database still holds (ruling R27).
            if !matches!(outcome, RecoveryOutcome::Later) {
                self.no_verdict.lock().unwrap_or_else(|e| e.into_inner()).remove(&change.id);
            }
            // The record changed while this round read the database (by hand, or by another
            // program): the verdict rests on the record as it was when the round began, the
            // attempt's transaction id among it (ruling E1), so it is not taken, and nothing is
            // saved over the record as it is now. The next round reads it again.
            if !matches!(outcome, RecoveryOutcome::Later) && self.changed_meanwhile(&change) {
                return Ok(());
            }
            let at = now_iso();
            let result = match &outcome {
                RecoveryOutcome::Applied { .. } => "applied",
                RecoveryOutcome::NotApplied(_) => "not applied",
                RecoveryOutcome::Unknown(_) => "unknown",
                RecoveryOutcome::Later | RecoveryOutcome::NoVerdict(_) => return Ok(()),
            };
            change.recovery = Some(Recovery {
                attempts: change.recovery.as_ref().map(|r| r.attempts).unwrap_or(0) + 1,
                last_attempt_at: at.clone(),
                last_result: result.into(),
            });
            match outcome {
                RecoveryOutcome::Applied { transaction_id, transaction_time, note } => {
                    // Ruling R7-UNDO-2: never from the attempt's own record of the rows.
                    let read_back = change.learned_rows();
                    change.execution = Some(Execution {
                        outcome: "applied".into(),
                        transaction_id,
                        transaction_time,
                        row_digests: row_digests_of(&change, read_back.as_ref()),
                        learned_from: "recovery".into(),
                    });
                    change.applied_rows = read_back;
                    // MySQL (ruling E8): "lost" only where the apply said no reply came.
                    let how = if orphan {
                        "Its outcome was never saved"
                    } else if change.engine.as_deref() == Some(crate::engine::MYSQL) {
                        crate::engine::words::mysql_commit_said(&change.history, true)
                    } else {
                        "The reply to COMMIT was lost"
                    };
                    let found = crate::engine::words::words_for(change.engine.as_deref()).recovery_applied;
                    self.set_status(&mut change, Status::Applied, Some(format!("Applied. {how}; {found}.{note}")))?;
                }
                // MySQL (audit M6-14, ruling B1): "The reply was lost" only where an attempt on
                // record shows COMMIT was sent, and "no marker row" only where there was none
                // (with an attempt on record, "not applied" comes only from a missing marker row).
                RecoveryOutcome::NotApplied(reason) if change.engine.as_deref() == Some(crate::engine::MYSQL) && (orphan || change.attempt.is_none()) => {
                    let how = if orphan { "Its outcome was never saved; recovery" } else { "Recovery" };
                    self.set_status(&mut change, Status::NotApplied, Some(format!("Not applied. {how} took the change's lock in MySQL and read chopmark.applied and the change's rows: {reason}")))?;
                }
                RecoveryOutcome::NotApplied(reason) => {
                    let how = if orphan {
                        "Its outcome was never saved"
                    } else if change.engine.as_deref() == Some(crate::engine::MYSQL) {
                        crate::engine::words::mysql_commit_said(&change.history, false)
                    } else {
                        "The reply was lost"
                    };
                    let found = crate::engine::words::words_for(change.engine.as_deref()).recovery_not_applied;
                    self.set_status(&mut change, Status::NotApplied, Some(format!("Not applied. {how}; {found}. {reason}")))?;
                }
                RecoveryOutcome::Unknown(reason) if orphan => {
                    self.set_status(&mut change, Status::Unknown, Some(format!("Unknown. {reason}")))?;
                }
                RecoveryOutcome::Unknown(reason) => {
                    change.status_reason = Some(format!("Unknown. {reason}"));
                    change.updated_at = at;
                    self.store.save(&change)?;
                }
                RecoveryOutcome::Later | RecoveryOutcome::NoVerdict(_) => {}
            }
        }
        Ok(())
    }
}

/// Ruling R12 of the owner's decisions (audit M7): an apply's outcome as the service takes it for a
/// change of `engine`. On MySQL an "applied" that was not learned from the server's OK to COMMIT,
/// received by Chopmark itself in that apply, is taken as "cannot decide" (the engine never gives
/// one; this is a backstop). Every other outcome, and every outcome of another engine, as it is.
fn no_mysql_applied_but_from_commit(engine: Option<&str>, outcome: ApplyOutcome) -> ApplyOutcome {
    match outcome {
        ApplyOutcome::Applied { execution, .. } if engine == Some(crate::engine::MYSQL) && execution.learned_from != "commit reply" => {
            ApplyOutcome::Unknown(format!("Unknown. {}", crate::engine::words::MYSQL_NO_OUTCOME_FROM_MARKER))
        }
        other => other,
    }
}

/// The same for a recovery round: on MySQL recovery never gives "applied" (ruling R12); were it
/// ever to, the change stays "cannot decide".
fn no_mysql_recovered_applied(engine: Option<&str>, outcome: RecoveryOutcome) -> RecoveryOutcome {
    match outcome {
        RecoveryOutcome::Applied { .. } if engine == Some(crate::engine::MYSQL) => RecoveryOutcome::Unknown(crate::engine::words::MYSQL_NO_OUTCOME_FROM_MARKER.into()),
        other => other,
    }
}

/// "that it was written", "that it was not written", "no outcome": what a person recorded, for a
/// sentence (ruling R1 of the owner's decisions).
pub fn closed_words(recorded: crate::model::Recorded) -> &'static str {
    match recorded {
        crate::model::Recorded::Written => "that it was written",
        crate::model::Recorded::NotWritten => "that it was not written",
        crate::model::Recorded::Dismissed => "no outcome",
    }
}

/// What a person is told after an apply that did not get the change's lock, once the change is
/// back as it was (rulings R3-2, R4-3). Only MySQL gives such an outcome.
const BUSY_PENDING: &str = "The change is still pending here; look at it again before you approve it again.";

/// Lets the engine go of what it holds for a change until the change's outcome is saved (MySQL:
/// the connection with the change's named lock, ruling R4-3), on every way out of the call that
/// saves it: dropped after the save, or when the call gives up. Nothing for any other engine.
struct UntilSaved<'a> {
    engine: &'a AnyEngine,
    id: String,
}

impl Drop for UntilSaved<'_> {
    fn drop(&mut self) {
        self.engine.outcome_saved(&self.id);
    }
}

/// Drops the locks of swept changes. A lock someone holds is kept: it is let go with them.
fn prune_locks(locks: &mut HashMap<String, Arc<tokio::sync::Mutex<()>>>, removed: &[String]) {
    for id in removed {
        if locks.get(id).is_some_and(|lock| Arc::strong_count(lock) == 1) {
            locks.remove(id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn an_outcome_is_saved_again_after_each_pause_until_it_is_saved() {
        // Design section 16.1, "Small": the retry of finding 10 gets a unit test.
        let mut tries = 0;
        let started = tokio::time::Instant::now();
        let saved = save_with_retries(
            || {
                tries += 1;
                if tries < 3 { Err(format!("disk full ({tries})")) } else { Ok(()) }
            },
            &SAVE_PAUSES_MS,
        )
        .await;
        assert_eq!(saved, Ok(()));
        assert_eq!(tries, 3);
        assert_eq!(started.elapsed(), Duration::from_millis(100 + 300), "it paused 0.1 s, then 0.3 s");
    }

    #[tokio::test(start_paused = true)]
    async fn when_every_try_fails_the_last_error_is_returned_after_all_the_pauses() {
        let mut tries = 0;
        let started = tokio::time::Instant::now();
        let saved = save_with_retries(
            || {
                tries += 1;
                Err(format!("disk full ({tries})"))
            },
            &SAVE_PAUSES_MS,
        )
        .await;
        assert_eq!(saved, Err("disk full (5)".to_string()));
        assert_eq!(tries, 5, "once, then once after each of the four pauses");
        assert_eq!(started.elapsed(), Duration::from_millis(100 + 300 + 700 + 1500));
    }

    #[test]
    fn previews_take_at_most_the_hourly_sequence_numbers_and_say_when_there_is_room() {
        // Design section 23, A3: maxSequenceValuesPerHour, counted when a preview starts.
        let mut window = std::collections::VecDeque::new();
        let start = Instant::now();
        assert_eq!(take_from_window(&mut window, start, 3, 5), Ok(()));
        assert_eq!(take_from_window(&mut window, start + Duration::from_secs(600), 2, 5), Ok(()));
        let full = take_from_window(&mut window, start + Duration::from_secs(1200), 1, 5).unwrap_err();
        assert!(full.starts_with("Insert previews have taken 5 numbers from sequences in the last hour, and this one would take 1 more, past the limit of 5"), "{full}");
        assert!(full.contains("Try again in 40 minutes."), "the first three are an hour old 40 minutes from now: {full}");
        let too_many = take_from_window(&mut window, start + Duration::from_secs(1200), 6, 5).unwrap_err();
        assert!(too_many.contains("Split it into smaller changes"), "{too_many}");
        // An hour after the first take, its numbers no longer count.
        assert_eq!(take_from_window(&mut window, start + Duration::from_secs(3600), 3, 5), Ok(()));
        assert_eq!(window.len(), 2);
        // A limit near the largest number does not overflow (design section 23.15, R8).
        let mut huge = std::collections::VecDeque::new();
        assert_eq!(take_from_window(&mut huge, start, u64::MAX, u64::MAX), Ok(()));
        assert!(take_from_window(&mut huge, start, 5, u64::MAX).is_err());
    }

    #[test]
    fn a_message_to_the_agent_is_kept_on_one_line() {
        // Design section 24.5: each run of line breaks is one space; white space at the ends goes.
        assert_eq!(one_line_message("Not this one.\r\nThe plan stays\n\nfree until March."), Some("Not this one. The plan stays free until March.".into()));
        assert_eq!(one_line_message("a\u{2028}b\u{85}c\u{0B}\u{0C}d"), Some("a b c d".into()));
        assert_eq!(one_line_message("  two  spaces stay  "), Some("two  spaces stay".into()));
        assert_eq!(one_line_message("\n \r\n "), None);
        assert_eq!(one_line_message(""), None);
        assert_eq!(MESSAGE_MAX_CHARS, 500);
    }

    #[test]
    fn swept_changes_lose_their_locks() {
        // Design section 20, item 6: the map of per-change locks does not grow without end.
        let mut locks: HashMap<String, Arc<tokio::sync::Mutex<()>>> = HashMap::new();
        for id in ["a", "b", "c"] {
            locks.insert(id.into(), Arc::default());
        }
        let held = locks["b"].clone();
        prune_locks(&mut locks, &["a".into(), "b".into()]);
        let mut left: Vec<&String> = locks.keys().collect();
        left.sort();
        assert_eq!(left, ["b", "c"], "a swept change's lock stays, or a held one went");
        drop(held);
        prune_locks(&mut locks, &["b".into()]);
        assert_eq!(locks.keys().collect::<Vec<_>>(), ["c"]);
    }

    /// A service over an empty data directory whose reader connects to `reader_url`.
    fn service_for(reader_url: &str) -> ChangeService {
        let dir = std::env::temp_dir().join(format!("chopmark-unit-{}", crate::util::hex(&crate::util::random_bytes::<6>())));
        std::fs::create_dir_all(&dir).unwrap();
        let config: Config = crate::engine::tests::sample_config(reader_url);
        let engine = AnyEngine::open(&config, &Limits::default()).unwrap();
        ChangeService::new(config, Limits::default(), &dir, "http://localhost:7420".into(), engine).unwrap()
    }

    fn table(schema: &str, name: &str) -> TableName {
        TableName { schema: schema.into(), name: name.into() }
    }

    #[tokio::test]
    async fn dismissing_an_id_with_no_record_leaves_no_lock_behind() {
        // Design section 26.14, A4 and D9: a well-formed id that is not there is refused before
        // the map of per-change locks is touched.
        let service = service_for("postgresql://r:p@127.0.0.1:1/app?sslmode=disable");
        for _ in 0..50 {
            assert!(matches!(service.dismiss(&crate::util::uuid_v4()).await, Err(Decision::NotFound)));
        }
        assert_eq!(service.locks.lock().unwrap().len(), 0);
    }

    #[tokio::test]
    async fn a_decision_whose_digest_is_not_the_changes_is_refused_and_changes_nothing() {
        // Audit E4: the digest ties a decision to the version of the change the page showed.
        // Another change's digest, an empty one and a made-up one are each refused, for
        // approve and for reject, before anything is applied or recorded.
        let service = service_for("postgresql://r:p@127.0.0.1:1/app?sslmode=disable");
        let mut a = crate::store::tests::sample("00000000-0000-4000-8000-0000000000a1", Status::Pending, "2026-12-18T00:00:00.000Z");
        a.reason = "The first.".into();
        a.digest = change_digest(&a);
        let mut b = crate::store::tests::sample("00000000-0000-4000-8000-0000000000b2", Status::Pending, "2026-12-18T00:00:00.000Z");
        b.digest = change_digest(&b);
        service.store.save(&a).unwrap();
        service.store.save(&b).unwrap();
        let different = "This page showed a different version of the change. Reload it and review again.";
        for digest in [b.digest.as_str(), "", "x", &"a".repeat(63), &format!("{} ", a.digest), &a.digest.to_uppercase()] {
            match service.approve(&a.id, digest).await {
                Err(Decision::Conflict(m)) => assert_eq!(m, different, "approve with {digest:?}"),
                other => panic!("approve with {digest:?}: {:?}", other.map(|c| c.status)),
            }
            match service.reject(&a.id, digest, Some("no".into())).await {
                Err(Decision::Conflict(m)) => assert_eq!(m, different, "reject with {digest:?}"),
                other => panic!("reject with {digest:?}: {:?}", other.map(|c| c.status)),
            }
        }
        let kept = service.store.get(&a.id).unwrap().unwrap();
        assert_eq!((kept.status, kept.authorisation.is_none(), kept.reject_message.is_none()), (Status::Pending, true, true), "nothing was recorded");
        assert_eq!(service.store.get(&b.id).unwrap().unwrap().status, Status::Pending);
        // The right digest is taken: a rejection needs no database.
        assert_eq!(service.reject(&a.id, &a.digest, None).await.map(|c| c.status).ok(), Some(Status::Rejected));
    }

    #[tokio::test]
    async fn only_a_change_that_was_not_applied_can_be_dismissed() {
        // Audit M9: dismissing hides a change from Needs a look. An unknown outcome above all
        // must stay there, and so must every status but stale and not applied.
        let service = service_for("postgresql://r:p@127.0.0.1:1/app?sslmode=disable");
        for (i, status) in [Status::Pending, Status::Approved, Status::Applied, Status::Rejected, Status::Unknown, Status::Stale, Status::NotApplied].into_iter().enumerate() {
            let change = crate::store::tests::sample(&format!("00000000-0000-4000-8000-00000000000{i}"), status, "2026-12-18T00:00:00.000Z");
            service.store.save(&change).unwrap();
            let result = service.dismiss(&change.id).await;
            let kept = service.store.get(&change.id).unwrap().unwrap();
            if matches!(status, Status::Stale | Status::NotApplied) {
                assert!(result.is_ok(), "{status:?}");
                assert!(kept.dismissed_at.is_some(), "{status:?}: dismissed");
            } else {
                match result {
                    Err(Decision::Conflict(m)) => assert_eq!(m, format!("This change is {}. Only a change that was not applied can be dismissed.", status.as_str())),
                    other => panic!("{status:?}: {:?}", other.map(|c| c.status)),
                }
                assert!(kept.dismissed_at.is_none(), "{status:?}: nothing written");
            }
            assert_eq!(kept.status, status, "{status:?}: the status is unchanged");
        }
    }

    /// A server that accepts connections and never answers.
    async fn silent_server() -> u16 {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let mut kept = Vec::new();
            while let Ok((socket, _)) = listener.accept().await {
                kept.push(socket);
            }
        });
        port
    }

    #[tokio::test]
    async fn the_row_estimate_gives_up_after_two_seconds_whatever_the_connection_string_says() {
        // Design section 26.14, D4: connect_timeout=0 in the role's connection string means no
        // bound at all for connecting; the estimate still gives up at ESTIMATE_TIMEOUT.
        let port = silent_server().await;
        let service = service_for(&format!("postgresql://r:p@127.0.0.1:{port}/app?sslmode=disable&connect_timeout=0"));
        let started = Instant::now();
        assert_eq!(service.size_estimate(&table("public", "t")).await, None);
        let took = started.elapsed();
        assert!(took >= ESTIMATE_TIMEOUT - Duration::from_millis(100) && took < ESTIMATE_TIMEOUT + Duration::from_millis(800), "{took:?}");
    }

    #[tokio::test]
    async fn the_row_estimate_takes_one_of_the_agents_permits_or_is_skipped() {
        // Design section 26.14, D5: the estimate's connection counts against the agent's limit
        // of database work; with every permit taken it is not read at all.
        let port = silent_server().await;
        let service = service_for(&format!("postgresql://r:p@127.0.0.1:{port}/app?sslmode=disable"));
        let all = service.agent_work.clone().try_acquire_many_owned(service.limits.max_concurrent_database_work.clamp(1, 1024) as u32).unwrap();
        let started = Instant::now();
        assert_eq!(service.size_estimate(&table("public", "t")).await, None);
        assert!(started.elapsed() < Duration::from_millis(200), "skipped at once, not after the timeout");
        drop(all);
    }

    // ---- the fix round after the refactor's audit (R1) ----------------------------------

    /// A service over an empty data directory whose engine is the test adapter.
    fn service_with(engine: crate::engine::fake::FakeEngine) -> ChangeService {
        let dir = std::env::temp_dir().join(format!("chopmark-unit-{}", crate::util::hex(&crate::util::random_bytes::<6>())));
        std::fs::create_dir_all(&dir).unwrap();
        let config: Config = crate::engine::tests::sample_config("postgresql://r:p@127.0.0.1:1/app?sslmode=disable");
        ChangeService::new(config, Limits::default(), &dir, "http://localhost:7420".into(), AnyEngine::Test(engine)).unwrap()
    }

    /// A pending change of the test adapter, saved, with its digest.
    fn pending_of_test_engine(service: &ChangeService, id: &str) -> Change {
        let mut change = crate::store::tests::sample(id, Status::Pending, "2026-12-18T00:00:00.000Z");
        change.engine = Some(crate::engine::fake::TEST.into());
        change.digest = crate::model::change_digest(&change);
        service.store.save(&change).unwrap();
        change
    }

    fn applied_by_commit() -> ApplyOutcome {
        ApplyOutcome::Applied {
            execution: Execution { outcome: "applied".into(), transaction_id: "7".into(), transaction_time: String::new(), row_digests: vec![], learned_from: "commit reply".into() },
            applied_rows: Some(vec![]),
        }
    }

    #[tokio::test]
    async fn r1_check_a_commit_without_a_saved_attempt_leaves_the_change_unknown() {
        // Audit point 6, item 9: an engine must save its attempt before it sends the commit.
        // An outcome learned from the commit reply without a saved attempt is an engine's
        // fault: the change stays unknown, and says why.
        let engine = crate::engine::fake::FakeEngine { saves_attempt: false, ..Default::default() };
        *engine.outcome.lock().unwrap() = Some(applied_by_commit());
        let service = service_with(engine);
        let change = pending_of_test_engine(&service, "00000000-0000-4000-8000-0000000000e1");
        let decided = match service.approve(&change.id, &change.digest).await {
            Ok(c) => c,
            Err(Decision::Unrecorded { status, .. }) => panic!("unrecorded {status:?}"),
            Err(_) => panic!("refused"),
        };
        assert_eq!(decided.status, Status::Unknown, "{:?}", decided.status_reason);
        assert!(decided.status_reason.as_deref().is_some_and(|r| r.contains("did not save")), "{:?}", decided.status_reason);
        // With the attempt saved, the same outcome is applied.
        let engine = crate::engine::fake::FakeEngine { saves_attempt: true, ..Default::default() };
        *engine.outcome.lock().unwrap() = Some(applied_by_commit());
        let service = service_with(engine);
        let change = pending_of_test_engine(&service, "00000000-0000-4000-8000-0000000000e2");
        assert_eq!(service.approve(&change.id, &change.digest).await.map(|c| c.status).ok(), Some(Status::Applied));
    }

    #[tokio::test]
    async fn r1_check_a_record_previewed_under_earlier_rules_is_stale_for_every_engine() {
        // Audit point 6, item 7: the rule that a change previewed under the rules before 0.1 is
        // never applied holds in the core, before any engine is asked.
        let engine = crate::engine::fake::FakeEngine { saves_attempt: true, ..Default::default() };
        *engine.outcome.lock().unwrap() = Some(applied_by_commit());
        let service = service_with(engine);
        let mut change = crate::store::tests::sample("00000000-0000-4000-8000-0000000000e3", Status::Pending, "2026-12-18T00:00:00.000Z");
        change.engine = Some(crate::engine::fake::TEST.into());
        change.earlier_automatic_columns = vec!["updated_at".into()];
        change.digest = crate::model::change_digest(&change);
        service.store.save(&change).unwrap();
        let decided = service.approve(&change.id, &change.digest).await.ok().unwrap();
        assert_eq!(decided.status, Status::Stale);
        assert!(decided.status_reason.as_deref().is_some_and(|r| r.starts_with("This change was previewed by an earlier version of Chopmark")), "{:?}", decided.status_reason);
        let AnyEngine::Test(fake) = &service.engine else { unreachable!() };
        assert_eq!(fake.applies.load(std::sync::atomic::Ordering::SeqCst), 0, "the engine was not asked");
    }

    #[tokio::test]
    async fn r1_check_a_preview_of_another_engine_or_format_or_one_the_store_cannot_read_is_not_kept() {
        // Audit point 6, item 4: the core checks what an engine's preview returns before it
        // keeps it: the engine's own id, the format of its family, and a record the store reads
        // back to the same bytes.
        let args = serde_json::json!({ "table": "public.t", "reason": "Fix it.", "operations": [{ "key": { "id": "1" }, "set": { "v": "x" } }] });
        let base = || {
            let mut c = crate::store::tests::sample(&crate::util::uuid_v4(), Status::Pending, "2026-12-18T00:00:00.000Z");
            c.engine = Some(crate::engine::fake::TEST.into());
            c
        };
        let mut other_engine = base();
        other_engine.engine = None;
        let mut other_format = base();
        other_format.format = 2;
        let mut unreadable = base();
        unreadable.documents = Some(serde_json::json!([]));
        for (what, change) in [("another engine", other_engine), ("another format", other_format), ("a record the store cannot read", unreadable)] {
            let engine = crate::engine::fake::FakeEngine::default();
            *engine.preview.lock().unwrap() = Some(Ok(change.clone()));
            let service = service_with(engine);
            assert!(service.propose(&args, None).await.is_err(), "{what} was kept");
            assert!(service.store.get(&change.id).unwrap().is_none(), "{what} was saved");
        }
        let engine = crate::engine::fake::FakeEngine::default();
        let good = base();
        *engine.preview.lock().unwrap() = Some(Ok(good.clone()));
        let service = service_with(engine);
        assert!(service.propose(&args, None).await.is_ok(), "a preview that fits is kept");
        assert!(service.store.get(&good.id).unwrap().is_some());
    }

    #[tokio::test]
    async fn r1_5_r1_6_recovery_and_start_up_never_write_a_document_record_again() {
        // Audit R1-6: the build re-saved a format 2 record on every recovery round while it was
        // unknown. A build without document support never writes one.
        let service = service_for("postgresql://r:p@127.0.0.1:1/app?sslmode=disable");
        let mut texts = Vec::new();
        for (id, status) in [("00000000-0000-4000-8000-0000000000e4", Status::Unknown), ("00000000-0000-4000-8000-0000000000e5", Status::Approved)] {
            let change = crate::store::tests::sample(id, status, "2026-12-18T00:00:00.000Z");
            let mut v = serde_json::to_value(&change).unwrap();
            let map = v.as_object_mut().unwrap();
            for k in ["rows", "columns", "primaryKey"] {
                map.remove(k);
            }
            map.insert("format".into(), 2.into());
            map.insert("engine".into(), "mongodb".into());
            map.insert("documents".into(), serde_json::json!([{ "id": "1" }]));
            let text = serde_json::to_string(&v).unwrap();
            let path = crate::config::changes_dir(&service.store_dir()).join(format!("{id}.json"));
            std::fs::write(&path, &text).unwrap();
            texts.push((path, text));
        }
        // The store reads the folder when it opens: a service over the same folder.
        let config: Config = crate::engine::tests::sample_config("postgresql://r:p@127.0.0.1:1/app?sslmode=disable");
        let engine = AnyEngine::open(&config, &Limits::default()).unwrap();
        let service = ChangeService::new(config, Limits::default(), &service.store_dir(), "http://localhost:7420".into(), engine).unwrap();
        assert_eq!(service.mark_interrupted(), Ok(0), "start-up takes no document record");
        assert_eq!(service.recover_unknown().await, Ok(()), "recovery is not stopped by one");
        for (path, text) in texts {
            assert_eq!(std::fs::read_to_string(&path).unwrap(), text, "{} was written again", path.display());
        }
    }

    #[test]
    fn r12_the_service_never_takes_a_mysql_applied_that_did_not_come_from_the_commit_reply() {
        // Ruling R12 of the owner's decisions (B19's own test), the backstop above the engines.
        let mysql = Some(crate::engine::MYSQL);
        let from = |learned: &str| ApplyOutcome::Applied {
            execution: Execution { outcome: "applied".into(), transaction_id: String::new(), transaction_time: "t".into(), row_digests: vec![], learned_from: learned.into() },
            applied_rows: Some(vec![]),
        };
        for learned in ["marker from an earlier attempt", "recovery", ""] {
            match no_mysql_applied_but_from_commit(mysql, from(learned)) {
                ApplyOutcome::Unknown(s) => {
                    assert_eq!(s, format!("Unknown. {}", crate::engine::words::MYSQL_NO_OUTCOME_FROM_MARKER));
                    assert!(crate::engine::words::cannot_decide(mysql, Some(&s)), "{s}");
                }
                _ => panic!("{learned}: another outcome"),
            }
        }
        assert!(matches!(no_mysql_applied_but_from_commit(mysql, from("commit reply")), ApplyOutcome::Applied { .. }));
        // Postgres keeps its witnesses: unchanged.
        for engine in [None, Some(crate::engine::POSTGRESQL)] {
            assert!(matches!(no_mysql_applied_but_from_commit(engine, from("marker from an earlier attempt")), ApplyOutcome::Applied { .. }));
            assert!(matches!(no_mysql_recovered_applied(engine, RecoveryOutcome::Applied { transaction_id: "7".into(), transaction_time: "t".into(), note: String::new() }), RecoveryOutcome::Applied { .. }));
        }
        assert!(matches!(
            no_mysql_recovered_applied(mysql, RecoveryOutcome::Applied { transaction_id: String::new(), transaction_time: "t".into(), note: String::new() }),
            RecoveryOutcome::Unknown(s) if s == crate::engine::words::MYSQL_NO_OUTCOME_FROM_MARKER
        ));
        assert!(matches!(no_mysql_recovered_applied(mysql, RecoveryOutcome::NotApplied("n".into())), RecoveryOutcome::NotApplied(_)));
    }
}
