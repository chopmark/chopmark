// The Postgres engine behind the boundary (plan section 2): today's code, called through the
// trait `Engine`. Built once at serve start.

use crate::catalog::{compatibility, identity_difference, read_identity, read_installation_id, read_table, table_label};
use crate::config::{Config, Limits, TableSettings};
use crate::engine::rows::PreviewInput;
use crate::engine::{
    ActionState, ApplyOutcome, Described, Engine, FieldSummary, Family, ListedObject, ObjectSummary, Operations, PingFailed, PreviewOptions, Promise, ProposalInput, ReadAnswer,
    Reason, RecoveryOutcome, StartReport, Work, answer_text,
};
use crate::model::{Action, Attempt, Cell, Change, DatabaseIdentity, Operation, OrderedMap, TableName, key_text};
use crate::pg::{Conn, ConnInfo};
use crate::preview::{PreviewContext, preview_change};
use crate::marker::SealState;
use crate::privileges::{Access, Expected, problem_parts, public_lines};
use crate::refusal::Refusal;
use super::describe::{self, GrantedToEveryone};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// The Postgres engine: today's code, behind the boundary. Built once at serve start.
pub struct PostgresEngine {
    pub(super) reader: ConnInfo,
    pub(super) writer: ConnInfo,
    /// The secret the database lock keys are derived with (design section 17).
    pub(super) lock_secret: String,
    pub(super) limits: Limits,
    /// The tables init chose, with what it granted on each.
    pub(super) tables: Vec<TableSettings>,
    /// The database Chopmark was set up for.
    pub(super) database: DatabaseIdentity,
    /// Who the roles are and which tables they were given.
    pub(super) expected: Expected,
    /// What the roles can reach because everyone can, as last checked.
    pub(super) granted: Mutex<GrantedToEveryone>,
    /// When read last asked what the roles can reach, without finding a problem.
    pub(super) last_read_check: Mutex<Option<Instant>>,
    /// The configuration says this installation is sealed (ruling A3).
    pub(super) marker_sealed: bool,
    /// When init last put a lost seal column back (ruling B1).
    pub(super) marker_lost_at: Option<String>,
    /// The seal state serve start, apply or recovery last saw under its lock, and when (ms since
    /// 1970), for the Database page (ruling P2-2, audit P2A-10). None until serve start has looked.
    pub(super) seal_seen: Mutex<Option<(SealState, i64)>>,
}

impl PostgresEngine {
    /// Keeps what a check found everyone may reach, for describe.
    fn note_access(&self, access: &Access) {
        *self.granted.lock().expect("granted") = GrantedToEveryone::from_access(access);
    }

    /// Keeps the seal state a check saw, and when, for the Database page.
    fn note_seal(&self, state: SealState) {
        *self.seal_seen.lock().unwrap_or_else(|e| e.into_inner()) = Some((state, crate::util::now_ms()));
    }

    /// What the Database page says of the seal column, as last seen, and when it was seen:
    /// release 0.3.0's table, or a lost column; nothing on a sealed table. A column dropped
    /// since is seen by the next serve start, apply or recovery round (audit P2A-10).
    pub fn marker_note(&self) -> Option<(&'static str, i64)> {
        (*self.seal_seen.lock().unwrap_or_else(|e| e.into_inner())).and_then(|(state, at)| crate::marker::note(state).map(|said| (said, at)))
    }
}

/// Ruling C2 of round P3, at serve start: the refusal when server_version_num could not be read
/// (`num` 0), or when a role's login named another major version than it, or none; None when
/// every login and server_version_num agree.
fn start_version_refusal(logins: &[Option<&str>], num: u32) -> Option<crate::term::Refusal> {
    let first = if num == 0 { crate::pg::VERSION_UNREAD.to_string() } else { logins.iter().find_map(|login| crate::pg::version_disagreement(*login, num))? };
    Some(crate::term::Refusal(crate::term::error(&first, &format!("Chopmark will not start. {}", crate::pg::VERSION_HINT))))
}

/// Ruling F3 of round P3, at serve start: Postgres cancelled a check in a session as `role`
/// (SQLSTATE 57014) before Chopmark set time limits of its own there. A setting on the role can do
/// that: the refusal says so, with the statement that lists the role's settings and those that
/// remove them, and (ruling K2) where else to look when the role has none.
fn start_cancelled(error: &crate::pg::PgError, role: &str, database: &str) -> crate::term::Refusal {
    let (said, list, remove) = crate::privileges::cancelled_check(role, database);
    // Ruling K2 of round P3: the cancelled statement need not be the check of the roles.
    let mut out = crate::term::error(&format!("Postgres cancelled one of serve's start-up checks: {error}. Chopmark will not start."), &said);
    out.extend(crate::term::fix(&[
        ("See the role's settings (setdatabase 0: for every database):".to_string(), vec![list]),
        ("Remove them:".to_string(), remove),
        (crate::privileges::CANCELLED_ELSEWHERE.to_string(), Vec::new()),
        ("Start serve again.".to_string(), Vec::new()),
    ]));
    crate::term::Refusal(out)
}

/// The Database page's summary of one table describe gives the agent.
fn summary_of(t: &describe::DescribeTable) -> ObjectSummary {
    let state = |action: Action| {
        let a = t.actions.of(action);
        ActionState {
            possible: a.possible,
            reasons: a
                .reasons
                .iter()
                .map(|r| Reason { text: r.clone(), trigger: t.triggers.iter().find(|(sentence, _)| sentence == r).map(|(_, parts)| parts.clone()) })
                .collect(),
        }
    };
    ObjectSummary {
        shown: t.table.clone(),
        found: t.found,
        actions: [state(Action::Update), state(Action::Insert), state(Action::Delete)],
        fields: t.columns.iter().map(|c| FieldSummary { shown: c.name.clone(), changeable: c.changeable, note: c.note.clone() }).collect(),
    }
}

impl PostgresEngine {
    /// What apply and recovery need for the seal (ruling P2-2).
    fn seal<'a>(&'a self, on_state: &'a (dyn Fn(SealState) + Sync)) -> crate::apply::Seal<'a> {
        crate::apply::Seal { secret: &self.lock_secret, config_sealed: self.marker_sealed, lost_at: self.marker_lost_at.as_deref(), on_state }
    }
}

impl Engine for PostgresEngine {
    fn open(config: &Config, limits: &Limits) -> Result<PostgresEngine, String> {
        let mut reader = ConnInfo::parse(&config.reader_url)?;
        let mut writer = ConnInfo::parse(&config.writer_url)?;
        // Rulings C2 and C4 of round P3: serve's sessions log a refused login, and, once serve
        // start has found the server's version, must name it at login.
        let sessions = std::sync::Arc::new(crate::pg::ServeSessions::default());
        reader.serve = Some(sessions.clone());
        writer.serve = Some(sessions);
        let lock_secret = config.lock_secret.clone().ok_or("The configuration has no secret for the database lock keys; serve makes one before it starts.")?;
        // serve refuses a configuration without an operator before this is made; an empty
        // name matches no role, so every membership and every marker owner would be refused.
        let expected = Expected::new(config.roles.reader.clone(), config.roles.writer.clone(), config.operator.clone().unwrap_or_default(), &config.tables);
        Ok(PostgresEngine {
            reader,
            writer,
            lock_secret,
            limits: limits.clone(),
            tables: config.tables.clone(),
            database: config.database.clone(),
            expected,
            granted: Mutex::new(GrantedToEveryone::from_access(&Access::default())),
            last_read_check: Mutex::new(Some(Instant::now())),
            marker_sealed: config.marker_sealed,
            marker_lost_at: config.marker_lost_at.clone(),
            seal_seen: Mutex::new(None),
        })
    }

    fn id(&self) -> &'static str {
        crate::engine::POSTGRESQL
    }

    fn family(&self) -> Family {
        Family::Rows
    }

    fn promise(&self) -> Promise {
        Promise::EveryRowShown
    }

    /// serve's start-up checks, in release 0.3.0's order: the reader's catalog reads, then
    /// on the writer's connection the identity (a standby refuses), what both roles can
    /// reach, the marker tables, and the installation id only when both pass; then the
    /// identity compared, the marker refusal, the reach refusal.
    async fn check_at_start(&self, config: &Config) -> Result<StartReport, crate::term::Refusal> {
        let limits = &self.limits;
        // Ruling F3 of round P3: a check Postgres cancelled (a statement timeout on the role, most
        // likely) is said with the statements that list and remove the role's settings.
        let database = self.reader.database.as_str();
        let connect_failed = |e: crate::pg::PgError, role: &str| -> crate::term::Refusal {
            if crate::privileges::cancelled(&e) { start_cancelled(&e, role, database) } else { format!("Could not connect as {}: {e}", crate::term::value(role)).into() }
        };
        let mut reader = Conn::connect(&self.reader, "serve check", Duration::from_secs(10)).await.map_err(|e| connect_failed(e, &config.roles.reader))?;
        reader.set_catalog_budget(limits.catalog_max_bytes);
        // Ruling C2 of round P3: what each role's login named as the server's version, compared
        // below with server_version_num before what the roles can reach is asked.
        let reader_login = reader.parameter("server_version").map(str::to_string);
        let mut summary: Vec<ListedObject> = Vec::new();
        let chosen: Vec<(String, String)> = config.tables.iter().map(|t| (t.schema.clone(), t.name.clone())).collect();
        let checked: Result<(), crate::pg::PgError> = async {
            for settings in &config.tables {
                let info = read_table(&mut reader, &settings.schema, &settings.name).await?;
                let compat = compatibility(info.as_ref(), &chosen);
                let (can, why) = crate::catalog::serve_state(&compat, settings);
                summary.push(ListedObject { label: table_label(&settings.schema, &settings.name), can, why, found: info.is_some() });
            }
            Ok(())
        }
        .await;
        reader.close().await;
        checked.map_err(|e| if crate::privileges::cancelled(&e) { start_cancelled(&e, &config.roles.reader, database) } else { e.to_string().into() })?;
        let mut writer = Conn::connect(&self.writer, "serve check", Duration::from_secs(10)).await.map_err(|e| connect_failed(e, &config.roles.writer))?;
        writer.set_catalog_budget(limits.catalog_max_bytes);
        let writer_login = writer.parameter("server_version").map(str::to_string);
        // The identity as the writer reads it (the writer applies changes, and only it may read
        // the installation id); then what both roles can reach (finding 4, section 16.1).
        let expected = &self.expected;
        let writer_info = &self.writer;
        let checked = async {
            let (mut identity, version_num, standby) = read_identity(&mut writer, writer_info).await?;
            if standby {
                return Ok(Err(crate::term::Refusal::from(format!(
                    "Chopmark will not start: {}. Connect it to the primary.",
                    crate::catalog::standby_sentence(&crate::term::label(&identity.label))
                ))));
            }
            // Ruling C2 of round P3: the version is never guessed. Both logins and
            // server_version_num must name the same major version before any check that differs
            // between versions runs.
            if let Some(refused) = start_version_refusal(&[reader_login.as_deref(), writer_login.as_deref()], version_num) {
                return Ok(Err(refused));
            }
            if let Some(sessions) = &writer_info.serve {
                let _ = sessions.major.set(version_num / 10000);
                // Ruling R25: the version serve start read, for the refused state's Server fact.
                let _ = sessions.version.set(identity.server_version.clone());
            }
            // The owners and the shape of the marker tables are read from the catalogs first;
            // chopmark.installation itself is read only when both are as init made them, so
            // that nothing someone else left there runs (design section 22.11).
            let access = expected.check(&mut writer).await?;
            let marker = crate::marker::check(&mut writer).await?;
            let fit = marker.differences.is_empty() && access.problems.is_empty();
            if fit {
                identity.installation_id = read_installation_id(&mut writer).await?;
            }
            Ok::<_, crate::pg::PgError>(Ok((identity, access, marker, fit)))
        }
        .await;
        writer.close().await;
        // A standby is never the judge (design section 22.6); nor is a server whose version is
        // not known (ruling C2 of round P3).
        let (mut identity, access, checked, fit) =
            checked.map_err(|e| if crate::privileges::cancelled(&e) { start_cancelled(&e, &config.roles.writer, database) } else { e.to_string().into() })??;
        let marker = checked.differences;
        // Not read: the marker or reach refusal below says why; the other values still count here.
        if !fit {
            identity.installation_id = config.database.installation_id.clone();
        }
        if let Some(difference) = config.database.shown_difference(&identity, identity_difference) {
            return Err(format!("This is not the database Chopmark was set up for: {difference}.").into());
        }
        // Recovery reads outcomes from the marker table (design section 18, finding 2).
        if !marker.is_empty() {
            return Err(crate::term::Refusal(crate::marker::serve_refusal(&marker)));
        }
        if !access.problems.is_empty() {
            let (texts, _) = problem_parts(&access.problems);
            let mut said = crate::term::listed_error(
                if crate::privileges::only_settings(&access.problems) {
                    "Chopmark's roles have settings of their own, so it will not start."
                } else {
                    "Chopmark's roles can reach more than the tables they were given, so it will not start."
                },
                &texts,
                "",
                "",
                &[],
            );
            // Ruling F6 of round P3: "A superuser" for what only a superuser can run.
            let steps = crate::privileges::fix_steps(&access.problems);
            if !steps.is_empty() {
                said.extend(crate::term::fix(&steps));
            }
            return Err(crate::term::Refusal(said));
        }
        // What describe tells the agent everyone may reach, until the next check; and the
        // next read's check of the roles counts from now, as release 0.3.0's did from the
        // moment its service was made, straight after these checks.
        self.note_access(&access);
        *self.last_read_check.lock().expect("last check") = Some(Instant::now());
        // The seal (rulings P2-2, A3): on a table without the column serve starts and says so,
        // once; a table release 0.3.0 made works under the released rule, and a sealed
        // installation whose column is gone applies nothing until it is back.
        let state = crate::marker::seal_state(checked.seal_column, config.marker_sealed);
        self.note_seal(state);
        Ok(StartReport {
            server: format!("{} {}", crate::engine::words::POSTGRES.product, identity.server_version),
            identity,
            objects: summary,
            reach_lines: public_lines(&access),
            marker_note: crate::marker::note(state),
        })
    }

    /// Whether the database answers: a new connection as the writer role, `SELECT 1`, within
    /// `timeout` (design section 26.12). The time it took, or why not. Read only; the web
    /// layer bounds how often it runs. As the writer, the role that applies (rulings X1 and Y1
    /// of the page states): the reader is the role the agent's reads use, and a role may end its
    /// own sessions, so a check as the reader could be held failing by the agent.
    async fn ping(&self, timeout: Duration) -> Result<Duration, PingFailed> {
        let started = Instant::now();
        let work = async {
            let mut conn = match Conn::connect(&self.writer, "health", timeout).await {
                Ok(conn) => conn,
                // Ruling F1 of round P3: the server answered, and its login named another version
                // than serve start found. The page says what serve's log said, not "not reachable".
                Err(e) => {
                    return Err(match self.writer.serve.as_ref().and_then(|s| s.version_note_for(&e)) {
                        Some(note) => PingFailed::Refused(note),
                        None => PingFailed::NoAnswer(e.to_string()),
                    });
                }
            };
            conn.set_reply_timeout(Some(timeout));
            let r = conn.simple("SELECT 1").await.map_err(|e| PingFailed::NoAnswer(e.to_string()));
            conn.close().await;
            r.map(|_| ())
        };
        match tokio::time::timeout(timeout, work).await {
            Ok(Ok(())) => Ok(started.elapsed()),
            Ok(Err(e)) => Err(e),
            Err(_) => Err(PingFailed::NoAnswer("no answer".into())),
        }
    }

    /// Whether the reader can log in (rulings X2 and Y1 of the page states): a new connection as
    /// the reader, under a name of its own ("chopmark reader check"), closed once it is open. Only
    /// a login the server refused (`pg::login_refused`) says no; a session ended after it logged
    /// in, or no answer in time, says nothing.
    async fn reader_can_log_in(&self, timeout: Duration) -> Option<bool> {
        match tokio::time::timeout(timeout, Conn::connect(&self.reader, "reader check", timeout)).await {
            Ok(Ok(conn)) => {
                conn.close().await;
                Some(true)
            }
            Ok(Err(e)) if crate::pg::login_refused(&e) => Some(false),
            _ => None,
        }
    }

    /// The catalog reads of describe, as the reader role. The permit (the agent's describe
    /// takes one; the Database page's does not) is held until the reads end.
    /// The catalog reads of describe, the agent's (which holds a permit) and the Database
    /// page's (which does not). Either one, dropped while a statement runs, has it cancelled in
    /// the database before the permit is given back (audit R1-4), so `_cancel_when_dropped` no
    /// longer changes anything on Postgres.
    async fn describe(&self, work: Work<'_>, _cancel_when_dropped: bool) -> Result<Described, Refusal> {
        let describe = self.describe_tables(work.limits, work.permit).await?;
        Ok(Described { for_agent: answer_text(&describe), objects: describe.tables.iter().map(summary_of).collect() })
    }

    /// One read. What the roles can reach is asked again first when the last
    /// check is older than privilegeCheckIntervalMs (design section 16.1).
    async fn read(&self, work: Work<'_>, request: &Value) -> Result<ReadAnswer, Refusal> {
        let interval = Duration::from_millis(work.limits.privilege_check_interval_ms);
        let due = self.last_read_check.lock().expect("last check").is_none_or(|at| at.elapsed() >= interval);
        let (result, access) = crate::read::run_read(&self.reader, work.limits, request.get("sql"), due.then_some(&self.expected), work.permit).await?;
        if let Some(access) = access {
            self.note_access(&access);
            *self.last_read_check.lock().expect("last check") = Some(Instant::now());
        }
        Ok(ReadAnswer { for_agent: answer_text(&result), rows: result.row_count })
    }

    fn parse_proposal(&self, args: &Value, limits: &Limits) -> Result<ProposalInput, Refusal> {
        // Ruling P2-1: at most 20,000 values in one change, counted before any work on the list,
        // with MySQL's limit and words.
        if let Some(refusal) = crate::engine::rows::over_value_limit(args.get("operations")) {
            return Err(refusal);
        }
        crate::engine::rows::parse_input(args.get("table"), args.get("reason"), args.get("operations"), limits).map(ProposalInput::from)
    }

    async fn preview(&self, work: Work<'_>, input: ProposalInput, options: PreviewOptions, numbers: &(dyn Fn(u64) -> Result<(), String> + Sync)) -> Result<Change, Refusal> {
        let Operations::Rows(operations) = input.operations;
        // Ruling P2-1, for every way a change is made (propose counts it before parsing; an undo is
        // made from its record): at most 20,000 values, before any name is looked up or anything
        // connects.
        let values = crate::engine::rows::values_in(&operations);
        if values > crate::engine::rows::MAX_VALUES {
            return Err(Refusal(crate::engine::rows::too_many_values(values)));
        }
        let input = PreviewInput { table: input.object, reason: input.reason, action: input.action, operations };
        let note = |access: &Access| self.note_access(access);
        let ctx = PreviewContext {
            writer: &self.writer,
            tables: &self.tables,
            limits: work.limits,
            database: &self.database,
            expected: &self.expected,
            on_access: &note,
            take_sequence_values: numbers,
        };
        preview_change(&ctx, input, options, work.permit).await
    }

    /// Each undo is a new proposal of the opposite action, and passes the same rules as
    /// that action (design section 23, D7).
    fn undo_proposal(&self, original: &Change, reason: String) -> Result<(ProposalInput, PreviewOptions), Refusal> {
        let applied_rows = match &original.applied_rows {
            Some(rows) if rows.len() == original.rows.len() => rows.clone(),
            _ => return Err(Refusal("Chopmark does not hold the rows as this change wrote them, so it cannot check that they are still true.".into())),
        };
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
                let shape = crate::catalog::TableShape::from_record(&original.shape)
                    .map_err(|e| Refusal(format!("The change's record holds a table shape Chopmark cannot read ({e}).")))?;
                let generated: Vec<bool> = shape.columns.iter().map(|c| c.generated).collect();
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
        let input = ProposalInput {
            object: Value::String(format!("{}.{}", original.table.schema, original.table.name)),
            reason,
            action,
            operations: Operations::Rows(operations),
        };
        let options = PreviewOptions {
            kind: "undo",
            undo_of: Some(original.id.clone()),
            expected_before: (!expected_before.is_empty()).then_some(expected_before),
            expected_shape: Some(original.shape.clone()),
            table: Some((original.table.schema.clone(), original.table.name.clone())),
            whole_row_keys,
            // Built from the record's exact column names (design section 23.17, T6).
            exact_names: true,
        };
        Ok((input, options))
    }

    /// Applies under the change's advisory lock, whose key is derived with the secret
    /// (design section 17), or the earlier key for a change an earlier version approved.
    async fn apply(&self, change: &Change, approver: &str, save_attempt: &mut (dyn FnMut(Attempt) -> Result<(), String> + Send)) -> ApplyOutcome {
        let note = |access: &Access| self.note_access(access);
        let reach = crate::apply::Reach { expected: &self.expected, on_access: &note };
        let key = crate::apply::lock_key(&self.lock_secret, change);
        let seen = |state: SealState| self.note_seal(state);
        let seal = self.seal(&seen);
        crate::apply::apply_change(&self.writer, &self.limits, change, approver, &reach, &seal, &key, |attempt| save_attempt(attempt)).await
    }

    async fn recover(&self, change: &Change) -> RecoveryOutcome {
        let seen = |state: SealState| self.note_seal(state);
        let seal = self.seal(&seen);
        crate::apply::recover_change(&self.writer, &self.limits, change, &seal, &crate::apply::lock_key(&self.lock_secret, change)).await
    }

    /// About how many rows a table holds, as Postgres estimates it (`pg_class.reltuples`),
    /// read by the reader role on a connection of its own (design sections 26.12 and 26.14).
    /// The connection holds one of the agent's permits, which the core took. The whole read,
    /// connecting included, has a hard limit of ESTIMATE_TIMEOUT, whatever the role's
    /// connection string says. None when it cannot be read in time or Postgres has no
    /// estimate. It reads the catalog only and decides nothing.
    async fn size_estimate(&self, object: &TableName, permit: tokio::sync::OwnedSemaphorePermit) -> Option<i64> {
        let _permit = permit;
        let timeout = crate::engine::ESTIMATE_TIMEOUT;
        let read = async {
            let mut conn = Conn::connect(&self.reader, "estimate", timeout).await.ok()?;
            conn.set_reply_timeout(Some(timeout));
            let result = conn
                .query(
                    "SELECT c.reltuples::bigint::text FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2",
                    &[Some(object.schema.as_str()), Some(object.name.as_str())],
                )
                .await
                .ok();
            conn.close().await;
            let n: i64 = result?.rows.first()?.first()?.as_ref()?.parse().ok()?;
            (n >= 0).then_some(n)
        };
        tokio::time::timeout(timeout, read).await.ok().flatten()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn message(kind: u8, body: &[u8]) -> Vec<u8> {
        let mut out = vec![kind];
        out.extend_from_slice(&((body.len() + 4) as u32).to_be_bytes());
        out.extend_from_slice(body);
        out
    }

    fn parameter(name: &str, value: &str) -> Vec<u8> {
        message(b'S', format!("{name}\0{value}\0").as_bytes())
    }

    /// A server that speaks just enough Postgres: it lets the owner in without a password,
    /// answers the session settings, and never answers a catalog query, as a catalog read
    /// waiting on a lock would not. It notes a cancel request for its one backend.
    async fn server_that_never_answers_a_catalog_query() -> (u16, Arc<AtomicBool>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let cancelled = Arc::new(AtomicBool::new(false));
        let noted = cancelled.clone();
        tokio::spawn(async move {
            let mut kept = Vec::new();
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut head = [0u8; 8];
                if socket.read_exact(&mut head).await.is_err() {
                    continue;
                }
                let length = u32::from_be_bytes([head[0], head[1], head[2], head[3]]) as usize;
                let code = u32::from_be_bytes([head[4], head[5], head[6], head[7]]);
                let mut rest = vec![0u8; length - 8];
                let _ = socket.read_exact(&mut rest).await;
                if code == 80877102 {
                    // The cancel request names the backend the login handed out.
                    if rest == [0, 0, 0, 42, 0, 0, 0, 7] {
                        noted.store(true, Ordering::SeqCst);
                    }
                    continue;
                }
                let mut hello = message(b'R', &0i32.to_be_bytes());
                for (name, value) in [("TimeZone", "UTC"), ("DateStyle", "ISO, YMD"), ("IntervalStyle", "iso_8601"), ("client_encoding", "UTF8"), ("standard_conforming_strings", "on"), ("server_version", "16.15")] {
                    hello.extend(parameter(name, value));
                }
                hello.extend(message(b'K', &[0, 0, 0, 42, 0, 0, 0, 7]));
                hello.extend(message(b'Z', b"I"));
                let _ = socket.write_all(&hello).await;
                tokio::spawn(async move {
                    loop {
                        let mut head = [0u8; 5];
                        if socket.read_exact(&mut head).await.is_err() {
                            return;
                        }
                        let length = u32::from_be_bytes([head[1], head[2], head[3], head[4]]) as usize;
                        let mut body = vec![0u8; length - 4];
                        if socket.read_exact(&mut body).await.is_err() {
                            return;
                        }
                        // The session settings (a simple query) are answered; a catalog query
                        // (the extended protocol) never is.
                        if head[0] == b'Q' {
                            let _ = socket.write_all(&[message(b'C', b"SET\0"), message(b'Z', b"I")].concat()).await;
                        }
                    }
                });
                kept.push(());
            }
        });
        (port, cancelled)
    }

    #[tokio::test]
    async fn r1_4_the_agents_describe_dropped_mid_read_is_cancelled_before_its_permit_comes_back() {
        // Audit R1-4: the agent's describe holds one of the agent's permits; dropped while its
        // catalog read runs (the agent went away), the read is cancelled in the database first,
        // and only then is the permit given back (design section 22.4).
        let (port, cancelled) = server_that_never_answers_a_catalog_query().await;
        let mut config = crate::engine::tests::sample_config(&format!("postgresql://r@127.0.0.1:{port}/app?sslmode=disable"));
        config.tables = vec![TableSettings { schema: "public".into(), name: "t".into(), actions: None, sequences: vec![] }];
        let limits = Limits::default();
        let mut engine = PostgresEngine::open(&config, &limits).unwrap();
        // The server lets no password in; only the owner's login takes that (pg.rs, login_allowed).
        engine.reader.login = crate::pg::Login::Owner;
        let permits = Arc::new(tokio::sync::Semaphore::new(1));
        let permit = permits.clone().try_acquire_owned().unwrap();
        let read = engine.describe(Work { limits: &limits, permit: Some(permit) }, false);
        assert!(tokio::time::timeout(std::time::Duration::from_millis(500), read).await.is_err(), "the describe finished; the server never answers it");
        // The permit comes back, and by then the cancel request has been sent.
        let back = tokio::time::timeout(std::time::Duration::from_secs(5), permits.acquire()).await;
        assert!(back.is_ok(), "the permit did not come back");
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
        while !cancelled.load(Ordering::SeqCst) && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert!(cancelled.load(Ordering::SeqCst), "the catalog read was not cancelled in the database");
    }

    #[tokio::test]
    async fn c2_a_later_session_whose_login_names_another_version_than_serve_start_found_is_refused() {
        // Ruling C2 of round P3, with D1: the call is refused, before anything is sent on the session.
        let (port, _) = server_that_never_answers_a_catalog_query().await;
        let config = crate::engine::tests::sample_config(&format!("postgresql://r@127.0.0.1:{port}/app?sslmode=disable"));
        let limits = Limits::default();
        let mut engine = PostgresEngine::open(&config, &limits).unwrap();
        engine.reader.login = crate::pg::Login::Owner;
        // The two roles share what serve start found; this server says 16.15 at login.
        assert!(std::sync::Arc::ptr_eq(engine.reader.serve.as_ref().unwrap(), engine.writer.serve.as_ref().unwrap()));
        engine.writer.serve.as_ref().unwrap().major.set(15).unwrap();
        let refused = Conn::connect(&engine.reader, "describe", std::time::Duration::from_secs(5)).await.err().expect("refused");
        assert!(refused.to_string().starts_with("The server named Postgres 16.15 at login, but serve found Postgres 15 when it started."), "{refused}");
        // A refused call keeps the server's words for the agent.
        let said = engine.describe(Work { limits: &limits, permit: None }, false).await.err().expect("refused").0;
        assert!(said.contains("serve found Postgres 15"), "{said}");
    }

    #[test]
    fn c2_serve_start_refuses_an_unread_or_disagreeing_version_naming_both() {
        let said = |logins: &[Option<&str>], num: u32| start_version_refusal(logins, num).map(|r| crate::term::render(&r.0, crate::term::Style::PLAIN));
        assert_eq!(said(&[Some("16.15"), Some("16.15")], 160015), None);
        let unread = said(&[Some("16.15"), Some("16.15")], 0).unwrap();
        assert!(unread.starts_with("chopmark: Chopmark could not read the server's version.\n"), "{unread}");
        assert!(unread.contains("Chopmark will not start."), "{unread}");
        let stale = said(&[Some("14.12"), Some("14.12")], 160015).unwrap();
        let joined = stale.split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(joined.starts_with("chopmark: The server named Postgres 14.12 at login, but its server_version_num is 160015 (Postgres 16)."), "{stale}");
        // Either role's login counts.
        assert!(said(&[Some("16.15"), None], 160015).unwrap().contains("named no version at login"));
    }

    #[test]
    fn k2_a_cancelled_start_up_check_names_no_check_it_cannot_know_and_says_where_else_to_look() {
        let error = crate::pg::PgError::Db(crate::pg::DbError { severity: "ERROR".into(), code: "57014".into(), message: "canceling statement due to statement timeout".into(), detail: None });
        let text = crate::term::render(&start_cancelled(&error, "chopmark_writer", "app").0, crate::term::Style::PLAIN);
        let joined = text.split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(joined.starts_with("chopmark: Postgres cancelled one of serve's start-up checks: canceling statement due to statement timeout"), "{text}");
        assert!(!joined.contains("check of Chopmark's roles"), "{text}");
        // After the role-setting fix, one sentence on where else a time limit can come from.
        assert!(
            joined.contains("IN DATABASE \"app\" RESET ALL; 3. If that list is empty, look at statement_timeout on the database and in the server's settings. 4. Start serve again."),
            "{text}"
        );
    }
}
