// The change lifecycle: propose, approve or reject, apply, recover, undo.
//
//   pending  -> approved (a person approved) -> applied | stale | not applied | unknown
//   pending  -> rejected (a person rejected)
//   unknown  -> applied | not applied        (recovery, once it holds the change's lock)
//   approved -> unknown                      (Chopmark stopped while applying; at start-up)
//   approved -> applied | not applied        (recovery: no apply is working on it, and
//                                             its outcome was never saved)
//
// Section 15.1, finding 10: an outcome that could not be saved is kept in
// memory, saved again by every recovery round, and recovery also looks at
// approved records that no apply holds. Finding 13: changes waiting for
// review are limited in number and bytes, and so is the database work done
// for the agent at one time.

use crate::apply::{ApplyOutcome, Reach, RecoveryOutcome, apply_change, lock_key, recover_change, row_digests_of};
use crate::catalog::{compatibility, read_table, table_label};
use crate::config::{Config, Limits};
use crate::model::{Action, Attempt, Authorisation, Change, Execution, HistoryEntry, Operation, OrderedMap, Recovery, Status, can_transition, change_digest, key_text};
use crate::pg::{CancelGuard, Cell, Conn, ConnInfo};
use crate::preview::{PreviewContext, PreviewInput, PreviewOptions, Refusal, parse_input, parse_reason, preview_change};
use crate::privileges::{Access, Expected};
use crate::read::{ReadResult, run_read};
use crate::store::ChangeStore;
use crate::util::now_iso;
use crate::view::{ChangeView, ProposalResult, StatusView, change_view, proposal_result, status_view};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// The most characters a person's message to the agent may hold (design section 24).
pub const MESSAGE_MAX_CHARS: usize = 500;
/// The row estimate gives up after this long, connecting included (design section 26.14, D4).
pub const ESTIMATE_TIMEOUT: Duration = Duration::from_secs(2);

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
}

/// Saves of an outcome are tried this many times, with these pauses, before it is left to recovery.
const SAVE_PAUSES_MS: [u64; 4] = [100, 300, 700, 1500];

pub struct ChangeService {
    pub config: Config,
    pub limits: Limits,
    pub store: ChangeStore,
    pub base_url: String,
    reader: ConnInfo,
    writer: ConnInfo,
    /// The secret the database lock keys are derived with (design section 17).
    lock_secret: String,
    locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// Who the roles are and which tables they were given.
    expected: Expected,
    /// What the roles can reach because everyone can, as last checked.
    granted: Mutex<GrantedToEveryone>,
    /// When read last asked what the roles can reach, without finding a problem.
    last_read_check: Mutex<Option<Instant>>,
    /// Database work for the agent at one time.
    agent_work: std::sync::Arc<tokio::sync::Semaphore>,
    /// Taken while a new change is checked against the pending limits and saved.
    creating: Mutex<()>,
    /// Outcomes decided but not yet saved, by change id.
    unsaved: Mutex<HashMap<String, Change>>,
    /// When insert previews took sequence numbers in the last hour, and how many (design
    /// section 23, A3: maxSequenceValuesPerHour).
    sequence_window: Mutex<std::collections::VecDeque<(Instant, u64)>>,
    /// The agent as the review app shows it: its name, when it was last heard from, and its
    /// last calls. In memory only; never used for a decision (design section 26.13).
    pub agent: crate::agent::AgentLog,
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

#[derive(Serialize, Clone, Debug, Default)]
pub struct GrantedToEveryone {
    note: &'static str,
    tables: Vec<crate::privileges::PublicTable>,
    functions_with_owner_rights: Vec<String>,
    functions_in_unsandboxed_languages: Vec<String>,
    extensions_with_functions: Vec<crate::privileges::ExtensionFunctions>,
    catalog_functions_beyond_defaults: Vec<String>,
    large_objects: Option<crate::privileges::LargeObjects>,
    settings_anyone_may_change: Vec<String>,
}

impl GrantedToEveryone {
    pub fn from_access(access: &Access) -> GrantedToEveryone {
        GrantedToEveryone {
            note: crate::privileges::PUBLIC_NOTE,
            tables: access.public_tables.clone(),
            functions_with_owner_rights: access.definer_functions.clone(),
            functions_in_unsandboxed_languages: access.unsandboxed_functions.clone(),
            extensions_with_functions: access.extension_functions.clone(),
            catalog_functions_beyond_defaults: access.catalog_functions.clone(),
            large_objects: access.large_objects.clone(),
            settings_anyone_may_change: access.settings.clone(),
        }
    }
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

#[derive(Serialize)]
pub(crate) struct DescribeColumn {
    /// As Chopmark shows it, quoted unless it is a plain lower-case identifier; propose
    /// takes it as shown (design section 23.16, S5).
    pub(crate) name: String,
    /// The characters of the name that do not show, as U+XXXX.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    unseen: Vec<String>,
    #[serde(rename = "type")]
    type_name: String,
    nullable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    primary_key: Option<bool>,
    pub(crate) changeable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) note: Option<String>,
    /// What an insert does with the column, when there is something to say (design section 23).
    #[serde(rename = "insert", skip_serializing_if = "Option::is_none")]
    on_insert: Option<String>,
}

/// Whether the writer can take one action on a table, and why not (design section 23, D2).
#[derive(Serialize)]
pub(crate) struct DescribeAction {
    pub(crate) possible: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) reasons: Vec<String>,
}

#[derive(Serialize)]
pub(crate) struct DescribeActions {
    pub(crate) update: DescribeAction,
    pub(crate) insert: DescribeAction,
    pub(crate) delete: DescribeAction,
}

impl DescribeActions {
    pub(crate) fn of(&self, action: Action) -> &DescribeAction {
        match action {
            Action::Update => &self.update,
            Action::Insert => &self.insert,
            Action::Delete => &self.delete,
        }
    }
}

#[derive(Serialize)]
pub(crate) struct DescribeTable {
    pub(crate) table: String,
    /// The characters of the schema or table name that do not show, as U+XXXX.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    unseen: Vec<String>,
    /// Whether the table can be updated, and why not, as release 0.2 said it; `actions`
    /// says it for each action.
    supported: bool,
    reasons: Vec<String>,
    pub(crate) actions: DescribeActions,
    primary_key: Vec<String>,
    pub(crate) columns: Vec<DescribeColumn>,
    /// The extensions whose code runs when a row is updated, treated as built in (design section 19).
    extensions: Vec<String>,
    /// Whether the table was found; for the Database page, never sent to the agent.
    #[serde(skip)]
    pub(crate) found: bool,
}

#[derive(Serialize)]
struct DescribeLimits {
    rows_per_change: u64,
    read_rows: u64,
    read_bytes: u64,
    read_timeout_ms: u64,
}

#[derive(Serialize)]
pub struct Describe {
    database: String,
    pub(crate) tables: Vec<DescribeTable>,
    limits: DescribeLimits,
    how_to_change: &'static str,
    granted_to_everyone: GrantedToEveryone,
}

const HOW_TO_CHANGE: &str = "Call propose with one table, up to the row limit of operations, and one sentence of reason. Every operation of one change is the same action: \
an update is {\"key\": {primary key column: text}, \"set\": {column: text or null}}; an insert is {\"insert\": {column: text or null}}, leaving out the columns the database fills; a delete is {\"delete\": {primary key column: text}}. \
actions says which a table takes, and each column's insert note says what an insert does with it. \
Name tables and columns as describe shows them: a name that is not plain lower case is in double quotes, as in public.\"Accounts\". \
Values are Postgres text exactly as read returns them: the type's own output, so a boolean is t or f and char(n) keeps its padding; primary keys must match that text exactly. \
Nothing is written until a person approves on the review page; previewing an insert takes numbers from the table's own sequences, as any rolled-back insert in Postgres does. \
In read, name tables with their schema (public.customers): read runs with search_path set to pg_catalog, pg_temp.";

/// What an insert does with a column, for describe, or None when there is nothing to
/// say (a plain column, or a constant default).
fn insert_note(column: &crate::catalog::ColumnInfo, compat: &crate::catalog::Compatibility, zone: Option<&(String, bool)>) -> Option<String> {
    use crate::defaults::Filled;
    let judged = crate::defaults::judge(column);
    if let Some(why) = compat.must_be_null(column.name.as_str()) {
        return Some(match (judged.proven_null, &judged.agent_may_give) {
            (true, _) => format!("must be null in an inserted row (leave it out, or give null): it is {why}"),
            (false, Ok(())) => format!("must be given as null in an inserted row: it is {why}"),
            // Neither given null nor left out (design section 23.15, R7).
            (false, Err(no)) => format!("rows cannot be inserted into this table: the column must be null in an inserted row (it is {why}), but {no}"),
        });
    }
    match (&judged.when_left_out, &judged.agent_may_give) {
        (Ok(Filled::Generated), _) => Some("computed by the database; cannot be given".into()),
        (Ok(Filled::Sequence), Err(_)) => Some("leave it out: the database takes the next number from its own sequence; it cannot be given".into()),
        (Err(why), Err(no)) => Some(format!("rows cannot be inserted by the agent: {why}, and the column cannot be given ({no})")),
        (Err(why), Ok(())) => Some(format!("must be given: {why}")),
        // A date or time without a zone is filled in UTC (design section 23.16, S7).
        (Ok(Filled::Time), _) if crate::defaults::time_without_zone(column) => {
            let mut note = "left out, the database sets the time when the change is proposed, in UTC: the column has no time zone".to_string();
            if let Some((zone, false)) = zone {
                note.push_str(&format!(
                    ". Warning: sessions of this database start in the time zone {zone}, so the application's own rows may hold local time there; give the column a value instead"
                ));
            }
            Some(note)
        }
        (Ok(Filled::Time), _) => Some("left out, the database sets the time when the change is proposed".into()),
        (Ok(Filled::Uuid), _) => Some("left out, the database sets a random uuid when the change is proposed".into()),
        _ => None,
    }
}

impl ChangeService {
    pub fn new(config: Config, limits: Limits, dir: &Path, base_url: String, granted: GrantedToEveryone) -> Result<ChangeService, String> {
        let reader = config.reader()?;
        let writer = config.writer()?;
        let lock_secret = config.lock_secret.clone().ok_or("The configuration has no secret for the database lock keys; serve makes one before it starts.")?;
        let work = limits.max_concurrent_database_work.clamp(1, 1024) as usize;
        // serve refuses a configuration without an operator before this is made; an empty
        // name matches no role, so every membership and every marker owner would be refused.
        let expected = Expected::new(config.roles.reader.clone(), config.roles.writer.clone(), config.operator.clone().unwrap_or_default(), &config.tables);
        Ok(ChangeService {
            store: ChangeStore::new(dir)?,
            config,
            limits,
            base_url,
            reader,
            writer,
            lock_secret,
            locks: Mutex::new(HashMap::new()),
            expected,
            granted: Mutex::new(granted),
            last_read_check: Mutex::new(Some(Instant::now())),
            agent_work: std::sync::Arc::new(tokio::sync::Semaphore::new(work)),
            creating: Mutex::new(()),
            unsaved: Mutex::new(HashMap::new()),
            sequence_window: Mutex::new(std::collections::VecDeque::new()),
            agent: crate::agent::AgentLog::new(crate::util::now_ms()),
        })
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

    /// Keeps what a check found everyone may reach, for describe.
    fn note_access(&self, access: &Access) {
        *self.granted.lock().expect("granted") = GrantedToEveryone::from_access(access);
    }

    pub fn review_url(&self, id: &str) -> String {
        format!("{}/changes/{id}", self.base_url)
    }

    pub fn view(&self, change: &Change) -> ChangeView {
        change_view(change, self.review_url(&change.id))
    }

    /// About how many rows a table holds, as Postgres estimates it (`pg_class.reltuples`),
    /// read by the reader role on a connection of its own (design sections 26.12 and 26.14).
    /// The connection counts against the agent's limit of database work: it takes one of the
    /// agent's permits, and is skipped when none is free. The whole read, connecting
    /// included, has a hard limit of ESTIMATE_TIMEOUT, whatever the role's connection string
    /// says. None when it cannot be read in time or Postgres has no estimate. It reads the
    /// catalog only and decides nothing.
    async fn rows_estimate(&self, schema: &str, name: &str) -> Option<i64> {
        let _permit = self.agent_work.clone().try_acquire_owned().ok()?;
        let read = async {
            let mut conn = Conn::connect(&self.reader, "estimate", ESTIMATE_TIMEOUT).await.ok()?;
            conn.set_reply_timeout(Some(ESTIMATE_TIMEOUT));
            let result = conn
                .query("SELECT c.reltuples::bigint::text FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2", &[Some(schema), Some(name)])
                .await
                .ok();
            conn.close().await;
            let n: i64 = result?.rows.first()?.first()?.as_ref()?.parse().ok()?;
            (n >= 0).then_some(n)
        };
        tokio::time::timeout(ESTIMATE_TIMEOUT, read).await.ok().flatten()
    }

    /// Whether the database answers: a new connection as the reader role, `SELECT 1`, within
    /// `timeout` (design section 26.12). The time it took, or why not. Read only; the web
    /// layer bounds how often it runs.
    pub async fn ping(&self, timeout: Duration) -> Result<Duration, String> {
        let started = Instant::now();
        let work = async {
            let mut conn = Conn::connect(&self.reader, "health", timeout).await.map_err(|e| e.to_string())?;
            conn.set_reply_timeout(Some(timeout));
            let r = conn.simple("SELECT 1").await.map_err(|e| e.to_string());
            conn.close().await;
            r.map(|_| ())
        };
        match tokio::time::timeout(timeout, work).await {
            Ok(Ok(())) => Ok(started.elapsed()),
            Ok(Err(e)) => Err(e),
            Err(_) => Err("no answer".into()),
        }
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
        self.store.save(change)
    }

    // ---- agent tools ------------------------------------------------------

    pub async fn describe(&self) -> Result<Describe, Refusal> {
        let _permit = self.agent_permit()?;
        self.describe_tables(false).await
    }

    /// What describe gives the agent, for the review app's Database page (design section
    /// 26.13): the same catalog reads, as the reader role, without taking one of the agent's
    /// permits. The web layer runs it for an unlocked session only, at most once in 30
    /// seconds, never two at once. The page stops waiting after a few seconds by dropping
    /// this read; its statement is then cancelled in the database (fix round 1, audit A10).
    pub async fn describe_for_page(&self) -> Result<Describe, Refusal> {
        self.describe_tables(true).await
    }

    /// The catalog reads of describe. With `cancel_when_dropped`, a read that is dropped while
    /// a statement runs sends Postgres a cancel request for it, as a dropped agent read does
    /// (design section 22.4); every way out of the reads closes the connection first, so a
    /// read that ends has nothing left to cancel.
    async fn describe_tables(&self, cancel_when_dropped: bool) -> Result<Describe, Refusal> {
        let mut conn =
            Conn::connect(&self.reader, "describe", Duration::from_secs(10)).await.map_err(|e| Refusal(format!("Could not read the catalogs: {e}")))?;
        conn.set_catalog_budget(self.limits.catalog_max_bytes);
        let guard = cancel_when_dropped.then(|| CancelGuard::new(conn.cancel_key(), None));
        let tables = self.describe_in(&mut conn).await;
        conn.close().await;
        if let Some(guard) = guard {
            guard.done();
        }
        let tables = tables?;
        Ok(Describe {
            database: self.config.database.label.clone(),
            tables,
            limits: DescribeLimits {
                rows_per_change: self.limits.max_rows,
                read_rows: self.limits.read_max_rows,
                read_bytes: self.limits.read_max_bytes,
                read_timeout_ms: self.limits.read_timeout_ms,
            },
            how_to_change: HOW_TO_CHANGE,
            granted_to_everyone: self.granted.lock().expect("granted").clone(),
        })
    }

    /// Each chosen table as describe gives it, read on `conn`.
    async fn describe_in(&self, conn: &mut Conn) -> Result<Vec<DescribeTable>, Refusal> {
        let mut tables = Vec::new();
        let mut zone: Option<(String, bool)> = None;
        for settings in &self.config.tables {
            let info = match read_table(conn, &settings.schema, &settings.name).await {
                Ok(i) => i,
                Err(e) => {
                    return Err(Refusal(format!("Could not read the catalogs: {e}")));
                }
            };
            let compat = compatibility(info.as_ref(), &self.expected.chosen);
            let state = |action: crate::model::Action| match crate::catalog::action_state(&compat, settings, action) {
                Ok(()) => DescribeAction { possible: true, reasons: Vec::new() },
                Err(reasons) => DescribeAction { possible: false, reasons },
            };
            let actions = DescribeActions {
                update: state(crate::model::Action::Update),
                insert: state(crate::model::Action::Insert),
                delete: state(crate::model::Action::Delete),
            };
            let insert_possible = actions.insert.possible;
            // The time zone an ordinary session starts with, read once, when a column that
            // an insert would fill with a date or time without a zone needs it (design
            // section 23.16, S7).
            if zone.is_none()
                && insert_possible
                && info.as_ref().is_some_and(|i| i.columns.iter().any(crate::defaults::time_without_zone))
            {
                match crate::catalog::ordinary_time_zone(conn).await {
                    Ok(z) => zone = Some(z),
                    Err(e) => {
                        return Err(Refusal(format!("Could not read the catalogs: {e}")));
                    }
                }
            }
            let columns = info
                .as_ref()
                .map(|info| {
                    info.columns
                        .iter()
                        .map(|c| {
                            let (changeable, note) = if c.generated {
                                (false, Some("generated by the database".to_string()))
                            } else if let Some(locked) = compat.locked(c.name.as_str()) {
                                (false, Some(format!("not changeable: {locked}")))
                            } else if !c.support.supported {
                                (false, Some(format!("unsupported: {}", c.support.reason.clone().unwrap_or_default())))
                            } else {
                                (true, None)
                            };
                            DescribeColumn {
                                name: crate::sql::shown_name(c.name.as_str()),
                                unseen: crate::page::name_unseen_codes(c.name.as_str()),
                                type_name: c.type_name.clone(),
                                nullable: !c.not_null,
                                primary_key: info.is_primary_key(c.name.as_str()).then_some(true),
                                changeable,
                                note,
                                // Only when the agent can insert at all (design section 23.15, R7).
                                on_insert: insert_possible.then(|| insert_note(c, &compat, zone.as_ref())).flatten(),
                            }
                        })
                        .collect()
                })
                .unwrap_or_default();
            tables.push(DescribeTable {
                table: table_label(&settings.schema, &settings.name),
                unseen: {
                    let mut u = crate::page::name_unseen_codes(&settings.schema);
                    u.extend(crate::page::name_unseen_codes(&settings.name).into_iter().filter(|x| !u.contains(x)).collect::<Vec<_>>());
                    u
                },
                supported: compat.supported,
                reasons: compat.reasons.clone(),
                actions,
                primary_key: info.as_ref().map(|i| i.primary_key.iter().map(|p| crate::sql::shown_name(p.as_str())).collect()).unwrap_or_default(),
                columns,
                extensions: info.as_ref().map(crate::catalog::extension_places).unwrap_or_default(),
                found: info.is_some(),
            });
        }
        Ok(tables)
    }

    /// One read. What the roles can reach is asked again first when the last
    /// check is older than privilegeCheckIntervalMs (design section 16.1).
    pub async fn read(&self, sql: Option<&Value>) -> Result<ReadResult, Refusal> {
        let permit = self.agent_permit()?;
        let interval = Duration::from_millis(self.limits.privilege_check_interval_ms);
        let due = self.last_read_check.lock().expect("last check").is_none_or(|at| at.elapsed() >= interval);
        let (result, access) = run_read(&self.reader, &self.limits, sql, due.then_some(&self.expected), Some(permit)).await?;
        if let Some(access) = access {
            self.note_access(&access);
            *self.last_read_check.lock().expect("last check") = Some(Instant::now());
        }
        Ok(result)
    }

    fn take_sequence_values(&self, n: u64) -> Result<(), String> {
        take_from_window(&mut self.sequence_window.lock().expect("sequence window"), Instant::now(), n, self.limits.max_sequence_values_per_hour)
    }

    fn preview_context<'a>(
        &'a self,
        on_access: &'a (dyn Fn(&Access) + Sync),
        take_sequence_values: &'a (dyn Fn(u64) -> Result<(), String> + Sync),
    ) -> PreviewContext<'a> {
        PreviewContext {
            writer: &self.writer,
            tables: &self.config.tables,
            limits: &self.limits,
            database: &self.config.database,
            expected: &self.expected,
            on_access,
            take_sequence_values,
        }
    }

    fn create(&self, mut change: Change) -> Result<Change, Refusal> {
        change.digest = change_digest(&change);
        change.status = Status::Pending;
        change.status_reason = Some("Waiting for a person to review it.".into());
        change.history = vec![HistoryEntry { at: change.created_at.clone(), status: Status::Pending, note: Some("proposed".into()) }];
        change.updated_at = change.created_at.clone();
        // The limits are checked again here, with the record's size, under one lock.
        let _creating = self.creating.lock().expect("creating");
        self.room_for_one_more()?;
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
        let input = parse_input(args.get("table"), args.get("reason"), args.get("operations"), &self.limits)?;
        self.room_for_one_more()?;
        let permit = self.agent_permit()?;
        let note = |access: &Access| self.note_access(access);
        let take = |n: u64| self.take_sequence_values(n);
        let content = preview_change(
            &self.preview_context(&note, &take),
            input,
            PreviewOptions { kind: "change", undo_of: None, expected_before: None, expected_shape: None, table: None, whole_row_keys: None, exact_names: false },
            Some(permit),
        )
        .await?;
        let mut content = content;
        content.table_rows_estimate = self.rows_estimate(&content.table.schema, &content.table.name).await;
        content.agent_name = agent_name;
        let change = self.create(content)?;
        Ok(proposal_result(&change, self.view(&change)))
    }

    pub async fn propose_undo(&self, id: Option<&Value>, reason: Option<&Value>, agent_name: Option<String>) -> Result<ProposalResult, Refusal> {
        let Some(Value::String(id)) = id else { return Err(Refusal("Give the change id.".into())) };
        // The same checks as propose (design section 17, finding 4).
        let text = parse_reason(reason)?;
        let original = self.store.get(id).map_err(Refusal)?.ok_or_else(|| Refusal("No such change.".into()))?;
        self.room_for_one_more()?;
        let permit = self.agent_permit()?;
        if original.status != Status::Applied {
            return Err(Refusal(format!("Only an applied change can be undone; this one is {}.", original.status.as_str())));
        }
        let applied_rows = match &original.applied_rows {
            Some(rows) if rows.len() == original.rows.len() => rows.clone(),
            _ => return Err(Refusal("Chopmark does not hold the rows as this change wrote them, so it cannot check that they are still true.".into())),
        };
        // Each undo is a new proposal of the opposite action, and passes the same rules as
        // that action (design section 23, D7).
        let index: HashMap<&str, usize> = original.columns.iter().enumerate().map(|(i, c)| (c.name.as_str(), i)).collect();
        let mut expected_before: HashMap<String, Vec<Cell>> = HashMap::new();
        let mut whole_row_keys = None;
        let (action, operations): (Action, Vec<Operation>) = match original.action() {
            // Set each asked column back to its before text, where the rows are as written.
            Action::Update => {
                for (row, applied) in original.rows.iter().zip(&applied_rows) {
                    expected_before.insert(key_text(&original.primary_key, &row.after_key), applied.clone());
                }
                let operations = original
                    .rows
                    .iter()
                    .map(|row| {
                        Operation::update(
                            row.after_key.clone(),
                            OrderedMap(row.asked.keys().map(|c| (c.clone(), index.get(c.as_str()).and_then(|i| row.before.get(*i).cloned().flatten()))).collect()),
                        )
                    })
                    .collect();
                (Action::Update, operations)
            }
            // Delete the inserted rows, where they are still as the insert wrote them.
            Action::Insert => {
                for (row, applied) in original.rows.iter().zip(&applied_rows) {
                    expected_before.insert(key_text(&original.primary_key, &row.key), applied.clone());
                }
                (Action::Delete, original.rows.iter().map(|row| Operation::delete(row.key.clone())).collect())
            }
            // Insert the deleted rows whole: keys and identity values included, each checked
            // against its sequence (A3).
            Action::Delete => {
                whole_row_keys = Some(original.rows.iter().map(|r| r.key.clone()).collect());
                let generated: Vec<bool> = original.shape.columns.iter().map(|c| c.generated).collect();
                let operations = applied_rows
                    .iter()
                    .map(|cells| {
                        Operation::insert(OrderedMap(
                            original
                                .columns
                                .iter()
                                .enumerate()
                                .filter(|(i, _)| !generated.get(*i).copied().unwrap_or(false))
                                .map(|(i, c)| (c.name.clone(), cells.get(i).cloned().flatten()))
                                .collect(),
                        ))
                    })
                    .collect();
                (Action::Insert, operations)
            }
        };
        let input = PreviewInput { table: Value::String(format!("{}.{}", original.table.schema, original.table.name)), reason: text, action, operations };
        let note = |access: &Access| self.note_access(access);
        let take = |n: u64| self.take_sequence_values(n);
        let content = preview_change(
            &self.preview_context(&note, &take),
            input,
            PreviewOptions {
                kind: "undo",
                undo_of: Some(original.id.clone()),
                expected_before: (!expected_before.is_empty()).then_some(expected_before),
                expected_shape: Some(original.shape.clone()),
                table: Some((original.table.schema.clone(), original.table.name.clone())),
                whole_row_keys,
                // Built from the record's exact column names (design section 23.17, T6).
                exact_names: true,
            },
            Some(permit),
        )
        .await?;
        let mut content = content;
        content.table_rows_estimate = self.rows_estimate(&content.table.schema, &content.table.name).await;
        content.agent_name = agent_name;
        let change = self.create(content)?;
        Ok(proposal_result(&change, self.view(&change)))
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

    /// Approves and applies. The caller has already checked the passphrase.
    pub async fn approve(&self, id: &str, digest: &str) -> Result<Change, Decision> {
        let lock = self.lock_for(id);
        let _guard = lock.lock().await;
        let mut change = self.pending_with_digest(id, digest, "approved")?;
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
        let note = |access: &Access| self.note_access(access);
        let reach = Reach { expected: &self.expected, on_access: &note };
        let key = lock_key(&self.lock_secret, &snapshot);
        let outcome = apply_change(&self.writer, &self.limits, &snapshot, &self.config.approver_label, &reach, &key, |attempt| {
            let mut with_attempt = snapshot.clone();
            with_attempt.attempt = Some(attempt.clone());
            store.save(&with_attempt)?;
            saved = Some(attempt);
            Ok(())
        })
        .await;
        if saved.is_some() {
            change.attempt = saved;
        }
        let (status, reason) = match outcome {
            ApplyOutcome::Applied { execution, applied_rows } => {
                let note = if execution.learned_from == "commit reply" {
                    "Applied.".to_string()
                } else {
                    "Applied by an earlier attempt: the marker row for this change was already in chopmark.applied. Nothing was written now.".to_string()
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
            ApplyOutcome::Unknown(reason) => (Status::Unknown, reason),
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
    /// 24). The caller has already checked the passphrase and the message's length.
    pub async fn reject(&self, id: &str, digest: &str, message: Option<String>) -> Result<Change, Decision> {
        let lock = self.lock_for(id);
        let _guard = lock.lock().await;
        let mut change = self.pending_with_digest(id, digest, "rejected")?;
        change.reject_message = message;
        self.set_status(&mut change, Status::Rejected, Some("Rejected by a person. Nothing was written.".into())).map_err(Decision::Failed)?;
        Ok(change)
    }

    // ---- recovery ---------------------------------------------------------

    /// At start-up: a change left "approved" was being applied when Chopmark stopped. Its outcome is unknown.
    pub fn mark_interrupted(&self) -> Result<usize, String> {
        let mut count = 0;
        for mut change in self.store.with_status(Status::Approved)? {
            self.set_status(
                &mut change,
                Status::Unknown,
                Some("Chopmark stopped while applying this change. Recovery will find out whether it committed.".into()),
            )?;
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
            if let Err(e) = self.resolve(change).await {
                crate::term::Printer::err().error(&format!("Recovery of change {} failed: {e}", candidate.id));
            }
        }
        for candidate in self.store.with_status(Status::Unknown)? {
            let lock = self.lock_for(&candidate.id);
            let _guard = lock.lock().await;
            let Some(change) = self.store.get(&candidate.id)? else { continue };
            if change.status != Status::Unknown {
                continue;
            }
            if let Err(e) = self.resolve(change).await {
                crate::term::Printer::err().error(&format!("Recovery of change {} failed: {e}", candidate.id));
            }
        }
        Ok(())
    }

    /// Decides an unknown or orphaned approved change from the marker, under the change's lock in the database.
    async fn resolve(&self, mut change: Change) -> Result<(), String> {
        let orphan = change.status == Status::Approved;
        {
            let outcome = recover_change(&self.writer, &self.limits, &change, &lock_key(&self.lock_secret, &change)).await;
            let at = now_iso();
            let result = match &outcome {
                RecoveryOutcome::Applied { .. } => "applied",
                RecoveryOutcome::NotApplied(_) => "not applied",
                RecoveryOutcome::Unknown(_) => "unknown",
            };
            change.recovery = Some(Recovery {
                attempts: change.recovery.as_ref().map(|r| r.attempts).unwrap_or(0) + 1,
                last_attempt_at: at.clone(),
                last_result: result.into(),
            });
            match outcome {
                RecoveryOutcome::Applied { transaction_id, transaction_time } => {
                    let read_back = change.attempt.as_ref().and_then(|a| a.read_back.clone());
                    change.execution = Some(Execution {
                        outcome: "applied".into(),
                        transaction_id,
                        transaction_time,
                        row_digests: row_digests_of(&change, read_back.as_ref()),
                        learned_from: "recovery".into(),
                    });
                    change.applied_rows = read_back;
                    let how = if orphan { "Its outcome was never saved" } else { "The reply to COMMIT was lost" };
                    self.set_status(&mut change, Status::Applied, Some(format!("Applied. {how}; recovery took the change lock and found the marker row.")))?;
                }
                RecoveryOutcome::NotApplied(reason) => {
                    let how = if orphan { "Its outcome was never saved" } else { "The reply was lost" };
                    self.set_status(
                        &mut change,
                        Status::NotApplied,
                        Some(format!("Not applied. {how}; recovery took the change lock and found no marker row. {reason}")),
                    )?;
                }
                RecoveryOutcome::Unknown(reason) if orphan => {
                    self.set_status(&mut change, Status::Unknown, Some(format!("Unknown. {reason}")))?;
                }
                RecoveryOutcome::Unknown(reason) => {
                    change.status_reason = Some(format!("Unknown. {reason}"));
                    change.updated_at = at;
                    self.store.save(&change)?;
                }
            }
        }
        Ok(())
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

/// One table as describe would give it, for the review app's tests: its shown name, each
/// action's reasons (empty when possible), its columns (shown name, changeable, note), and
/// whether it was found.
#[cfg(test)]
pub(crate) type SampleTable<'a> = (&'a str, [Vec<&'a str>; 3], Vec<(&'a str, bool, Option<&'a str>)>, bool);

/// A describe answer made of sample tables, for the review app's tests.
#[cfg(test)]
pub(crate) fn describe_sample(tables: Vec<SampleTable>) -> Describe {
    let action = |reasons: &Vec<&str>| DescribeAction { possible: reasons.is_empty(), reasons: reasons.iter().map(|r| r.to_string()).collect() };
    Describe {
        database: "app on h:1".into(),
        tables: tables
            .into_iter()
            .map(|(table, [u, i, d], columns, found)| DescribeTable {
                table: table.into(),
                unseen: Vec::new(),
                supported: u.is_empty(),
                reasons: u.iter().map(|r| r.to_string()).collect(),
                actions: DescribeActions { update: action(&u), insert: action(&i), delete: action(&d) },
                primary_key: vec!["id".into()],
                columns: columns
                    .into_iter()
                    .map(|(name, changeable, note)| DescribeColumn {
                        name: name.into(),
                        unseen: Vec::new(),
                        type_name: "text".into(),
                        nullable: true,
                        primary_key: None,
                        changeable,
                        note: note.map(str::to_string),
                        on_insert: None,
                    })
                    .collect(),
                extensions: Vec::new(),
                found,
            })
            .collect(),
        limits: DescribeLimits { rows_per_change: 500, read_rows: 1000, read_bytes: 1, read_timeout_ms: 1 },
        how_to_change: HOW_TO_CHANGE,
        granted_to_everyone: GrantedToEveryone::default(),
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
        let config: Config = serde_json::from_value(serde_json::json!({
            "version": 1,
            "createdAt": "2026-12-18T00:00:00.000Z",
            "database": { "label": "app on 127.0.0.1:1", "host": "127.0.0.1", "port": "1", "database": "app", "databaseOid": "1", "systemIdentifier": "1", "serverVersion": "16", "installationId": "00000000-0000-4000-8000-000000000000" },
            "readerUrl": reader_url,
            "writerUrl": reader_url,
            "roles": { "reader": "r", "writer": "w" },
            "tables": [],
            "port": 7420,
            "tokenSha256": "00",
            "passphrase": { "algorithm": "scrypt", "N": 1024, "r": 8, "p": 1, "keyLength": 32, "salt": "AAAAAAAAAAAAAAAAAAAAAA==", "hash": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" },
            "approverLabel": "tests",
            "retentionDays": 30,
            "lockSecret": "secret",
            "operator": "op"
        }))
        .unwrap();
        ChangeService::new(config, Limits::default(), &dir, "http://localhost:7420".into(), GrantedToEveryone::from_access(&Access::default())).unwrap()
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
        a.digest = "a".repeat(64);
        let mut b = crate::store::tests::sample("00000000-0000-4000-8000-0000000000b2", Status::Pending, "2026-12-18T00:00:00.000Z");
        b.digest = "b".repeat(64);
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
        assert_eq!(service.rows_estimate("public", "t").await, None);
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
        assert_eq!(service.rows_estimate("public", "t").await, None);
        assert!(started.elapsed() < Duration::from_millis(200), "skipped at once, not after the timeout");
        drop(all);
    }
}
