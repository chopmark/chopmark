// The MySQL engine behind the boundary (plan sections 2 and 6). Built once at serve start
// from the configuration; connects to nothing until asked.

use super::catalog::{self, read_table, support};
use super::conn::{self, Account};
use super::grants::{self, Expected};
use super::sql::table_label;
use super::url::{MySqlUrl, Place};
use crate::config::{Config, Limits, Roles, TableSettings};
use crate::engine::{ApplyOutcome, Described, Engine, Family, ListedObject, PreviewOptions, Promise, ProposalInput, ReadAnswer, RecoveryOutcome, StartReport, Work};
use crate::model::{Action, Attempt, Cell, Change, DatabaseIdentity, Operation, OrderedMap, TableName, key_text};
use crate::refusal::Refusal;
use crate::term::value;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub struct MySqlEngine {
    pub(super) reader: Account,
    pub(super) writer: Account,
    pub(super) limits: Limits,
    pub(super) tables: Vec<TableSettings>,
    pub(super) chosen: Vec<(String, String)>,
    pub(super) database: DatabaseIdentity,
    pub(super) roles: Roles,
    pub(super) reader_expected: Expected,
    pub(super) writer_expected: Expected,
    /// What each account may see in information_schema (audit M4-5).
    pub(super) reader_visible: grants::Visible,
    pub(super) writer_visible: grants::Visible,
    /// When read last asked what the reader can reach, without finding a problem.
    pub(super) last_read_check: Mutex<Option<Instant>>,
    /// The columns and indexes of each chosen table, as Chopmark last read them (serve start,
    /// describe, each read's own connection): what the narrow read is checked against before
    /// any connection (ruling R3-1). None: no such table was found.
    pub(super) read_shapes: std::sync::Arc<Mutex<HashMap<(String, String), Option<super::narrow::Shape>>>>,
    /// The look Chopmark takes at a table again after a refusal that rested on its last look
    /// (ruling R4-7): one at a time.
    pub(super) looker: std::sync::Arc<super::read::Looker>,
    /// The server keeps table and database names without case (lower_case_table_names is 1 or
    /// 2), read at serve start: a name in another case is then the same table (addendum B5).
    pub(super) fold_names: std::sync::atomic::AtomicBool,
    /// One connection per account for KILLs and the watch of killed threads (wire.rs, Control).
    pub(super) reader_control: std::sync::Arc<super::wire::Control>,
    pub(super) writer_control: std::sync::Arc<super::wire::Control>,
    /// How often recovery reads each unknown change (ruling R3-4).
    pub(super) pace: Pace,
    /// Connections that hold a change's named lock until the change's outcome is saved (ruling
    /// R4-3): recovery's, and an apply's that read the marker row itself. Let go by
    /// `outcome_saved`, or at the start of the change's next recovery round.
    pub(super) held: Mutex<HashMap<String, super::wire::Conn>>,
    /// The session an apply of a change may have left on the server (its COMMIT outcome unknown,
    /// or its connection lost before COMMIT and the thread still listed): ended by a guarded KILL
    /// in each recovery round until MySQL no longer lists it (ruling R4-4). In memory only: after
    /// a restart of serve the session is not known, and the writer's wait_timeout of 60 s ends it.
    pub(super) left_sessions: Mutex<HashMap<String, super::wire::CancelKey>>,
    /// The configuration's lock_secret: the key of the seals on marker rows and on the mark
    /// init put in chopmark.applied (marker.rs). Never sent anywhere.
    pub(super) lock_secret: String,
    /// Where the server is, as a person reads it: "app on localhost (socket)".
    label_place: String,
    /// The changes this process proposed (previewed) and has not begun to apply (ruling E7): only
    /// of these does the apply know that this process has not tried to apply them before. Bounded
    /// (audit M8-9): an id leaves when its change is applied or reaches any final state, and the
    /// oldest go past twice the pending limit (a change that lost its id is only said of more
    /// cautiously, as one this process may have tried).
    proposed_here: Mutex<ProposedHere>,
}

/// A database label as the record and the pages show it.
pub fn label_of(url: &MySqlUrl, database: &str) -> (String, String, String) {
    match &url.place {
        Place::Socket { path, .. } => (format!("{database} on localhost (socket)"), path.clone(), String::new()),
        Place::Tls { host, port, .. } => (format!("{database} on {host}:{port}"), host.clone(), port.to_string()),
    }
}

impl MySqlEngine {
    /// Keeps a connection that holds the change's named lock until the change's outcome is saved
    /// (ruling R4-3). One that was kept before for the change is let go first.
    pub(super) fn hold_until_saved(&self, change_id: &str, conn: super::wire::Conn) {
        let old = self.held.lock().expect("held").insert(change_id.to_string(), conn);
        if let Some(old) = old {
            let_go(old);
        }
    }

    /// The change's outcome is saved (or will not be): the connection kept for it, if any, is
    /// closed, and with it the change's named lock.
    pub fn outcome_saved(&self, change_id: &str) {
        let conn = self.held.lock().expect("held").remove(change_id);
        if let Some(conn) = conn {
            let_go(conn);
        }
    }

    /// The session an apply of the change may have left on the server (ruling R4-4).
    pub(super) fn remember_left_session(&self, change_id: &str, key: super::wire::CancelKey) {
        self.left_sessions.lock().expect("left sessions").insert(change_id.to_string(), key);
    }

    pub(super) fn left_session(&self, change_id: &str) -> Option<super::wire::CancelKey> {
        self.left_sessions.lock().expect("left sessions").get(change_id).cloned()
    }

    pub(super) fn forget_left_session(&self, change_id: &str) {
        self.left_sessions.lock().expect("left sessions").remove(change_id);
    }

    /// Whether this process proposed the change and has not begun to apply it before (ruling
    /// E7); asked once, by the apply that holds the change's lock.
    pub(super) fn first_apply(&self, change_id: &str) -> bool {
        self.forget_proposed(change_id)
    }

    /// Takes a change out of `proposed_here` (audit M8-9); whether it was there.
    pub fn forget_proposed(&self, change_id: &str) -> bool {
        self.proposed_here.lock().expect("proposed here").forget(change_id)
    }

    fn note_proposed(&self, change_id: &str) {
        self.proposed_here.lock().expect("proposed here").note(change_id);
    }

    /// Keeps what the narrow read checks of each table read now.
    pub(super) fn remember_shapes(&self, read: impl Iterator<Item = ((String, String), Option<super::narrow::Shape>)>) {
        let mut shapes = self.read_shapes.lock().expect("shapes");
        for (key, shape) in read {
            shapes.insert(key, shape);
        }
    }

    /// Chopmark's accounts as a trigger's DEFINER writes them.
    pub(super) fn own_definers(&self) -> Vec<String> {
        let host = self.roles.host.clone().unwrap_or_else(|| "localhost".into());
        vec![format!("{}@{host}", self.roles.reader), format!("{}@{host}", self.roles.writer)]
    }

    /// The identity of the database a connection reaches now, without the installation id.
    pub(super) fn identity_now(&self, identity: &catalog::Identity) -> DatabaseIdentity {
        DatabaseIdentity {
            label: format!("{} {}", identity.database, self.label_place),
            host: self.database.host.clone(),
            port: self.database.port.clone(),
            database: identity.database.clone(),
            database_oid: String::new(),
            system_identifier: identity.uuid.clone(),
            server_version: identity.version.clone(),
            installation_id: None,
        }
    }

    /// Lists one chosen table for serve's start: what the writer can do now, and why not.
    fn listed(&self, settings: &TableSettings, info: Option<&catalog::TableShape>) -> ListedObject {
        let s = support(info, &self.chosen, &self.own_definers());
        let mut can = Vec::new();
        let mut why: Vec<(Vec<Action>, String)> = Vec::new();
        for action in Action::ALL {
            let mut reasons = s.reasons_for(action);
            if reasons.is_empty()
                && let Some(n) = super::preview::not_granted(settings, action)
            {
                reasons.push(n);
            }
            if reasons.is_empty() {
                can.push(action);
            }
            for reason in reasons {
                match why.iter_mut().find(|(_, r)| *r == reason) {
                    Some((actions, _)) => actions.push(action),
                    None => why.push((vec![action], reason)),
                }
            }
        }
        // `found` makes serve say "it can read the table": true only of a base table (ruling R4-7).
        ListedObject { label: table_label(&settings.schema, &settings.name), can, why, found: info.is_some_and(|i| i.kind.eq_ignore_ascii_case("BASE TABLE")) }
    }

    async fn start_checks(&self, config: &Config) -> Result<StartReport, crate::term::Refusal> {
        let limits = &self.limits;
        let reply = super::preview::reply_deadline(limits.statement_timeout_ms.max(limits.lock_timeout_ms));
        // The reader: who it is, and what it can reach and see (audit M4).
        let mut reader = conn::open(&self.reader, limits.lock_timeout_ms, reply).await.map_err(|e| crate::term::Refusal::from(format!("Could not connect as {}: {e}.", value(&self.roles.reader))))?;
        reader.set_budgets(conn::catalog_budgets(limits.catalog_max_bytes));
        // Ruling R-7: a chosen table that is now a view (or anything but a base table) stops
        // serve, read from the catalog as the reader, before any statement opens it.
        let mut kinds = Vec::new();
        for settings in &config.tables {
            kinds.push(catalog::kind_of(&mut reader, &settings.schema, &settings.name).await.map(|k| (settings, k)));
        }
        let reach = grants::self_check(&mut reader, &self.roles.reader, &self.reader_expected, &self.reader_visible, &[]).await;
        // The reader's connection limit, as its own session reads it (ruling R4-7, audit M6-56):
        // too small for the permits serve runs with, the reads could not connect and a KILL could
        // not be sent. A larger limit is accepted (addendum C5).
        let reader_limit = conn::rows(&mut reader, "SELECT @@session.max_user_connections").await;
        reader.close().await;
        for kind in kinds {
            match kind {
                Ok((settings, Some(kind))) if !catalog::is_base_table(&kind) => return Err(not_a_table_now(&settings.schema, &settings.name, &kind)),
                Ok(_) => {}
                Err(e) => return Err(crate::term::Refusal::from(format!("Could not read what kind of object each table given to Chopmark is: {}.", conn::catalog_said(&e, limits.catalog_max_bytes)))),
            }
        }
        let problems = reach.map_err(|e| crate::term::Refusal::from(format!("Could not read what {} can reach: {}.", value(&self.roles.reader), conn::catalog_said(&e, limits.catalog_max_bytes))))?;
        if !problems.is_empty() {
            return Err(reach_refusal(&self.roles.reader, &problems));
        }
        let reader_limit = reader_limit.map_err(|e| crate::term::Refusal::from(format!("Could not read the connection limit of {}: {e}.", value(&self.roles.reader))))?;
        let reader_limit = reader_limit.first().and_then(|r| r.first().cloned().flatten()).and_then(|v| v.parse::<u64>().ok());
        if let Some((first, read, fix)) = reader_limit_refusal(&self.roles.reader, reader_limit, limits.max_concurrent_database_work) {
            return Err(crate::term::Refusal(crate::term::listed_error(&first, &[read], &fix, "", &[])));
        }
        // The writer: the server, the marker tables, its reach, then the tables.
        let mut writer = conn::open(&self.writer, limits.lock_timeout_ms, reply).await.map_err(|e| crate::term::Refusal::from(format!("Could not connect as {}: {e}.", value(&self.roles.writer))))?;
        writer.set_budgets(conn::catalog_budgets(limits.catalog_max_bytes));
        let checked: Result<Result<StartReport, crate::term::Refusal>, super::wire::WireError> = async {
            let identity = catalog::read_identity(&mut writer).await?;
            if identity.read_only != "0" || identity.super_read_only != "0" {
                return Ok(Err(format!(
                    "Chopmark will not start: the MySQL server is read only (read_only = {}, super_read_only = {}). Connect it to the primary.",
                    identity.read_only, identity.super_read_only
                )
                .into()));
            }
            // Ruling R14 of the owner's decisions (audit M7A-5): MySQL would refuse every write.
            if conn::refuses_statement_format(&mut writer).await? {
                return Ok(Err(crate::term::Refusal(crate::term::error(
                    &format!("{} So Chopmark will not start.", conn::STATEMENT_REFUSED),
                    &format!("{} {}", conn::STATEMENT_WHY, conn::SET_ROW),
                ))));
            }
            let marker = super::marker::check(&mut writer).await?;
            if !marker.is_empty() {
                return Ok(Err(crate::term::Refusal(super::marker::serve_refusal(&marker))));
            }
            // The mark init put in chopmark.applied (audit M2-2).
            let installation = config.database.installation_id.clone().unwrap_or_default();
            let mark = super::marker::read_mark(&mut writer, &self.lock_secret, &installation, false).await?;
            if let Some(why) = super::marker::untrusted(&mark) {
                return Ok(Err(crate::term::Refusal(crate::term::listed_error(
                    "chopmark.applied is not marked as init marked it, so Chopmark will not start.",
                    &[format!("{why}.")],
                    &format!("{}.", super::marker::REMARK),
                    "",
                    &[],
                ))));
            }
            // Each table's shape read under its metadata lock, taken first (audit M5-6), in one
            // read-only transaction.
            let mut shapes = Vec::new();
            // What the narrow read checks of each table (narrow.rs), read under the same lock.
            let mut for_read = Vec::new();
            writer.start_transaction(super::wire::Access::ReadOnly).await?;
            for settings in &config.tables {
                match super::sql::send::select(&mut writer, &super::sql::touch(&settings.schema, &settings.name, false)).await {
                    Ok(_) => {
                        let shape = read_table(&mut writer, &settings.schema, &settings.name).await?;
                        // Ruling R-7, should an object have become a view after the reader's look.
                        if let Some(kind) = shape.as_ref().map(|t| t.kind.clone()).filter(|k| !catalog::is_base_table(k)) {
                            let _ = writer.rollback().await;
                            return Ok(Err(not_a_table_now(&settings.schema, &settings.name, &kind)));
                        }
                        shapes.push(shape);
                        for_read.push(catalog::read_for_read(&mut writer, &settings.schema, &settings.name).await?);
                    }
                    Err(super::wire::WireError::Server(e)) if e.code == 1146 => {
                        shapes.push(None);
                        for_read.push(None);
                    }
                    Err(e) => return Err(e),
                }
            }
            let _ = writer.rollback().await;
            self.remember_shapes(config.tables.iter().zip(for_read).map(|(t, s)| ((t.schema.clone(), t.name.clone()), s)));
            let folds = conn::rows(&mut writer, "SELECT @@lower_case_table_names").await?;
            let folds = folds.first().and_then(|r| r.first().cloned().flatten()).is_some_and(|v| v == "1" || v == "2");
            self.fold_names.store(folds, std::sync::atomic::Ordering::Relaxed);
            let found: Vec<catalog::TableShape> = shapes.iter().flatten().cloned().collect();
            let problems = grants::self_check(&mut writer, &self.roles.writer, &self.writer_expected, &self.writer_visible, &found).await?;
            if !problems.is_empty() {
                return Ok(Err(reach_refusal(&self.roles.writer, &problems)));
            }
            let mut now = self.identity_now(&identity);
            now.installation_id = catalog::read_installation_id(&mut writer).await?;
            if let Some(difference) = config.database.shown_difference(&now, catalog::identity_difference) {
                return Ok(Err(format!("This is not the database Chopmark was set up for: {difference}.").into()));
            }
            let mut objects = Vec::new();
            for (settings, info) in config.tables.iter().zip(&shapes) {
                objects.push(self.listed(settings, info.as_ref()));
            }
            Ok(Ok(StartReport { server: format!("MySQL {}", now.server_version), identity: now, objects, reach_lines: Vec::new(), marker_note: None }))
        }
        .await;
        writer.close().await;
        checked.map_err(|e| crate::term::Refusal::from(conn::catalog_said(&e, limits.catalog_max_bytes)))?
    }
}

/// What serve says when a chosen table is not a table now (ruling R-7).
fn not_a_table_now(schema: &str, name: &str, kind: &str) -> crate::term::Refusal {
    let label = table_label(schema, name);
    crate::term::Refusal(crate::term::listed_error(
        &format!("{label}, a table given to Chopmark, is not a table now, so Chopmark will not start."),
        &[format!("{} now.", catalog::not_a_table(&label, kind))],
        "Put the table back under its name, or run chopmark init --replace (with the same --dir) without it.",
        "",
        &[],
    ))
}

/// Closes a connection that held a change's named lock: politely (COM_QUIT) in a task of its own
/// when there is a runtime, else by dropping its socket. Either way MySQL ends the session, and
/// with it the lock, as soon as it sees the connection go.
fn let_go(conn: super::wire::Conn) {
    if tokio::runtime::Handle::try_current().is_ok() {
        tokio::spawn(conn.close());
    } else {
        conn.destroy();
    }
}

/// The longest recovery waits between two reads of one change it cannot decide (ruling R3-4).
pub const MAX_RECOVERY_GAP: Duration = Duration::from_secs(300);

/// The longest recovery waits between two rounds that could not reach MySQL or could not read
/// the change's marker row (ruling E2): so a change that can be decided once MySQL, or the lock
/// it waits for, is back is judged within about 30 s of that.
pub const MAX_WAITING_GAP: Duration = Duration::from_secs(30);

/// What kind of round recovery had (rulings R3-4, R4-8; audit M6-15, M6-16; review R6b-13). The
/// growing interval and the "cannot decide" sentence are keyed on it, never on the reason's text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Round {
    /// Chopmark read the change's marker row (and its rows, where they could decide) under the
    /// change's lock, and what it read does not decide the change.
    Read,
    /// Chopmark could not reach MySQL, or the conversation broke.
    Unreachable,
    /// Chopmark reached MySQL but could not read the marker row: a lock (the change's own, the
    /// marker row's, a table's), a read-only server, marker tables or a database that are not
    /// as recorded. Its reason says what it waits for.
    Waiting,
}

/// How often recovery reads each unknown change (ruling R3-4, audit M5-3), and what its reason
/// says (rulings R3-5, R4-8). A change whose rounds were of one kind three times in a row is read
/// again at a growing interval: twice the recovery interval, then doubling each round, at most
/// MAX_RECOVERY_GAP for rounds that read the marker row, and at most MAX_WAITING_GAP for rounds
/// that could not reach MySQL or could not read it (ruling E2); another kind starts again at the
/// recovery interval. Only rounds that read
/// the marker row and found it does not decide (Round::Read) lead to "Chopmark cannot decide this
/// from the database"; once said, it is said by every later round of that kind, also after a
/// restart of serve, which reads it from the record (`judged`'s `said`). The interval itself is
/// kept in memory: a restart starts every change at the recovery interval again (ruling R3-4).
/// A change waiting for MySQL to be reachable is read at once in the first round after any
/// round of recovery reached MySQL again (review R6b-13).
pub struct Pace {
    base: Duration,
    changes: Mutex<HashMap<String, Paced>>,
    /// When a round of recovery last reached MySQL.
    reached: Mutex<Option<Instant>>,
}

struct Paced {
    kind: Round,
    same: u32,
    gap: Duration,
    due: Option<Instant>,
    /// When it was last judged.
    at: Instant,
    /// "Cannot decide" was said of this change (by this process, or as its record says).
    cannot: bool,
}

impl Pace {
    pub fn new(base: Duration) -> Pace {
        Pace { base, changes: Mutex::new(HashMap::new()), reached: Mutex::new(None) }
    }

    /// Whether the change is to be read this round. A round comes every base interval, a little
    /// late; a change is due from half an interval before its time.
    pub fn due(&self, id: &str) -> bool {
        self.due_at(id, Instant::now())
    }

    fn due_at(&self, id: &str, now: Instant) -> bool {
        let reached = *self.reached.lock().expect("pace");
        match self.changes.lock().expect("pace").get(id) {
            // Unreachable before, and MySQL has been reached since: at once.
            Some(p) if p.kind == Round::Unreachable && reached.is_some_and(|r| r > p.at) => true,
            Some(p) => match p.due {
                Some(due) => now + self.base / 2 >= due,
                None => true,
            },
            None => true,
        }
    }

    /// A round of recovery reached MySQL.
    pub fn reached(&self) {
        self.reached_at(Instant::now());
    }

    fn reached_at(&self, now: Instant) {
        *self.reached.lock().expect("pace") = Some(now);
    }

    /// Records an "unknown" of this kind with its reason, and gives the reason as the change then
    /// says it. `said`: the change's record already says that Chopmark cannot decide it (read
    /// only when this process has not judged the change yet, after a restart).
    pub fn judged(&self, id: &str, kind: Round, reason: String, said: bool) -> String {
        self.judged_at(id, kind, reason, said, Instant::now())
    }

    fn judged_at(&self, id: &str, kind: Round, reason: String, said: bool, now: Instant) -> String {
        let mut changes = self.changes.lock().expect("pace");
        let p = changes.entry(id.to_string()).or_insert(Paced { kind, same: 0, gap: self.base, due: None, at: now, cannot: said });
        if p.kind == kind {
            p.same += 1;
        } else {
            p.kind = kind;
            p.same = 1;
            p.gap = self.base;
            p.due = None;
        }
        p.at = now;
        if p.same >= 3 {
            let ceiling = match kind {
                Round::Read => MAX_RECOVERY_GAP,
                Round::Unreachable | Round::Waiting => MAX_WAITING_GAP,
            };
            p.gap = if p.same == 3 { self.base.saturating_mul(2) } else { p.gap.saturating_mul(2) }.min(ceiling);
            p.due = Some(now + p.gap);
        }
        match kind {
            // Ruling R12 of the owner's decisions: a reason that says by itself, at its start, that
            // Chopmark cannot decide (a marker row with the right seal after a COMMIT Chopmark did
            // not see answered with the server's OK) says so from the first round, as it is.
            Round::Read if reason.starts_with(crate::engine::words::CANNOT_DECIDE) => {
                p.cannot = true;
                reason
            }
            Round::Read if p.same >= 3 || p.cannot => {
                p.cannot = true;
                cannot_decide(&reason)
            }
            // Audit M7-15: a round that could not read says what stops it, and keeps in the record
            // that the change could not be decided before, so a restart in such rounds keeps it.
            _ if p.cannot => format!("{reason} {WAS_UNDECIDED}"),
            _ => reason,
        }
    }

    pub fn forget(&self, id: &str) {
        self.changes.lock().expect("pace").remove(id);
    }
}

/// What a round that could not read adds to the reason of a change Chopmark could not decide
/// before (audit M7-15); `undecided_before` finds it after a restart.
pub const WAS_UNDECIDED: &str = "Before this round, Chopmark could not decide this change from what it read in the database.";

/// Whether a MySQL change's record says that Chopmark could not decide it: in a round that read
/// (CANNOT_DECIDE), or before a round that could not (WAS_UNDECIDED).
pub fn undecided_before(engine_id: Option<&str>, reason: Option<&str>) -> bool {
    // Ruling R29: WAS_UNDECIDED is read where the pace writes it, at the reason's end, never from
    // the words found anywhere in a reason that quotes key text.
    crate::engine::words::cannot_decide(engine_id, reason) || (engine_id == Some(crate::engine::MYSQL) && reason.is_some_and(|r| r.ends_with(WAS_UNDECIDED)))
}

/// An unknown change's reason once recovery has read its marker row and its rows three rounds in
/// a row and they did not decide it (rulings R3-5, R4-8; audit M5-4, M6-16): recovery is not
/// going to settle it by waiting, and a person must look.
fn cannot_decide(reason: &str) -> String {
    let look = if reason.contains("A person must look") { "" } else { " A person must look at what stops it, named below." };
    // The words are words.rs's, so the page and a closed change take out exactly this sentence of
    // looking again (ruling R29).
    use crate::engine::words::{CANNOT_DECIDE, PACE_LOOKS_AGAIN, PACE_READ};
    format!("{CANNOT_DECIDE}: {PACE_READ} {PACE_LOOKS_AGAIN}{look} {reason}")
}

/// What serve says when the reader's connection limit is too small for the permits it runs with
/// (ruling R4-7, addendum C5): the reads take up to `permits` connections, the KILL that ends a
/// read one more, and one is to spare. `limit`: @@session.max_user_connections of the reader, 0
/// for no limit; None when it could not be read. The first line, what was read, and what to do.
pub fn reader_limit_refusal(reader: &str, limit: Option<u64>, permits: u64) -> Option<(String, String, String)> {
    let needed = permits.saturating_add(2);
    let reader = value(reader);
    let limit = match limit {
        None => {
            return Some((
                format!("Chopmark could not read how many connections its account {reader} may hold at once, so Chopmark will not start."),
                "MySQL gave no number for the session value max_user_connections.".to_string(),
                String::new(),
            ));
        }
        Some(0) => return None,
        Some(n) if n >= needed => return None,
        Some(n) => n,
    };
    let lower = if limit > 2 { format!(", or set maxConcurrentDatabaseWork to {} or less", limit - 2) } else { String::new() };
    Some((
        format!("Chopmark's account {reader} may hold too few connections at once for this configuration, so Chopmark will not start."),
        format!(
            "MySQL lets {reader} hold {limit} connections at once (MAX_USER_CONNECTIONS, as its own session reads it), and maxConcurrentDatabaseWork is {permits}, which needs {needed}: one for each read at once, one for the KILL that ends a read past its time limit, and one to spare."
        ),
        format!("Run chopmark init --replace, which makes the accounts again with a limit of maxConcurrentDatabaseWork plus 2 and keeps pending changes and history{lower}."),
    ))
}

/// What serve says when an account can reach more or less than init granted.
fn reach_refusal(account: &str, problems: &[grants::Problem]) -> crate::term::Refusal {
    let texts: Vec<String> = problems.iter().map(|p| format!("{}.", p.text)).collect();
    let fixes: Vec<String> = problems.iter().filter_map(|p| p.fix.clone()).collect();
    crate::term::Refusal(crate::term::listed_error(
        &format!("Chopmark's account {} can reach more or less than init grants it, so Chopmark will not start.", value(account)),
        &texts,
        "",
        if fixes.is_empty() { "" } else { "An administrator can remove that:" },
        &fixes,
    ))
}

impl Engine for MySqlEngine {
    fn open(config: &Config, limits: &Limits) -> Result<MySqlEngine, String> {
        let host = config.roles.host.clone();
        let reader = Account::new(&config.reader_url, host.clone())?.with_role(super::settings::Role::Reader);
        let writer = Account::new(&config.writer_url, host)?.with_role(super::settings::Role::Writer);
        let lock_secret = config.lock_secret.clone().ok_or("The configuration has no secret for the seals of Chopmark's marker rows; init writes one.")?;
        let (_, _, _) = label_of(reader.spec.url(), &config.database.database);
        let label_place = match &writer.spec.url().place {
            Place::Socket { .. } => "on localhost (socket)".to_string(),
            Place::Tls { host, port, .. } => format!("on {host}:{port}"),
        };
        let reader_control = super::wire::Control::new(reader.spec.clone());
        let writer_control = super::wire::Control::new(writer.spec.clone());
        Ok(MySqlEngine {
            reader,
            writer,
            limits: limits.clone(),
            tables: config.tables.clone(),
            chosen: config.tables.iter().map(|t| (t.schema.clone(), t.name.clone())).collect(),
            database: config.database.clone(),
            roles: config.roles.clone(),
            reader_expected: grants::reader_expected(&config.tables),
            writer_expected: grants::writer_expected(&config.tables),
            reader_visible: grants::reader_visible(&config.tables),
            writer_visible: grants::writer_visible(&config.tables),
            last_read_check: Mutex::new(Some(Instant::now())),
            read_shapes: std::sync::Arc::new(Mutex::new(HashMap::new())),
            looker: super::read::Looker::new(),
            fold_names: std::sync::atomic::AtomicBool::new(false),
            reader_control,
            writer_control,
            pace: Pace::new(Duration::from_millis(limits.recovery_interval_ms.max(1))),
            held: Mutex::new(HashMap::new()),
            left_sessions: Mutex::new(HashMap::new()),
            lock_secret,
            label_place,
            proposed_here: Mutex::new(ProposedHere::new(limits.max_pending_changes)),
        })
    }

    fn id(&self) -> &'static str {
        crate::engine::MYSQL
    }

    fn family(&self) -> Family {
        Family::Rows
    }

    fn promise(&self) -> Promise {
        Promise::EveryRowShown
    }

    async fn check_at_start(&self, config: &Config) -> Result<StartReport, crate::term::Refusal> {
        let report = self.start_checks(config).await?;
        *self.last_read_check.lock().expect("last check") = Some(Instant::now());
        Ok(report)
    }

    async fn ping(&self, timeout: Duration) -> Result<Duration, crate::engine::PingFailed> {
        let started = Instant::now();
        let work = async {
            // As the writer: the reader's connections may all be in use by the agent's reads, and
            // that is not the database being unreachable (audit M5-43).
            let mut c = super::wire::Conn::connect(self.writer.spec.clone()).await.map_err(|e| e.to_string())?;
            c.set_reply_timeout(timeout);
            let r = c.ping().await.map_err(|e| e.to_string());
            c.close().await;
            r.map(|_| ())
        };
        match tokio::time::timeout(timeout, work).await {
            Ok(Ok(())) => Ok(started.elapsed()),
            Ok(Err(e)) => Err(crate::engine::PingFailed::NoAnswer(e)),
            Err(_) => Err(crate::engine::PingFailed::NoAnswer("no answer".into())),
        }
    }

    async fn describe(&self, work: Work<'_>, cancel_when_dropped: bool) -> Result<Described, Refusal> {
        super::describe::describe(self, work, cancel_when_dropped).await
    }

    async fn read(&self, work: Work<'_>, request: &Value) -> Result<ReadAnswer, Refusal> {
        super::read::read(self, work, request).await
    }

    fn parse_proposal(&self, args: &Value, limits: &Limits) -> Result<ProposalInput, Refusal> {
        // Ruling G2: at most 20,000 values in one change, counted before any work on the list.
        if let Some(n) = super::preview::values_named(args.get("operations"))
            && n > super::preview::MAX_VALUES
        {
            return Err(Refusal(super::preview::too_many_values(n)));
        }
        crate::engine::rows::parse_input(args.get("table"), args.get("reason"), args.get("operations"), limits).map(ProposalInput::from)
    }

    async fn preview(&self, work: Work<'_>, input: ProposalInput, options: PreviewOptions, numbers: &(dyn Fn(u64) -> Result<(), String> + Sync)) -> Result<Change, Refusal> {
        let change = super::preview::preview(self, work.permit, input, options, numbers).await?;
        self.note_proposed(&change.id);
        Ok(change)
    }

    fn undo_proposal(&self, original: &Change, reason: String) -> Result<(ProposalInput, PreviewOptions), Refusal> {
        // An earlier build's images hold virtual generated columns; the undo is made without them,
        // as this build reads the rows (ruling H1).
        let projected = super::preview::without_virtual(original);
        let original: &Change = &projected;
        let label = table_label(&original.table.schema, &original.table.name);
        let applied_rows = match &original.applied_rows {
            Some(rows) if rows.len() == original.rows.len() => rows.clone(),
            _ => return Err(Refusal("Chopmark does not hold the rows as this change wrote them, so it cannot check that they are still true.".into())),
        };
        match original.action() {
            Action::Update => {}
            // The undo of an insert is a delete, and of a delete an insert of rows a delete
            // took: tonight neither exists on MySQL (plan 6.1).
            Action::Insert | Action::Delete => {
                return Err(Refusal(format!("Rows cannot be deleted from {label}: {} Undoing this insert would delete its rows. Nothing was proposed.", catalog::DELETES)));
            }
        }
        let index: HashMap<&str, usize> = original.columns.iter().enumerate().map(|(i, c)| (c.name.as_str(), i)).collect();
        let mut expected_before: HashMap<String, Vec<Cell>> = HashMap::new();
        for (row, applied) in original.rows.iter().zip(&applied_rows) {
            expected_before.insert(key_text(&original.primary_key, &row.after_key), applied.clone());
        }
        let operations: Vec<Operation> = original
            .rows
            .iter()
            .map(|row| Operation::update(row.after_key.clone(), OrderedMap(row.asked.keys().map(|c| (c.clone(), index.get(c.as_str()).and_then(|i| row.before.get(*i).cloned().flatten()))).collect())))
            .collect();
        let input = ProposalInput {
            object: Value::String(format!("{}.{}", original.table.schema, original.table.name)),
            reason,
            action: Action::Update,
            operations: crate::engine::Operations::Rows(operations),
        };
        let options = PreviewOptions {
            kind: "undo",
            undo_of: Some(original.id.clone()),
            expected_before: (!expected_before.is_empty()).then_some(expected_before),
            expected_shape: Some(original.shape.clone()),
            table: Some((original.table.schema.clone(), original.table.name.clone())),
            whole_row_keys: None,
            exact_names: true,
        };
        Ok((input, options))
    }

    async fn apply(&self, change: &Change, approver: &str, save_attempt: &mut (dyn FnMut(Attempt) -> Result<(), String> + Send)) -> ApplyOutcome {
        super::apply::apply(self, change, approver, save_attempt).await
    }

    async fn recover(&self, change: &Change) -> RecoveryOutcome {
        super::apply::recover(self, change).await
    }

    /// About how many rows the table holds, as MySQL estimates it (information_schema's
    /// TABLE_ROWS, which MySQL caches), read by the reader within ESTIMATE_TIMEOUT.
    async fn size_estimate(&self, object: &TableName, permit: tokio::sync::OwnedSemaphorePermit) -> Option<i64> {
        let _permit = permit;
        let timeout = crate::engine::ESTIMATE_TIMEOUT;
        let read = async {
            let mut c = conn::open(&self.reader, self.limits.lock_timeout_ms, timeout).await.ok()?;
            let sql = format!(
                "SELECT CAST(TABLE_ROWS AS CHAR) FROM information_schema.TABLES WHERE TABLE_SCHEMA = {} AND TABLE_NAME = {} AND {} AND {}",
                super::sql::text(&object.schema),
                super::sql::text(&object.name),
                super::sql::same_name("TABLE_SCHEMA", &object.schema),
                super::sql::same_name("TABLE_NAME", &object.name)
            );
            let r = conn::rows(&mut c, &sql).await.ok();
            c.close().await;
            let n: i64 = r?.first()?.first()?.as_ref()?.parse().ok()?;
            (n >= 0).then_some(n)
        };
        tokio::time::timeout(timeout, read).await.ok().flatten()
    }
}

/// The ids of the changes this process proposed and has not begun to apply (ruling E7), bounded
/// (audit M8-9): at most twice the pending limit, and never fewer than 64; past that the oldest
/// go. An id leaves when its change is applied or reaches any final state.
pub(super) struct ProposedHere {
    ids: std::collections::VecDeque<String>,
    most: usize,
}

impl ProposedHere {
    pub(super) fn new(max_pending_changes: u64) -> ProposedHere {
        ProposedHere { ids: std::collections::VecDeque::new(), most: (max_pending_changes as usize).saturating_mul(2).max(64) }
    }

    pub(super) fn note(&mut self, change_id: &str) {
        self.ids.push_back(change_id.to_string());
        while self.ids.len() > self.most {
            self.ids.pop_front();
        }
    }

    /// Takes the id out; whether it was there.
    pub(super) fn forget(&mut self, change_id: &str) -> bool {
        match self.ids.iter().position(|id| id == change_id) {
            Some(at) => {
                self.ids.remove(at);
                true
            }
            None => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn m8_9_the_changes_proposed_here_are_bounded_and_forgotten_at_a_final_state() {
        let mut here = ProposedHere::new(100);
        for i in 0..250 {
            here.note(&format!("c{i}"));
        }
        // At most twice the pending limit; the oldest went.
        assert_eq!(here.ids.len(), 200);
        assert!(!here.forget("c0") && !here.forget("c49"));
        // A change applied, or at any other final state, leaves; once only.
        assert!(here.forget("c50"));
        assert!(!here.forget("c50"));
        assert!(here.forget("c249"));
        assert_eq!(here.ids.len(), 198);
        // A small pending limit still keeps 64.
        let mut small = ProposedHere::new(1);
        for i in 0..100 {
            small.note(&format!("c{i}"));
        }
        assert_eq!(small.ids.len(), 64);
        assert!(small.forget("c99") && !small.forget("c35"));
    }

    /// The gaps between rounds of one change, judged `kind` every round from `at`, `n` rounds.
    fn gaps(pace: &Pace, id: &str, kind: Round, mut at: Instant, n: usize) -> (Vec<u128>, Vec<String>, Instant) {
        let mut gaps = Vec::new();
        let mut said = Vec::new();
        for _ in 0..n {
            let mut next = at + Duration::from_millis(100);
            while !pace.due_at(id, next) {
                next += Duration::from_millis(100);
            }
            gaps.push((next - at).as_millis());
            said.push(pace.judged_at(id, kind, format!("reason {}", gaps.len()), false, next));
            at = next;
        }
        (gaps, said, at)
    }

    #[test]
    fn r3_4_a_change_judged_the_same_way_three_times_is_read_at_a_doubling_interval() {
        let base = Duration::from_secs(1);
        let pace = Pace::new(base);
        let t0 = Instant::now();
        // Three rounds of one kind at the base interval: due every round, the reason as it was.
        for i in 0..2u64 {
            assert!(pace.due_at("c", t0 + base * i as u32));
            assert_eq!(pace.judged_at("c", Round::Read, "same".into(), false, t0 + base * i as u32), "same");
        }
        let third = pace.judged_at("c", Round::Read, "same".into(), false, t0 + base * 2);
        assert!(third.starts_with("Chopmark cannot decide this from the database: recovery read chopmark.applied") && third.ends_with("same"), "{third}");
        // Then twice the interval, doubling each round, at most 5 minutes.
        let (g, _, at) = gaps(&pace, "c", Round::Read, t0 + base * 2, 12);
        assert_eq!(&g[..5], &[1500, 3500, 7500, 15500, 31500], "due half an interval early: 2 s, 4 s, 8 s, 16 s, 32 s");
        assert!(g.iter().all(|x| *x <= MAX_RECOVERY_GAP.as_millis()), "{g:?}");
        assert_eq!(*g.last().unwrap(), MAX_RECOVERY_GAP.as_millis() - 500, "at most 5 minutes");
        // Another kind starts again at the base interval; so does a new Pace (a restart).
        assert!(pace.judged_at("c", Round::Unreachable, "other".into(), false, at).starts_with("other"));
        assert!(pace.due_at("c", at));
        assert!(Pace::new(base).due("c"));
        // A decided change is forgotten.
        pace.forget("c");
        assert!(pace.due_at("c", at));
    }

    #[test]
    fn m6_15_the_interval_grows_with_the_kind_of_round_not_the_text_of_its_reason() {
        // Audit M6-15: rows the application keeps changing give another reason every round; the
        // interval still grows, and "cannot decide" is reached on the third round of reads.
        let base = Duration::from_secs(1);
        let pace = Pace::new(base);
        let (g, said, _) = gaps(&pace, "c", Round::Read, Instant::now(), 8);
        assert_eq!(&g[..6], &[100, 100, 100, 1500, 3500, 7500], "{g:?}");
        assert!(!said[1].contains(crate::engine::words::CANNOT_DECIDE), "two rounds: not yet");
        assert!(said[2].starts_with(crate::engine::words::CANNOT_DECIDE), "the third round of reads, though every reason differed: {}", said[2]);
        assert!(said[3..].iter().all(|s| s.starts_with(crate::engine::words::CANNOT_DECIDE)));
    }

    #[test]
    fn m6_16_only_rounds_that_read_the_marker_row_lead_to_cannot_decide() {
        // Audit M6-16, review R6b-13: rounds that could not reach MySQL, or met a lock, grow the
        // interval but never say "cannot decide", however many there are.
        let base = Duration::from_secs(1);
        for kind in [Round::Unreachable, Round::Waiting] {
            let pace = Pace::new(base);
            let (g, said, at) = gaps(&pace, "c", kind, Instant::now(), 10);
            assert!(said.iter().all(|s| !s.contains(crate::engine::words::CANNOT_DECIDE) && s.starts_with("reason")), "{kind:?}: {said:?}");
            assert_eq!(&g[..6], &[100, 100, 100, 1500, 3500, 7500], "{kind:?}: the interval grows all the same: {g:?}");
            // A round that reads, after them, is counted from one again.
            assert!(!pace.judged_at("c", Round::Read, "x".into(), false, at).contains(crate::engine::words::CANNOT_DECIDE));
        }
        // Once said, a later round of reads says it at once, after rounds of another kind too.
        let pace = Pace::new(base);
        let (_, said, at) = gaps(&pace, "c", Round::Read, Instant::now(), 3);
        assert!(said[2].starts_with(crate::engine::words::CANNOT_DECIDE));
        let between = pace.judged_at("c", Round::Unreachable, "Recovery could not connect".into(), false, at);
        assert!(!between.contains(crate::engine::words::CANNOT_DECIDE), "{between}");
        // Audit M7-15: that round keeps in the record that it could not be decided before, so a
        // restart now still says it on the first round of reads.
        assert!(between.starts_with("Recovery could not connect") && between.ends_with(WAS_UNDECIDED), "{between}");
        assert!(undecided_before(Some("mysql"), Some(&between)) && !undecided_before(Some("postgresql"), Some(&between)));
        assert!(Pace::new(base).judged_at("c", Round::Read, "x".into(), undecided_before(Some("mysql"), Some(&between)), at).starts_with(crate::engine::words::CANNOT_DECIDE));
        assert!(pace.judged_at("c", Round::Read, "x".into(), false, at + base).starts_with(crate::engine::words::CANNOT_DECIDE));
    }

    #[test]
    fn m6_15_after_a_restart_a_change_that_said_cannot_decide_still_says_so_and_the_interval_starts_again() {
        // Ruling R4-8 (audit M6-15) with R3-4: a new Pace (serve restarted) takes "cannot decide"
        // from the record on its first round of reads, and reads at the base interval again.
        let base = Duration::from_secs(1);
        let pace = Pace::new(base);
        let t0 = Instant::now();
        let first = pace.judged_at("c", Round::Read, "x".into(), true, t0);
        assert!(first.starts_with(crate::engine::words::CANNOT_DECIDE), "{first}");
        assert!(pace.due_at("c", t0 + base), "the interval starts again at the base");
        assert!(pace.judged_at("c", Round::Read, "x".into(), false, t0 + base).starts_with(crate::engine::words::CANNOT_DECIDE));
        // A record that did not say it: three rounds first, as before the restart.
        let fresh = Pace::new(base);
        assert_eq!(fresh.judged_at("d", Round::Read, "x".into(), false, t0), "x");
        // One that said it, whose first round after the restart cannot read: says what stops it,
        // and keeps that it could not be decided before (audit M7-15), never "cannot decide".
        let waiting = Pace::new(base).judged_at("e", Round::Unreachable, "Recovery could not connect".into(), true, t0);
        assert_eq!(waiting, format!("Recovery could not connect {WAS_UNDECIDED}"));
        assert!(!waiting.contains(crate::engine::words::CANNOT_DECIDE));
    }

    #[test]
    fn e2_rounds_that_could_not_reach_or_read_the_database_are_at_most_30_seconds_apart() {
        // Ruling E2: the 5-minute ceiling is for "cannot decide" only.
        let base = Duration::from_secs(1);
        for kind in [Round::Unreachable, Round::Waiting] {
            let pace = Pace::new(base);
            let (g, said, _) = gaps(&pace, "c", kind, Instant::now(), 14);
            assert!(g.iter().all(|x| *x <= MAX_WAITING_GAP.as_millis()), "{kind:?}: {g:?}");
            assert_eq!(*g.last().unwrap(), MAX_WAITING_GAP.as_millis() - 500, "{kind:?}: at most 30 s: {g:?}");
            assert!(said.iter().all(|s| !s.contains(crate::engine::words::CANNOT_DECIDE)), "{kind:?}");
        }
        // Rounds that read and could not decide still grow to 5 minutes.
        let pace = Pace::new(base);
        let (g, _, _) = gaps(&pace, "c", Round::Read, Instant::now(), 14);
        assert_eq!(*g.last().unwrap(), MAX_RECOVERY_GAP.as_millis() - 500, "{g:?}");
    }

    #[test]
    fn r6b_13_a_change_waiting_for_mysql_is_read_at_once_when_mysql_is_reached_again() {
        let base = Duration::from_secs(1);
        let pace = Pace::new(base);
        let (_, _, at) = gaps(&pace, "c", Round::Unreachable, Instant::now(), 6);
        assert!(!pace.due_at("c", at + Duration::from_millis(100)), "the interval has grown");
        pace.reached_at(at + Duration::from_millis(50));
        assert!(pace.due_at("c", at + Duration::from_millis(100)), "MySQL was reached since: at once");
        // Not so for a change that met a lock: being able to connect does not free it.
        let (_, _, at) = gaps(&pace, "w", Round::Waiting, Instant::now(), 6);
        pace.reached_at(at + Duration::from_millis(50));
        assert!(!pace.due_at("w", at + Duration::from_millis(100)));
    }

    #[test]
    fn r3_5_a_change_that_cannot_be_decided_says_what_a_person_can_check() {
        let with_look = cannot_decide(&format!("x. {}", super::super::marker::LOOK));
        assert!(with_look.contains("do not prove") && !with_look.contains("named below"), "{with_look}");
        let without = cannot_decide("the rows could not be compared");
        assert!(without.contains("A person must look at what stops it, named below.") && without.ends_with("compared"), "{without}");
        assert!(crate::engine::words::cannot_decide(Some(crate::engine::MYSQL), Some(&without)));
    }

    #[test]
    fn r4_7_c5_serve_refuses_only_a_reader_limit_that_is_too_small() {
        // Equal to the permits plus 2, larger, or no limit at all: serve starts.
        for (limit, permits) in [(6, 4), (16, 4), (6, 1), (16, 14), (0, 4), (0, 1000), (3, 1)] {
            assert_eq!(reader_limit_refusal("r", Some(limit), permits), None, "{limit} for {permits}");
        }
        // One too few is refused, with the numbers read and the --replace advice.
        let (first, read, fix) = reader_limit_refusal("chopmark_reader", Some(6), 5).unwrap();
        assert!(first.contains("too few connections") && first.ends_with("so Chopmark will not start."), "{first}");
        assert!(read.contains("hold 6 connections at once (MAX_USER_CONNECTIONS") && read.contains("maxConcurrentDatabaseWork is 5, which needs 7"), "{read}");
        assert!(fix.contains("chopmark init --replace") && fix.contains("or set maxConcurrentDatabaseWork to 4 or less"), "{fix}");
        let (_, read, fix) = reader_limit_refusal("r", Some(6), 8).unwrap();
        assert!(read.contains("which needs 10") && fix.contains("--replace"), "{read} {fix}");
        // A limit that leaves no read at all: only init can put it right.
        let (_, _, fix) = reader_limit_refusal("r", Some(2), 1).unwrap();
        assert!(fix.contains("--replace") && !fix.contains("or set"), "{fix}");
        // What could not be read is refused, and says only that.
        let (first, read, fix) = reader_limit_refusal("r", None, 4).unwrap();
        assert!(first.contains("could not read") && read.contains("gave no number") && fix.is_empty());
    }

    #[test]
    fn r12_a_reason_that_says_cannot_decide_at_its_start_is_said_from_the_first_round_as_it_is() {
        // Ruling R12 (B19's own test): a sealed marker row after a COMMIT Chopmark did not see
        // answered with the server's OK is "cannot decide" from the first round, in its own words,
        // never wrapped in the pace's sentence about rounds in a row and looking again.
        let base = Duration::from_secs(1);
        let pace = Pace::new(base);
        let at = Instant::now();
        let r12 = format!("{}: the reply to COMMIT was lost. y", crate::engine::words::CANNOT_DECIDE);
        assert_eq!(pace.judged_at("c", Round::Read, r12.clone(), false, at), r12);
        assert_eq!(pace.judged_at("c", Round::Read, r12.clone(), false, at + base), r12, "and every round after, as it is");
        // Once said, a round that cannot read keeps that it could not be decided before (M7-15),
        // and a later round of reads with another reason says "cannot decide" at once.
        let between = pace.judged_at("c", Round::Waiting, "Recovery cannot read this change yet".into(), false, at + base * 2);
        assert!(between.ends_with(WAS_UNDECIDED) && undecided_before(Some("mysql"), Some(&between)), "{between}");
        assert!(pace.judged_at("c", Round::Read, "x".into(), false, at + base * 3).starts_with(crate::engine::words::CANNOT_DECIDE));
        // A reason that only quotes the phrase (key text the agent chose) is not taken as saying it
        // (ruling R29): the first round of reads keeps it as it is, not "cannot decide".
        let quoted = format!("Recovery cannot decide: the row with primary key [\"{}\"] changed since", crate::engine::words::CANNOT_DECIDE);
        let fresh = Pace::new(base);
        assert_eq!(fresh.judged_at("d", Round::Read, quoted.clone(), false, at), quoted);
        assert!(!crate::engine::words::cannot_decide(Some(crate::engine::MYSQL), Some(&format!("Unknown. {quoted}"))));
        assert!(!undecided_before(Some("mysql"), Some(&format!("Unknown. the row with primary key [\"{WAS_UNDECIDED}\"] changed since"))));
    }
}
