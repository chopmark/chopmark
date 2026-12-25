// The boundary between the core and the database engines (plan sections 2 and 4).
//
// The core asks a database for nothing except through this module. Each engine is one
// implementation of `Engine`; the core holds an `AnyEngine`, an enum with one variant per
// engine compiled in, whose inherent methods delegate. Nothing here is boxed or `dyn` for
// the async methods, so their futures stay `Send` without annotations (a unit test below
// asserts it), and no crate is added.
//
// The trait is coarse on purpose: preview, apply and recovery are whole operations. On
// Postgres the guarantee is the order of the statements inside one transaction (lock before
// look, the settings checked before each image read, the shape read again after the last
// statement that can run code); splitting that into primitives the core sequences would let
// the core get the order wrong, and the order differs per engine.

#[cfg(not(any(feature = "postgres")))]
compile_error!("Chopmark needs at least one database engine: build with the feature \"postgres\" (the default).");

pub mod postgres;
#[cfg(feature = "mysql")]
pub mod mysql;
pub mod rows;
pub mod words;
#[cfg(test)] mod refactor_proof_tests;
#[cfg(test)]
pub(crate) mod fake;

use crate::config::{Config, Limits};
use crate::model::{Action, Attempt, Cell, Change, DatabaseIdentity, Execution, Key, Operation, StaleRows, TableName};
use crate::refusal::Refusal;
use crate::term::Line;
use serde_json::Value;
use std::collections::HashMap;
use std::time::Duration;

/// What an apply decided.
pub enum ApplyOutcome {
    Applied { execution: Execution, applied_rows: Option<Vec<Vec<Cell>>> },
    /// The message, and the rows whose values had changed or that were gone when that is
    /// why (design section 24.15, M2).
    Stale(String, Option<StaleRows>),
    NotApplied(String),
    Unknown(String),
    /// Another Chopmark process is applying this change now, and this one sent nothing: the
    /// change stays as it was, pending (MySQL, ruling R3-2). No other engine gives it.
    #[cfg_attr(not(feature = "mysql"), allow(dead_code))]
    Busy(String),
}

pub enum RecoveryOutcome {
    /// `note`: what the engine adds to the "applied" sentence (MySQL, ruling F2: the cells its
    /// rows were judged on); empty for every other engine.
    Applied { transaction_id: String, transaction_time: String, note: String },
    NotApplied(String),
    Unknown(String),
    /// Not due this round: the engine judged the change the same way several rounds in a row,
    /// and waits longer before it reads it again (MySQL, ruling R3-4). Nothing is recorded. No
    /// other engine gives it.
    #[cfg_attr(not(feature = "mysql"), allow(dead_code))]
    Later,
    /// No verdict this round, and nothing is recorded: the engine could not ask the database
    /// what it needs (Postgres, ruling G1: the status question failed). The sentence is shown for
    /// the change while it lasts. No other engine gives it.
    #[cfg_attr(not(feature = "postgres"), allow(dead_code))]
    NoVerdict(String),
}

/// What a change is made of in this engine.
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Family {
    Rows,
    Documents,
}

/// What the person is shown before approving. Not shown on any page yet (plan 10.1, item 9).
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Promise {
    EveryRowShown,
    EveryDocumentShown,
}

/// The engine's name in records and configuration. A record or a configuration without one
/// is "postgresql".
pub const POSTGRESQL: &str = "postgresql";
#[allow(dead_code)]
pub const MYSQL: &str = "mysql";
#[allow(dead_code)]
pub const MONGODB: &str = "mongodb";

/// What the agent asked, checked for shape and reason, before any database work.
pub struct ProposalInput {
    /// The table or collection as the agent named it; resolved by the engine.
    pub object: Value,
    pub reason: String,
    pub action: Action,
    pub operations: Operations,
}

/// The operations of one change, in the family's own form. The documents family adds its
/// variant beside this one.
pub enum Operations {
    /// Postgres (and MySQL later): `model::Operation`, a key and set, an insert or a delete.
    Rows(Vec<Operation>),
}

impl From<rows::PreviewInput> for ProposalInput {
    fn from(input: rows::PreviewInput) -> ProposalInput {
        ProposalInput { object: input.table, reason: input.reason, action: input.action, operations: Operations::Rows(input.operations) }
    }
}

/// How the core asks for a preview: a new change, or an undo with what it must find.
pub struct PreviewOptions {
    pub kind: &'static str,
    pub undo_of: Option<String>,
    /// For undo: the rows must still be exactly these (keyed by primary key text), or the proposal is stale.
    pub expected_before: Option<HashMap<String, Vec<Cell>>>,
    /// For undo: the table must still have this shape.
    pub expected_shape: Option<crate::model::Shape>,
    /// For undo: the operations carry the record's exact column names, which are not read
    /// again as the agent's text (design section 23.17, T6).
    pub exact_names: bool,
    /// For undo: the table, as (schema, name), found by the pair and never by a joined
    /// "schema.table" text, which two tables can share (design section 22.11).
    pub table: Option<(String, String)>,
    /// For an undo of a delete: the keys of the deleted rows, in the order of the
    /// operations. Each insert gives the whole deleted row, the columns fed by sequences
    /// included (design section 23, D7), each such value checked against its sequence first
    /// (A3); the rows go in one statement, and are found by these keys, a generated key
    /// column included (design section 23.15, R4 and R5).
    pub whole_row_keys: Option<Vec<Key>>,
}

impl PreviewOptions {
    /// A new change the agent proposed.
    pub fn change() -> PreviewOptions {
        PreviewOptions { kind: "change", undo_of: None, expected_before: None, expected_shape: None, table: None, whole_row_keys: None, exact_names: false }
    }
}

/// Database work done for the agent, with its slot of maxConcurrentDatabaseWork. The
/// engine gives the permit back only once any statement it started is known to have
/// stopped in the database (design section 22.4).
pub struct Work<'a> {
    pub limits: &'a Limits,
    pub permit: Option<tokio::sync::OwnedSemaphorePermit>,
}

/// What `describe` returns: the agent's answer exactly as the tool sends it, and a neutral
/// summary for the Database page.
pub struct Described {
    /// The text of the tool's answer.
    pub for_agent: String,
    pub objects: Vec<ObjectSummary>,
}

/// One chosen table (or collection) as the Database page draws it.
pub struct ObjectSummary {
    /// As the engine's words show the name.
    pub shown: String,
    pub found: bool,
    /// Update, insert, delete, in that order.
    pub actions: [ActionState; 3],
    /// Columns, or nothing for a collection.
    pub fields: Vec<FieldSummary>,
}

impl ObjectSummary {
    pub fn action(&self, action: Action) -> &ActionState {
        match action {
            Action::Update => &self.actions[0],
            Action::Insert => &self.actions[1],
            Action::Delete => &self.actions[2],
        }
    }
}

pub struct FieldSummary {
    pub shown: String,
    pub changeable: bool,
    pub note: Option<String>,
}

pub struct ActionState {
    pub possible: bool,
    pub reasons: Vec<Reason>,
}

/// A reason an action is not possible. `text` is the sentence serve prints and the agent
/// reads; `trigger` holds its parts when a trigger is the reason, so the page draws them
/// without reading the sentence back.
#[derive(Clone)]
pub struct Reason {
    pub text: String,
    pub trigger: Option<TriggerReason>,
}

/// A trigger that stops an action: its name, how the engine shows the name, the events it
/// runs on, and its kind ("a row trigger", "a statement-level trigger", "a constraint trigger").
#[derive(Clone, Debug, PartialEq)]
pub struct TriggerReason {
    pub name: String,
    pub shown: String,
    pub events: Vec<Action>,
    pub kind: &'static str,
}

/// One chosen table as serve lists it when it starts: its label, the actions the writer can
/// take on it now, each reason it cannot take the others (with the actions it stops), and
/// whether it was found.
pub struct ListedObject {
    pub label: String,
    pub can: Vec<Action>,
    pub why: Vec<(Vec<Action>, String)>,
    pub found: bool,
}

/// What serve start learned, for its terminal lines.
pub struct StartReport {
    /// As read now, the installation id included.
    #[allow(dead_code)]
    pub identity: DatabaseIdentity,
    /// The engine and the server's version, as serve prints them: "Postgres 16.15".
    pub server: String,
    pub objects: Vec<ListedObject>,
    /// What everyone may reach (Postgres: PUBLIC), as serve prints it.
    pub reach_lines: Vec<Line>,
    /// One sentence serve prints before its ready line when the marker table lacks the seal
    /// column (Postgres, ruling P2-2): a table release 0.3.0 made, or a sealed installation's
    /// table that lost it. None otherwise, and for every other engine.
    pub marker_note: Option<&'static str>,
}

/// The seal of a change's marker row (ruling P2-2, one function for every engine): the
/// lowercase hex of HMAC-SHA256, keyed with the configuration's lock_secret, of
/// "chopmark marker\n" + change id + "\n" + digest. Whoever does not hold the secret cannot
/// make it, though they know the change id and digest. Compare it with `util::same_secret`.
pub fn marker_seal(secret: &str, change_id: &str, digest: &str) -> String {
    crate::util::hex(&crate::util::keyed_hash(secret.as_bytes(), format!("chopmark marker\n{change_id}\n{digest}").as_bytes()))
}

/// What `read` returns: the tool's answer exactly as it is sent, and how many rows it holds.
pub struct ReadAnswer {
    pub for_agent: String,
    pub rows: usize,
}

/// The row estimate gives up after this long, connecting included (design section 26.14, D4).
pub const ESTIMATE_TIMEOUT: Duration = Duration::from_secs(2);

/// A tool's answer as the agent gets it: pretty JSON.
pub fn answer_text<T: serde::Serialize>(v: &T) -> String {
    serde_json::to_string_pretty(v).unwrap_or_else(|e| format!("Chopmark could not encode its answer: {e}"))
}

/// Why a health check failed (design section 26.12).
#[derive(Clone, Debug, PartialEq)]
pub enum PingFailed {
    /// The database did not answer, or not in time: a sentence for the page.
    NoAnswer(String),
    /// The database answered, and serve refuses its sessions until it is started again (ruling
    /// F1 of round P3), which the page says in place of "not reachable".
    Refused(SessionsRefused),
}

/// Why serve refuses the database's sessions (ruling F1 of round P3), in the engine's words.
#[derive(Clone, Debug, PartialEq)]
pub struct SessionsRefused {
    /// What serve's log said: the whole explanation, which the Database page shows once (ruling
    /// U1 of the page states).
    pub note: String,
    /// The Database page's Server fact while it lasts: the version the server named at login and
    /// the one serve found when it started, both (ruling U1 of the page states).
    pub server: String,
}

/// One database engine. The core asks a database for nothing except through this.
pub trait Engine: Send + Sync + Sized {
    /// Built once at serve start from the configuration. Parses the role URLs (refusing any
    /// the engine would not honour exactly, before connecting) and keeps them, the lock
    /// secret and what init granted. Connects to nothing.
    fn open(config: &Config, limits: &Limits) -> Result<Self, String>;

    fn id(&self) -> &'static str;
    #[allow(dead_code)]
    fn family(&self) -> Family;
    #[allow(dead_code)]
    fn promise(&self) -> Promise;

    /// serve start: log in as both accounts; read the identity on the writer's connection
    /// and refuse a standby; check the marker objects before reading them; check that both
    /// accounts reach exactly what init granted; judge every chosen table per action. Err:
    /// the terminal lines that say why serve will not start. On Ok the identity matches
    /// `config.database` (the engine compared it) and no reach problem exists now.
    async fn check_at_start(&self, config: &Config) -> Result<StartReport, crate::term::Refusal>;

    /// Health: a new connection as the writer and the cheapest round trip, within `timeout`,
    /// connecting included. Read only. Err says why, for the page. Deciding is off while it fails,
    /// and for nothing else (rulings X1 and Y1 of the page states): the role that applies is the
    /// one asked, never the role the agent's reads use.
    async fn ping(&self, timeout: Duration) -> Result<Duration, PingFailed>;

    /// The reader's half of the health check (rulings X2 and Y1 of the page states): Some(false)
    /// only when the server refused the reader's login, Some(true) when it logged in, None when
    /// this engine does not check it or the check said neither. Read only; within `timeout`. It
    /// never turns deciding off.
    async fn reader_can_log_in(&self, timeout: Duration) -> Option<bool> {
        let _ = timeout;
        None
    }

    /// The agent's describe, and the Database page's summary. Runs no agent text; holds
    /// answers to catalogMaxBytes; gives every reason an action is not possible.
    async fn describe(&self, work: Work<'_>, cancel_when_dropped: bool) -> Result<Described, Refusal>;

    /// One read for the agent, as the reader, read only, under readTimeoutMs on Chopmark's
    /// own clock and the read limits. `request` is the tool's arguments as the agent sent
    /// them. Cancels server-side work before the permit is given back; asks again what the
    /// accounts can reach when the last check is older than privilegeCheckIntervalMs.
    async fn read(&self, work: Work<'_>, request: &Value) -> Result<ReadAnswer, Refusal>;

    /// The agent's propose arguments, checked for shape before any database work.
    fn parse_proposal(&self, args: &Value, limits: &Limits) -> Result<ProposalInput, Refusal>;

    /// The preview. Writes nothing that outlives the call (numbers taken from a sequence are
    /// the only exception, counted first through `numbers`); checks the database, reach and
    /// support; returns a complete `Change` with its digest empty (the core computes it).
    async fn preview(&self, work: Work<'_>, input: ProposalInput, options: PreviewOptions, numbers: &(dyn Fn(u64) -> Result<(), String> + Sync)) -> Result<Change, Refusal>;

    /// The opposite proposal for an applied change, built from the record alone, with the
    /// expectations the preview must check. The core has checked that the change is applied
    /// and that its record holds the rows as written.
    fn undo_proposal(&self, original: &Change, reason: String) -> Result<(ProposalInput, PreviewOptions), Refusal>;

    /// Applies an approved change in one transaction, deciding Applied only from a complete
    /// plain reply to the commit, NotApplied only when nothing can have committed, Unknown
    /// otherwise. `save_attempt` is called before the commit is sent.
    async fn apply(&self, change: &Change, approver: &str, save_attempt: &mut (dyn FnMut(Attempt) -> Result<(), String> + Send)) -> ApplyOutcome;

    /// Decides an unknown (or orphaned approved) change, only once its transaction can no
    /// longer commit, only on the database it was reviewed on. Writes nothing.
    async fn recover(&self, change: &Change) -> RecoveryOutcome;

    /// About how many rows the object holds, for the page only. Read only, within 2 seconds,
    /// connecting included. None when not known.
    async fn size_estimate(&self, object: &TableName, permit: tokio::sync::OwnedSemaphorePermit) -> Option<i64>;
}

/// The engine of this install. One variant per engine compiled in.
pub enum AnyEngine {
    #[cfg(feature = "postgres")]
    Postgres(postgres::PostgresEngine),
    #[cfg(feature = "mysql")]
    MySql(mysql::MySqlEngine),    /// Unit tests only: an adapter with scripted answers (engine/fake.rs).
    #[cfg(test)]
    Test(fake::FakeEngine),
}

impl AnyEngine {
    /// The engine the configuration names (none: Postgres). An engine this build was made
    /// without is refused, before anything connects.
    pub fn open(config: &Config, limits: &Limits) -> Result<AnyEngine, String> {
        match config.engine.as_deref().unwrap_or(POSTGRESQL) {
            #[cfg(feature = "postgres")]
            POSTGRESQL => Ok(AnyEngine::Postgres(postgres::PostgresEngine::open(config, limits)?)),
            #[cfg(feature = "mysql")]
            MYSQL => Ok(AnyEngine::MySql(mysql::MySqlEngine::open(config, limits)?)),
            other => Err(without(other)),
        }
    }

    /// Why a record of another engine is never applied or undone here (plan 3.1). Engine ids
    /// are matched exactly; one this build does not know is shown as quoted text (audit R1-7).
    /// The sentence starts with `store::OTHER_ENGINE_REASON`, which the pages read.
    pub fn other_engine(&self, change: &Change) -> Option<String> {
        (change.engine_id() != self.id()).then(|| {
            let id = change.engine_id();
            let theirs = match id {
                POSTGRESQL | MYSQL | MONGODB => format!("{} database", product(id)),
                other => format!("database of an engine this build does not know, {}", crate::refusal::json_string(other)),
            };
            format!("{}{theirs}; this install is set up for {}", crate::store::OTHER_ENGINE_REASON, product(self.id()))
        })
    }

    /// The family of this install's engine.
    pub fn family(&self) -> Family {
        match self {
            #[cfg(feature = "postgres")]
            AnyEngine::Postgres(e) => e.family(),
            #[cfg(feature = "mysql")]
            AnyEngine::MySql(e) => e.family(),
            #[cfg(test)]
            AnyEngine::Test(e) => e.family(),
        }
    }

    /// What the Database page says of the marker table's seal column, as the engine last saw
    /// it (Postgres, ruling P2-2), and when it last looked (ms since 1970): the sentence serve
    /// printed at start, or None.
    pub fn marker_note(&self) -> Option<(&'static str, i64)> {
        match self {
            #[cfg(feature = "postgres")]
            AnyEngine::Postgres(e) => e.marker_note(),
            #[allow(unreachable_patterns)]
            _ => None,
        }
    }

    /// Tells the engine a change reached a final state (audit M8-9): the MySQL engine forgets
    /// that this process proposed it; the others keep nothing of the kind.
    pub fn forget_proposed(&self, change_id: &str) {
        match self {
            #[cfg(feature = "mysql")]
            AnyEngine::MySql(e) => {
                e.forget_proposed(change_id);
            }
            _ => {
                let _ = change_id;
            }
        }
    }

    pub fn id(&self) -> &'static str {
        match self {
            #[cfg(feature = "postgres")]
            AnyEngine::Postgres(e) => e.id(),
            #[cfg(feature = "mysql")]
            AnyEngine::MySql(e) => e.id(),
            #[cfg(test)]
            AnyEngine::Test(e) => e.id(),
        }
    }

    pub async fn check_at_start(&self, config: &Config) -> Result<StartReport, crate::term::Refusal> {
        match self {
            #[cfg(feature = "postgres")]
            AnyEngine::Postgres(e) => e.check_at_start(config).await,
            #[cfg(feature = "mysql")]
            AnyEngine::MySql(e) => e.check_at_start(config).await,
            #[cfg(test)]
            AnyEngine::Test(e) => e.check_at_start(config).await,
        }
    }

    pub async fn ping(&self, timeout: Duration) -> Result<Duration, PingFailed> {
        match self {
            #[cfg(feature = "postgres")]
            AnyEngine::Postgres(e) => e.ping(timeout).await,
            #[cfg(feature = "mysql")]
            AnyEngine::MySql(e) => e.ping(timeout).await,
            #[cfg(test)]
            AnyEngine::Test(e) => e.ping(timeout).await,
        }
    }

    pub async fn reader_can_log_in(&self, timeout: Duration) -> Option<bool> {
        match self {
            #[cfg(feature = "postgres")]
            AnyEngine::Postgres(e) => e.reader_can_log_in(timeout).await,
            #[cfg(feature = "mysql")]
            AnyEngine::MySql(e) => e.reader_can_log_in(timeout).await,
            #[cfg(test)]
            AnyEngine::Test(e) => e.reader_can_log_in(timeout).await,
        }
    }

    pub async fn describe(&self, work: Work<'_>, cancel_when_dropped: bool) -> Result<Described, Refusal> {
        match self {
            #[cfg(feature = "postgres")]
            AnyEngine::Postgres(e) => e.describe(work, cancel_when_dropped).await,
            #[cfg(feature = "mysql")]
            AnyEngine::MySql(e) => e.describe(work, cancel_when_dropped).await,
            #[cfg(test)]
            AnyEngine::Test(e) => e.describe(work, cancel_when_dropped).await,
        }
    }

    pub async fn read(&self, work: Work<'_>, request: &Value) -> Result<ReadAnswer, Refusal> {
        match self {
            #[cfg(feature = "postgres")]
            AnyEngine::Postgres(e) => e.read(work, request).await,
            #[cfg(feature = "mysql")]
            AnyEngine::MySql(e) => e.read(work, request).await,
            #[cfg(test)]
            AnyEngine::Test(e) => e.read(work, request).await,
        }
    }

    pub fn parse_proposal(&self, args: &Value, limits: &Limits) -> Result<ProposalInput, Refusal> {
        match self {
            #[cfg(feature = "postgres")]
            AnyEngine::Postgres(e) => e.parse_proposal(args, limits),
            #[cfg(feature = "mysql")]
            AnyEngine::MySql(e) => e.parse_proposal(args, limits),
            #[cfg(test)]
            AnyEngine::Test(e) => e.parse_proposal(args, limits),
        }
    }

    pub async fn preview(&self, work: Work<'_>, input: ProposalInput, options: PreviewOptions, numbers: &(dyn Fn(u64) -> Result<(), String> + Sync)) -> Result<Change, Refusal> {
        match self {
            #[cfg(feature = "postgres")]
            AnyEngine::Postgres(e) => e.preview(work, input, options, numbers).await,
            #[cfg(feature = "mysql")]
            AnyEngine::MySql(e) => e.preview(work, input, options, numbers).await,
            #[cfg(test)]
            AnyEngine::Test(e) => e.preview(work, input, options, numbers).await,
        }
    }

    pub fn undo_proposal(&self, original: &Change, reason: String) -> Result<(ProposalInput, PreviewOptions), Refusal> {
        if let Some(why) = self.other_engine(original) {
            return Err(Refusal(format!("{why}. Nothing was proposed.")));
        }
        match self {
            #[cfg(feature = "postgres")]
            AnyEngine::Postgres(e) => e.undo_proposal(original, reason),
            #[cfg(feature = "mysql")]
            AnyEngine::MySql(e) => e.undo_proposal(original, reason),
            #[cfg(test)]
            AnyEngine::Test(e) => e.undo_proposal(original, reason),
        }
    }

    pub async fn apply(&self, change: &Change, approver: &str, save_attempt: &mut (dyn FnMut(Attempt) -> Result<(), String> + Send)) -> ApplyOutcome {
        // Another engine's record is stale here, before anything connects.
        if let Some(why) = self.other_engine(change) {
            return ApplyOutcome::Stale(format!("{why}. Nothing was written."), None);
        }
        // Previewed under rules this release does not support (design section 21.2): never
        // applied, whatever the table is like now, by any engine (audit point 6, item 7).
        if let Some(why) = change.earlier_rules() {
            return ApplyOutcome::Stale(format!("{}. Nothing was written.", capitalise(&why)), None);
        }
        match self {
            #[cfg(feature = "postgres")]
            AnyEngine::Postgres(e) => e.apply(change, approver, save_attempt).await,
            #[cfg(feature = "mysql")]
            AnyEngine::MySql(e) => e.apply(change, approver, save_attempt).await,
            #[cfg(test)]
            AnyEngine::Test(e) => e.apply(change, approver, save_attempt).await,
        }
    }

    pub async fn recover(&self, change: &Change) -> RecoveryOutcome {
        if let Some(why) = self.other_engine(change) {
            return RecoveryOutcome::Unknown(format!("Recovery cannot decide: {why}."));
        }
        match self {
            #[cfg(feature = "postgres")]
            AnyEngine::Postgres(e) => e.recover(change).await,
            #[cfg(feature = "mysql")]
            AnyEngine::MySql(e) => e.recover(change).await,
            #[cfg(test)]
            AnyEngine::Test(e) => e.recover(change).await,
        }
    }

    /// The change's outcome is saved, or will not be saved by this call: an engine lets go of what
    /// it held for the change until then (MySQL: the connection that holds the change's named
    /// lock, ruling R4-3). Nothing for any other engine.
    pub fn outcome_saved(&self, change_id: &str) {
        match self {
            #[cfg(feature = "mysql")]
            AnyEngine::MySql(e) => e.outcome_saved(change_id),
            #[allow(unreachable_patterns)]
            _ => {
                let _ = change_id;
            }
        }
    }

    pub async fn size_estimate(&self, object: &TableName, permit: tokio::sync::OwnedSemaphorePermit) -> Option<i64> {
        match self {
            #[cfg(feature = "postgres")]
            AnyEngine::Postgres(e) => e.size_estimate(object, permit).await,
            #[cfg(feature = "mysql")]
            AnyEngine::MySql(e) => e.size_estimate(object, permit).await,
            #[cfg(test)]
            AnyEngine::Test(e) => e.size_estimate(object, permit).await,
        }
    }
}

/// The text with its first letter upper case.
pub(crate) fn capitalise(text: &str) -> String {
    let mut c = text.chars();
    match c.next() {
        Some(first) => first.to_uppercase().chain(c).collect(),
        None => String::new(),
    }
}

/// The ids of the engines this build was made with, matched exactly.
pub fn built_in_ids() -> Vec<&'static str> {
    let mut out = Vec::new();
    if cfg!(feature = "postgres") {
        out.push(POSTGRESQL);
    }
    if cfg!(feature = "mysql") {
        out.push(MYSQL);
    }
    out
}

/// Whether an engine id names the documents family (Some(true)), the rows family
/// (Some(false)), or an engine this build does not know (None).
pub fn documents_family(engine_id: &str) -> Option<bool> {
    match engine_id {
        POSTGRESQL | MYSQL => Some(false),
        MONGODB => Some(true),
        _ => None,
    }
}

/// The engine's name as a person reads it.
pub fn product(engine_id: &str) -> &str {
    match engine_id {
        POSTGRESQL => "PostgreSQL",
        MYSQL => "MySQL",
        MONGODB => "MongoDB",
        other => other,
    }
}

/// The engines this build was made with, as `help` names them: MySQL as a preview (ruling R8 of the
/// owner's decisions).
pub fn built_in() -> Vec<&'static str> {
    let mut out = Vec::new();
    if cfg!(feature = "postgres") {
        out.push(product(POSTGRESQL));
    }
    if cfg!(feature = "mysql") {
        out.push("MySQL (preview)");
    }
    out
}

/// The engine a connection string's scheme names, when it is one Chopmark knows.
pub fn engine_of_url(url: &str) -> Option<&'static str> {
    let url = url.trim();
    if url.starts_with("postgres://") || url.starts_with("postgresql://") {
        Some(POSTGRESQL)
    } else if url.starts_with("mysql://") {
        Some(MYSQL)
    } else if url.starts_with("mongodb://") || url.starts_with("mongodb+srv://") {
        Some(MONGODB)
    } else {
        None
    }
}

/// Why this build refuses an install of `engine_id`.
pub fn without(engine_id: &str) -> String {
    match engine_id {
        POSTGRESQL | MYSQL | MONGODB => format!("This build of Chopmark was made without {} support. Nothing was changed.", product(engine_id)),
        other => format!("This build of Chopmark does not know the database engine {}. Nothing was changed.", crate::term::quoted(other)),
    }
}

/// A record as the store reads it, settled by its engine: a Postgres record's shape must be
/// a `TableShape` and is kept as release 0.3.0 would write it again (`catalog::settle_record`).
/// A record of another engine is kept as it is. `text` is the whole record.
pub fn settle_record(change: &mut Change, text: &str) -> Result<(), serde_json::Error> {
    match change.engine_id() {
        #[cfg(feature = "postgres")]
        POSTGRESQL => postgres::catalog::settle_record(change, text),
        _ => Ok(()),
    }
}

/// `chopmark init` for the engine the connection string names. Postgres's flow asks for the
/// string itself when it is not in the environment, and is the only engine of this build.
pub async fn init(options: &crate::init_common::InitOptions, io: &crate::prompt::Io) -> Result<i32, crate::term::Refusal> {
    // A mysql:// string in the environment goes to MySQL's init (plan 6.5).
    #[cfg(feature = "mysql")]
    if options.database_url.as_deref().and_then(engine_of_url) == Some(MYSQL) {
        return mysql::init::init(options, io).await;
    }
    #[cfg(feature = "postgres")]
    return postgres::init::init(options, io).await;
}

/// One table as describe would give it, for the review app's tests: its shown name, each
/// action's reasons (empty when possible), its columns (shown name, changeable, note), and
/// whether it was found.
#[cfg(test)]
pub(crate) type SampleTable<'a> = (&'a str, [Vec<&'a str>; 3], Vec<(&'a str, bool, Option<&'a str>)>, bool);

/// The parts of Postgres's sentence for a trigger: its name, the event and the kind, for the
/// review app's sample tables (the page took them from the sentence this way until plan step
/// R6; the engine now gives them). The sentence has one fixed form, so the name is what lies
/// between its fixed start and its fixed end, whatever it holds (audit C11).
#[cfg(test)]
pub(crate) fn trigger_parts(reason: &str) -> Option<(String, &'static str, &'static str)> {
    let rest = reason.strip_prefix("trigger \"")?;
    for event in ["update", "insert", "delete"] {
        for kind in ["a row trigger", "a statement-level trigger", "a constraint trigger"] {
            let tail = format!("\" runs on {event} ({kind}); changing a table with a trigger that runs on {event} is {}", crate::model::NOT_IN_THIS_RELEASE);
            if let Some(name) = rest.strip_suffix(&tail) {
                return Some((name.to_string(), event, kind));
            }
        }
    }
    None
}

/// The Database page's summary made of sample tables, for the review app's tests.
#[cfg(test)]
pub(crate) fn describe_sample(tables: Vec<SampleTable>) -> Described {
    let action = |reasons: &Vec<&str>| ActionState {
        possible: reasons.is_empty(),
        reasons: reasons
            .iter()
            .map(|r| Reason {
                text: r.to_string(),
                trigger: trigger_parts(r).map(|(name, event, kind)| TriggerReason {
                    shown: crate::sql::shown_name(&name),
                    name,
                    events: vec![Action::parse(event).expect("an action")],
                    kind,
                }),
            })
            .collect(),
    };
    Described {
        for_agent: String::new(),
        objects: tables
            .into_iter()
            .map(|(table, [u, i, d], columns, found)| ObjectSummary {
                shown: table.into(),
                found,
                actions: [action(&u), action(&i), action(&d)],
                fields: columns.into_iter().map(|(name, changeable, note)| FieldSummary { shown: name.into(), changeable, note: note.map(str::to_string) }).collect(),
            })
            .collect(),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// A configuration for unit tests whose roles connect to `reader_url`.
    pub(crate) fn sample_config(reader_url: &str) -> Config {
        serde_json::from_value(serde_json::json!({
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
        .unwrap()
    }

    fn assert_send<T: Send>(_: &T) {}

    #[test]
    fn every_facade_future_is_send() {
        // Plan section 2.1 and REF-8: the core spawns work that awaits these, so each must be Send.
        let config = sample_config("postgresql://r:p@127.0.0.1:1/app?sslmode=disable");
        let limits = Limits::default();
        let engine = AnyEngine::open(&config, &limits).unwrap();
        let change = crate::store::tests::sample("00000000-0000-4000-8000-0000000000a1", crate::model::Status::Pending, "2026-12-18T00:00:00.000Z");
        let request = serde_json::json!({});
        let numbers = |_: u64| -> Result<(), String> { Ok(()) };
        let mut save = |_: Attempt| -> Result<(), String> { Ok(()) };
        let semaphore = std::sync::Arc::new(tokio::sync::Semaphore::new(1));
        assert_send(&engine.check_at_start(&config));
        assert_send(&engine.ping(Duration::from_secs(1)));
        assert_send(&engine.reader_can_log_in(Duration::from_secs(1)));
        assert_send(&engine.describe(Work { limits: &limits, permit: None }, true));
        assert_send(&engine.read(Work { limits: &limits, permit: None }, &request));
        let input = ProposalInput { object: Value::Null, reason: String::new(), action: Action::Update, operations: Operations::Rows(Vec::new()) };
        assert_send(&engine.preview(Work { limits: &limits, permit: None }, input, PreviewOptions::change(), &numbers));
        assert_send(&engine.apply(&change, "tests", &mut save));
        assert_send(&engine.recover(&change));
        let table = TableName { schema: "public".into(), name: "t".into() };
        assert_send(&engine.size_estimate(&table, semaphore.try_acquire_owned().unwrap()));
    }

    #[tokio::test]
    async fn r1_7_an_engine_id_is_matched_exactly_and_an_unknown_one_is_quoted() {
        // Audit R1-7: "PostgreSQL" is not "postgresql", and an id this build does not know is
        // shown as quoted text, with what does not show escaped, never as a product's name.
        let config = sample_config("postgresql://r:p@127.0.0.1:1/app?sslmode=disable&connect_timeout=5");
        let engine = AnyEngine::open(&config, &Limits::default()).unwrap();
        let mut change = crate::store::tests::sample("00000000-0000-4000-8000-0000000000a3", crate::model::Status::Approved, "2026-12-18T00:00:00.000Z");
        let mut save = |_: Attempt| -> Result<(), String> { Ok(()) };
        for (id, shown) in [("PostgreSQL", "\"PostgreSQL\""), ("x\u{1b}[2J<b>", "\"x\\u001b[2J<b>\"")] {
            change.engine = Some(id.into());
            let ApplyOutcome::Stale(why, None) = engine.apply(&change, "tests", &mut save).await else { panic!("{id}: not stale") };
            assert!(why.contains(shown), "{id}: {why}");
            assert!(!why.contains('\u{1b}'), "{id}: {why}");
        }
    }

    #[tokio::test]
    async fn a_record_of_another_engine_is_stale_before_anything_connects() {
        // Plan 3.1 and REF-8: a MySQL record loads and draws in a Postgres build, and is never
        // applied, undone or recovered here. The writer points at a port nothing answers on;
        // the refusal comes at once.
        let config = sample_config("postgresql://r:p@127.0.0.1:1/app?sslmode=disable&connect_timeout=5");
        let engine = AnyEngine::open(&config, &Limits::default()).unwrap();
        let mut change = crate::store::tests::sample("00000000-0000-4000-8000-0000000000a2", crate::model::Status::Approved, "2026-12-18T00:00:00.000Z");
        change.engine = Some(MYSQL.into());
        let mut saved = false;
        let started = std::time::Instant::now();
        let mut save = |_: Attempt| -> Result<(), String> {
            saved = true;
            Ok(())
        };
        match engine.apply(&change, "tests", &mut save).await {
            ApplyOutcome::Stale(why, None) => {
                assert_eq!(why, "This change was reviewed on a MySQL database; this install is set up for PostgreSQL. Nothing was written.")
            }
            _ => panic!("not stale"),
        }
        assert!(!saved, "no attempt");
        assert!(matches!(engine.recover(&change).await, RecoveryOutcome::Unknown(why) if why.contains("reviewed on a MySQL database")));
        assert!(engine.undo_proposal(&change, "Undo.".into()).is_err_and(|r| r.0.starts_with("This change was reviewed on a MySQL database")));
        assert!(started.elapsed() < Duration::from_millis(500), "nothing connected");
        // The view of it is drawn as any record's.
        let view = crate::view::change_view(&change, String::new());
        assert_eq!(view.change_id, change.id);
    }

    #[test]
    fn an_install_of_an_engine_not_built_in_is_refused_before_connecting() {
        // Plan section 4: "This build of Chopmark was made without MySQL support."
        let mut config = sample_config("postgresql://r:p@127.0.0.1:1/app?sslmode=disable");
        config.version = 2;
        config.engine = Some(MYSQL.into());
        // A build made with MySQL takes its configuration (its own tests open one).
        if !cfg!(feature = "mysql") {
            assert_eq!(AnyEngine::open(&config, &Limits::default()).err().as_deref(), Some("This build of Chopmark was made without MySQL support. Nothing was changed."));
        }
        config.engine = Some(MONGODB.into());
        assert_eq!(AnyEngine::open(&config, &Limits::default()).err().as_deref(), Some("This build of Chopmark was made without MongoDB support. Nothing was changed."));
        config.engine = Some("oracle".into());
        assert_eq!(AnyEngine::open(&config, &Limits::default()).err().as_deref(), Some("This build of Chopmark does not know the database engine \"oracle\". Nothing was changed."));
        config.engine = None;
        config.version = 1;
        assert!(AnyEngine::open(&config, &Limits::default()).is_ok_and(|e| e.id() == POSTGRESQL));
    }
}
