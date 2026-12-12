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
use crate::model::{Attempt, Authorisation, Change, Execution, HistoryEntry, Operation, OrderedMap, Recovery, Status, can_transition, change_digest, key_text};
use crate::pg::{Cell, Conn, ConnInfo};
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
struct DescribeColumn {
    name: String,
    #[serde(rename = "type")]
    type_name: String,
    nullable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    primary_key: Option<bool>,
    changeable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    note: Option<String>,
}

#[derive(Serialize)]
struct DescribeTable {
    table: String,
    supported: bool,
    reasons: Vec<String>,
    primary_key: Vec<String>,
    columns: Vec<DescribeColumn>,
    /// The extensions whose code runs when a row is updated, treated as built in (design section 19).
    extensions: Vec<String>,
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
    tables: Vec<DescribeTable>,
    limits: DescribeLimits,
    how_to_change: &'static str,
    granted_to_everyone: GrantedToEveryone,
}

const HOW_TO_CHANGE: &str = "Call propose with one table, up to the row limit of operations ({\"key\": {primary key column: text}, \"set\": {column: text or null}}), and one sentence of reason. \
Values are Postgres text exactly as read returns them: the type's own output, so a boolean is t or f and char(n) keeps its padding; primary keys must match that text exactly. \
Nothing is written until a person approves on the review page. \
In read, name tables with their schema (public.customers): read runs with search_path set to pg_catalog, pg_temp.";

impl ChangeService {
    pub fn new(config: Config, limits: Limits, dir: &Path, base_url: String, granted: GrantedToEveryone) -> Result<ChangeService, String> {
        let reader = config.reader()?;
        let writer = config.writer()?;
        let lock_secret = config.lock_secret.clone().ok_or("The configuration has no secret for the database lock keys; serve makes one before it starts.")?;
        let work = limits.max_concurrent_database_work.clamp(1, 1024) as usize;
        let expected = Expected {
            reader: config.roles.reader.clone(),
            writer: config.roles.writer.clone(),
            // serve refuses a configuration without it before this is made; an empty name
            // matches no role, so every membership and every marker owner would be refused.
            operator: config.operator.clone().unwrap_or_default(),
            chosen: config.tables.iter().map(|t| (t.schema.clone(), t.name.clone())).collect(),
        };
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
        let mut conn =
            Conn::connect(&self.reader, "describe", Duration::from_secs(10)).await.map_err(|e| Refusal(format!("Could not read the catalogs: {e}")))?;
        conn.set_catalog_budget(self.limits.catalog_max_bytes);
        let mut tables = Vec::new();
        for settings in &self.config.tables {
            let info = match read_table(&mut conn, &settings.schema, &settings.name).await {
                Ok(i) => i,
                Err(e) => {
                    conn.close().await;
                    return Err(Refusal(format!("Could not read the catalogs: {e}")));
                }
            };
            let compat = compatibility(info.as_ref(), &self.expected.chosen);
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
                                name: c.name.to_string(),
                                type_name: c.type_name.clone(),
                                nullable: !c.not_null,
                                primary_key: info.is_primary_key(c.name.as_str()).then_some(true),
                                changeable,
                                note,
                            }
                        })
                        .collect()
                })
                .unwrap_or_default();
            tables.push(DescribeTable {
                table: table_label(&settings.schema, &settings.name),
                supported: compat.supported,
                reasons: compat.reasons,
                primary_key: info.as_ref().map(|i| i.primary_key.iter().map(|p| p.to_string()).collect()).unwrap_or_default(),
                columns,
                extensions: info.as_ref().map(crate::catalog::extension_places).unwrap_or_default(),
            });
        }
        conn.close().await;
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

    fn preview_context<'a>(&'a self, on_access: &'a (dyn Fn(&Access) + Sync)) -> PreviewContext<'a> {
        PreviewContext {
            writer: &self.writer,
            tables: &self.config.tables,
            limits: &self.limits,
            database: &self.config.database,
            expected: &self.expected,
            on_access,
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

    pub async fn propose(&self, args: &Value) -> Result<ProposalResult, Refusal> {
        let input = parse_input(args.get("table"), args.get("reason"), args.get("operations"), &self.limits)?;
        self.room_for_one_more()?;
        let permit = self.agent_permit()?;
        let note = |access: &Access| self.note_access(access);
        let content = preview_change(
            &self.preview_context(&note),
            input,
            PreviewOptions { kind: "change", undo_of: None, expected_before: None, expected_shape: None, table: None },
            Some(permit),
        )
        .await?;
        let change = self.create(content)?;
        Ok(proposal_result(&change, self.view(&change)))
    }

    pub async fn propose_undo(&self, id: Option<&Value>, reason: Option<&Value>) -> Result<ProposalResult, Refusal> {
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
        let index: HashMap<&str, usize> = original.columns.iter().enumerate().map(|(i, c)| (c.name.as_str(), i)).collect();
        let operations: Vec<Operation> = original
            .rows
            .iter()
            .map(|row| Operation {
                key: row.after_key.clone(),
                set: OrderedMap(
                    row.asked.keys().map(|column| (column.clone(), index.get(column.as_str()).and_then(|i| row.before.get(*i).cloned().flatten()))).collect(),
                ),
            })
            .collect();
        let mut expected_before: HashMap<String, Vec<Cell>> = HashMap::new();
        for (row, applied) in original.rows.iter().zip(applied_rows) {
            expected_before.insert(key_text(&original.primary_key, &row.after_key), applied);
        }
        let input = PreviewInput { table: Value::String(format!("{}.{}", original.table.schema, original.table.name)), reason: text, operations };
        let note = |access: &Access| self.note_access(access);
        let content = preview_change(
            &self.preview_context(&note),
            input,
            PreviewOptions {
                kind: "undo",
                undo_of: Some(original.id.clone()),
                expected_before: Some(expected_before),
                expected_shape: Some(original.shape.clone()),
                table: Some((original.table.schema.clone(), original.table.name.clone())),
            },
            Some(permit),
        )
        .await?;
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
            ApplyOutcome::Stale(reason) => (Status::Stale, reason),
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
        eprintln!("chopmark: change {} is {}, but saving that failed ({last_error}); Chopmark keeps it and tries again.", change.id, status.as_str());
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

    pub async fn reject(&self, id: &str, digest: &str) -> Result<Change, Decision> {
        let lock = self.lock_for(id);
        let _guard = lock.lock().await;
        let mut change = self.pending_with_digest(id, digest, "rejected")?;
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
                eprintln!("chopmark: recovery of change {} failed: {e}", candidate.id);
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
                eprintln!("chopmark: recovery of change {} failed: {e}", candidate.id);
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
}
