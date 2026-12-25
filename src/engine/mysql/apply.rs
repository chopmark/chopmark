// Apply and recovery on MySQL (plan 6.9; rulings 8; the client's commit outcomes; audit M2).
//
// Apply, on a new writer connection with the settings fixed and checked:
//   0. a named lock for the change, GET_LOCK(<name>, 0), before any other statement: the name
//      is fixed text and a hash of the mark and the change id, so two copies of one
//      installation (a copied data directory served beside the original) name the same lock,
//      and the one that does not get it reads who holds it (IS_USED_LOCK and its own view of
//      the process list), sends no statement of the change and leaves the change pending
//      (rulings R3-2, R4-3); so does a GET_LOCK that answers NULL or an error. The lock goes
//      with the connection.
// Then, in one READ COMMITTED transaction:
//   1. the touch of the table and the chosen tables at the other end of its keys, the first
//      statement after START TRANSACTION, then of the two marker tables (their metadata locks
//      are held to the end, so the marker tables' shape is read under them: audit M2-11);
//   2. the server: uuid, read only flags and durability (sync_binlog too while the binary log
//      is on); the marker tables checked; the installation id; the database must be the one
//      the change was reviewed on;
//   3. the mark init put in chopmark.applied, read with FOR SHARE, then the change's marker
//      row: a row there is judged by marker::judge, as recovery judges it (audit M2-3, M2-8).
//      Only a row with Chopmark's seal, for a change this record shows an attempt of, means an
//      earlier attempt applied it; any other row ends the apply, written over never;
//   4. what the writer can reach;
//   5. the marker row inserted, sealed, early: its record lock makes any other apply of the
//      same change that got past the named lock wait, then meet the duplicate key;
//   6. the shape must be exactly the reviewed one, and support it;
//   7. each row locked by its key and compared byte for byte with the reviewed before-image
//      (stale, with the rows, when one differs); the asked columns written by key, with each
//      column MySQL sets by itself on update written the previewed text (plan 6.2 row 16);
//      never a column that is part of an index (audit M2-1); an insert writes every column
//      that is not generated with the reviewed text;
//   8. every row read back and compared byte for byte with the reviewed after-image, and no
//      column that is part of an index may differ from the before-image (audit M2-1); the
//      shape and the settings again; the marker's applied_at read for the receipt;
//   9. the attempt saved, then COMMIT, whose outcome is the client's (TxOutcome): Committed
//      is applied, NotCommitted is not applied (nothing written), Unknown is unknown.
//
// Only statements made in sql.rs are sent (audit M3-11): from fixed templates, with every
// name in backticks and every value as hex; none of them commits implicitly, and the writer
// can call no routine (grants.rs refuses an EXECUTE). So a transaction every reply showed open
// has committed nothing until COMMIT.
//
// Before COMMIT is sent, an outcome the client cannot know (a deadlock: MySQL ended the
// transaction itself; a conversation that broke) is settled at once by recovery's own
// reading, never by a guess: when the client saw its ROLLBACK answered, on the same connection,
// which still holds the change's named lock; otherwise the apply's session is ended (a guarded
// KILL through the writer's control connection) and the marker row is read on a new connection
// that takes the change's lock first, which it gets only once that session has ended.
//
// A lock wait (1205) before this apply's own marker row is inserted is settled the same way, never
// "not applied" at once (ruling R3-2, audit M5-1). Only a lock wait after this transaction
// inserted the marker row is on the application's rows: then no other apply of the change can
// have committed, and a rollback the client sees end is "not applied".
//
// After an apply whose COMMIT outcome is unknown, its session is ended the same way, and again in
// each recovery round until MySQL no longer lists it (ruling R4-4); the writer's sessions also
// end after 60 s idle (wait_timeout, settings.rs), which covers a restart of serve.
//
// Recovery (ruling R4-3), on a connection of its own: first the change's named lock,
// GET_LOCK(name, 0), as apply takes it. Every apply of the change holds that lock from before its
// first statement until its session ends, in this process or a copy of the installation; so while
// recovery holds it no apply of the change is running, and any earlier one has ended, committed
// or not. Not getting it is no verdict that round, and nothing of the change is read. Then, in
// one READ ONLY transaction at READ COMMITTED, set in the session before it (ruling C6): the
// marker tables touched, then their shape, the server and the database; the mark read with FOR
// SHARE, then the marker row with FOR SHARE (FACT-03: such a read waits on another session's
// uncommitted insert of the same key; under the change's lock that session is not an apply of
// Chopmark's). A lock wait means unknown this round; a row is judged by marker::judge; no row
// counts only while the mark is there, sealed, and the one the change was proposed under (audit
// M2-2). Then the change's table is touched (its metadata lock), its shape read and compared,
// and its rows read without any row lock, all in one statement, so from one consistent snapshot
// (ruling R3-4; see `rows_now`); they must agree (marker::confirm, marker::missing; audit M4-1,
// M4-4). Otherwise the change stays unknown, saying what was read and what stops it. The
// connection, and with it the lock, is kept until the service has saved the outcome.

use super::catalog::{self, read_table, shape_difference, support};
use super::conn;
use super::engine::{MySqlEngine, Round};
use super::marker::{self, Verdict};
use super::preview::{RecordShape, key_from_row, key_parts, read_row, reply_deadline, settings_hold, touch};
use super::sql::{self, Part, send, table_label};
use super::wire::{Access, CancelKey, Conn, Killed, TimeLimit, TxOutcome, WireError, time_limit_said};
use crate::engine::{ApplyOutcome, RecoveryOutcome};
use crate::model::{Action, Attempt, Cell, Change, Execution, StaleRows, key_text, row_digests_of};
use crate::refusal::json_string;
use crate::util::now_iso;
use std::collections::HashMap;

enum Stop {
    Stale(String),
    StaleRows(String, Option<StaleRows>),
    NotApplied(String),
    Unknown(String),
    Db(WireError),
}

impl From<WireError> for Stop {
    fn from(e: WireError) -> Stop {
        Stop::Db(e)
    }
}

fn capitalise(text: &str) -> String {
    let mut c = text.chars();
    match c.next() {
        Some(first) => first.to_uppercase().chain(c).collect(),
        None => String::new(),
    }
}

fn show(cell: Option<&Cell>) -> String {
    match cell.cloned().flatten() {
        Some(t) => json_string(&t),
        None => "null".into(),
    }
}

/// Why the outcome is unknown when chopmark.applied could not be read.
fn unreadable(e: &WireError) -> String {
    format!(
        "Chopmark could not read chopmark.applied to see whether an earlier attempt applied this change ({e}). Nothing was written by this attempt. {} {}",
        crate::engine::words::MYSQL_IF_NO_MARKER,
        crate::engine::words::MYSQL_IF_MARKER
    )
}

/// An apply's outcome from a marker row found before anything was written (marker::judge), once
/// `witnessed` has passed it through `marker::no_witness` (ruling R12, Addendum 6 point 3): an
/// approval that meets the marker row of an earlier attempt writes nothing and is never "applied"
/// on MySQL. A "cannot decide" begins its reason as the Postgres apply does ("Unknown. ", ruling
/// R29). The Applied arm is a backstop: no verdict reaches it.
fn outcome_of(verdict: Verdict) -> ApplyOutcome {
    match verdict {
        Verdict::Applied(_) => ApplyOutcome::Unknown(format!("Unknown. {}", crate::engine::words::MYSQL_NO_OUTCOME_FROM_MARKER)),
        Verdict::NotApplied(said) => ApplyOutcome::NotApplied(said),
        Verdict::Unknown(said) if said.starts_with(crate::engine::words::CANNOT_DECIDE) => ApplyOutcome::Unknown(format!("Unknown. {said}")),
        Verdict::Unknown(said) => ApplyOutcome::Unknown(said),
    }
}

/// Recovery's outcome from the same judgement, once passed through `marker::no_witness` (ruling
/// R12): on MySQL recovery never says "applied". The Applied arm is a backstop: no verdict reaches it.
fn recovered(verdict: Verdict) -> RecoveryOutcome {
    match verdict {
        Verdict::Applied(_) => RecoveryOutcome::Unknown(crate::engine::words::MYSQL_NO_OUTCOME_FROM_MARKER.into()),
        Verdict::NotApplied(said) => RecoveryOutcome::NotApplied(said),
        Verdict::Unknown(said) => RecoveryOutcome::Unknown(said),
    }
}

/// An apply's outcome when recovery's reading, on its behalf, gave no verdict: `account` is what
/// the apply itself saw (no full stop), `read` what the reading said. A reading that says Chopmark
/// cannot decide (ruling R12) comes first, so that the reason begins with it (ruling R29); any
/// other reading follows the apply's account, as before.
fn unknown_after_reading(account: &str, read: &str) -> ApplyOutcome {
    if read.starts_with(crate::engine::words::CANNOT_DECIDE) {
        ApplyOutcome::Unknown(format!("Unknown. {read} {account}."))
    } else {
        ApplyOutcome::Unknown(format!("{account}. Whether the change was written is not known yet: {read}"))
    }
}

struct Prepared {
    transaction_time: String,
    read_back: Vec<Vec<Cell>>,
}

enum Before {
    Prepared(Prepared),
    /// A marker row was there already, and says the outcome: nothing was written now.
    Decided(ApplyOutcome),
}

/// Touches the two marker tables, taking their metadata locks for the transaction, before
/// their shape is read (audit M2-11). A missing table is left to the shape check to name.
async fn touch_markers(conn: &mut Conn) -> Result<(), WireError> {
    for table in ["applied", "installation"] {
        match send::select(conn, &sql::touch("chopmark", table, false)).await {
            Ok(_) => {}
            Err(WireError::Server(e)) if e.code == 1146 => {}
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

/// What the change's rows hold now (marker::Rows), in the caller's transaction (audit M4-1,
/// M4-4). `touch`: open the table first, taking its metadata lock, before its shape is read
/// (recovery, with or without an attempt: audit M5-6; apply has touched it). `lock`: each row
/// read by its key with FOR SHARE (apply, for a change with an attempt on record); otherwise all
/// the rows in one statement with no lock (recovery, ruling R3-4).
///
/// Why recovery's read with no row lock sees what a locking read would, as far as the verdict
/// goes (review R6b-18). Recovery reads on a connection that holds the change's named lock
/// (ruling R4-3). Every apply of the change, in this process or a copy, takes that lock before its
/// first statement and holds it until its session ends; so when recovery holds it, every apply of
/// the change has ended and none is running: whatever an apply committed was committed before the
/// lock was let go. Under READ COMMITTED (set by recovery itself, ruling C6) the row statement
/// takes its snapshot when it starts, after the lock was taken, so it sees every such commit. A
/// locking read could differ only by waiting for a write that is not an apply's of this change
/// (an application's, uncommitted), and such a write can only make the rows hold neither image,
/// which is "unknown", retried. The marker row's FOR SHARE read still waits out another session's
/// uncommitted insert of the key (FACT-03); measured live: a plain read right after such a wait
/// sees the commit it waited for (conformance MY-R4-RACE-01 to -03, ruling B6). The read with no
/// lock never makes the application wait, and never makes it a deadlock victim (audit M5-3).
/// Lock waits on the table's metadata lock come back as errors.
async fn rows_now(conn: &mut Conn, engine: &MySqlEngine, change: &Change, reviewed: &RecordShape, touch: bool, lock: bool) -> Result<marker::Read, WireError> {
    let unreadable = |why: String| marker::Read { rows: marker::Rows::Unreadable(why), before: String::new(), others_differ: false };
    let (schema, name) = (&change.table.schema, &change.table.name);
    let label = table_label(schema, name);
    if touch {
        match send::select(conn, &sql::touch(schema, name, false)).await {
            Ok(_) => {}
            Err(WireError::Server(e)) if e.code == 1146 => return Ok(unreadable(format!("table {label} no longer exists"))),
            Err(e) => return Err(e),
        }
    }
    conn.set_budgets(conn::catalog_budgets(engine.limits.catalog_max_bytes));
    let Some(info) = read_table(conn, schema, name).await? else { return Ok(unreadable(format!("table {label} no longer exists"))) };
    if let Some(difference) = shape_difference(&reviewed.table, &info) {
        return Ok(unreadable(format!("table {label} changed since the review: {difference}")));
    }
    let mut now = Vec::new();
    for row in &change.rows {
        if key_text(&change.primary_key, &row.key) != key_text(&change.primary_key, &row.after_key) {
            return Ok(unreadable("the change gives a row a new primary key".into()));
        }
    }
    let too_large = || unreadable(format!("the rows are now larger than the limit of {} bytes", engine.limits.max_image_bytes));
    if lock {
        for row in &change.rows {
            match super::preview::read_row_shared(conn, &info, &row.key, engine.limits.max_image_bytes).await {
                Ok(found) => now.push(found),
                Err(WireError::TooLarge(_)) => return Ok(too_large()),
                Err(e) => return Err(e),
            }
        }
    } else {
        let keys: Vec<&crate::model::Key> = change.rows.iter().map(|r| &r.key).collect();
        match super::preview::read_rows_once(conn, &info, &keys, engine.limits.max_image_bytes).await {
            Ok(found) => now = found,
            Err(WireError::TooLarge(_)) => return Ok(too_large()),
            Err(e) => return Err(e),
        }
    }
    conn.set_budgets(conn::catalog_budgets(engine.limits.catalog_max_bytes));
    Ok(marker::rows_read(change, &now))
}

/// A marker row's verdict in apply, with the rows as its second witness (audit M4-1), as an
/// outcome may take it: what a committed write leaves is "cannot decide" on MySQL (ruling R12,
/// Addendum 6 point 3; `marker::no_witness`), and this apply writes nothing.
async fn witnessed(conn: &mut Conn, engine: &MySqlEngine, change: &Change, reviewed: &RecordShape, verdict: Verdict) -> Result<Verdict, Stop> {
    if matches!(verdict, Verdict::Unknown(_)) {
        return Ok(verdict);
    }
    let attempted = change.attempt.is_some();
    match rows_now(conn, engine, change, reviewed, false, attempted).await {
        Ok(read) => Ok(marker::no_witness(marker::confirm_read(verdict, attempted, true, &read).0, change, &read, true)),
        Err(e) if !attempted => Ok(marker::confirm(verdict, false, true, &marker::Rows::Unreadable(e.to_string()))),
        Err(e) => Err(Stop::Unknown(format!("Chopmark could not read the change's rows to check the marker row it found ({e}). Nothing was written by this attempt"))),
    }
}

/// The change's marker row, read again with FOR SHARE, judged, and witnessed by the rows.
async fn judged_row(conn: &mut Conn, engine: &MySqlEngine, change: &Change, reviewed: &RecordShape, first: bool) -> Result<ApplyOutcome, Stop> {
    let row = match marker::read_row(conn, &change.id, true).await {
        Ok(Some(row)) => row,
        Ok(None) => return Err(Stop::Unknown("the marker row for this change was there and then was not".into())),
        Err(e) => return Err(Stop::Unknown(unreadable(&e))),
    };
    let verdict = marker::judge_here(&row, &change.id, &change.digest, change.attempt.is_some(), true, first, &engine.lock_secret);
    Ok(outcome_of(witnessed(conn, engine, change, reviewed, verdict).await?))
}

/// The mark, then an earlier attempt's marker row, as apply reads them (step 3).
async fn earlier_attempt(conn: &mut Conn, engine: &MySqlEngine, change: &Change, reviewed: &RecordShape, first: bool) -> Result<Option<ApplyOutcome>, Stop> {
    let attempted = change.attempt.is_some();
    let installation = change.database.installation_id.clone().unwrap_or_default();
    let mark = marker::read_mark(conn, &engine.lock_secret, &installation, true).await.map_err(|e| if locked(&e) { Stop::Db(e) } else { Stop::Unknown(unreadable(&e)) })?;
    match marker::read_row(conn, &change.id, false).await {
        Ok(Some(_)) => Ok(Some(judged_row(conn, engine, change, reviewed, first).await?)),
        Ok(None) if attempted => match marker::untrusted_for(&mark, reviewed.marker_token.as_deref()) {
            // An earlier attempt's marker would be gone with the table's rows.
            Some(why) => Err(Stop::Unknown(format!(
                "Chopmark cannot read whether an earlier attempt applied this change: {why}, so its having no row for this change proves nothing. Nothing was written by this attempt. {}",
                marker::LOOK
            ))),
            // No marker row: the earlier attempt did not commit only if the rows say so too (audit M4-4).
            None => match rows_now(conn, engine, change, reviewed, false, true).await {
                Ok(read) => match marker::missing(true, false, &read.rows) {
                    Verdict::NotApplied(_) => Ok(None),
                    Verdict::Unknown(why) | Verdict::Applied(why) => Err(Stop::Unknown(format!("Chopmark cannot read whether an earlier attempt applied this change: {why} Nothing was written by this attempt"))),
                },
                Err(e) => Err(Stop::Unknown(format!("Chopmark could not read the change's rows to see whether an earlier attempt applied it ({e}). Nothing was written by this attempt"))),
            },
        },
        Ok(None) => match marker::untrusted(&mark) {
            Some(why) => Err(Stop::NotApplied(format!("Chopmark will not write: {why}. {}", marker::REMARK))),
            // Audit M4-11: only under the mark the change was proposed under, so that recovery
            // can read its outcome if the reply to COMMIT is lost.
            None if marker::untrusted_for(&mark, reviewed.marker_token.as_deref()).is_some() => Err(Stop::Stale(marker::MARKED_AGAIN.into())),
            None => Ok(None),
        },
        Err(e) => Err(Stop::Unknown(unreadable(&e))),
    }
}

#[allow(clippy::too_many_arguments)]
async fn prepare(conn: &mut Conn, engine: &MySqlEngine, change: &Change, reviewed: &RecordShape, approver: &str, first: bool, started: &mut bool, marked: &mut bool) -> Result<Before, Stop> {
    let limits = &engine.limits;
    let table = &reviewed.table;
    let label = table_label(&change.table.schema, &change.table.name);
    let action = change.action();
    conn.set_budgets(conn::catalog_budgets(limits.catalog_max_bytes));
    // 0. The database, before any transaction: the one the change was reviewed on, taking writes.
    match super::preview::precheck(conn, engine, &change.database).await? {
        Some((why, false)) => return Err(Stop::NotApplied(why)),
        Some((reached, true)) => {
            return Err(Stop::NotApplied(format!(
                "this change was reviewed on another database than the one Chopmark is connected to now, {reached}. Chopmark writes a change only to the database it was reviewed on"
            )));
        }
        None => {}
    }
    if let Some(why) = super::grants::before_apply(conn, engine, change).await? { return Err(if change.attempt.is_some() { Stop::Unknown(why) } else { Stop::NotApplied(why) }); }
    send::execute(conn, &sql::read_committed()).await?;
    // From here a transaction may be open: its end must be made certain.
    *started = true;
    conn.start_transaction(Access::ReadWrite).await?;
    // 1. The touch, first; then the marker tables'.
    let target = (change.table.schema.clone(), change.table.name.clone());
    let writable = action == Action::Update && engine.tables.iter().any(|t| t.schema == target.0 && t.name == target.1 && t.granted().contains(&Action::Update));
    if let Err(e) = touch(conn, &target, &table.partners(&engine.chosen), writable).await {
        if matches!(&e, WireError::Server(s) if s.code == 1146) {
            return Err(Stop::Stale(format!("table {label} no longer exists")));
        }
        return Err(e.into());
    }
    if let Err(e) = touch_markers(conn).await {
        return Err(if locked(&e) { Stop::Db(e) } else { Stop::Unknown(unreadable(&e)) });
    }
    // 2. The server and the database.
    let identity = catalog::read_identity(conn).await?;
    if let Some(why) = identity.refusal() {
        return Err(Stop::NotApplied(why));
    }
    let differences = marker::check(conn).await?;
    if !differences.is_empty() {
        let why = marker::sentence(&differences);
        return Err(if change.attempt.is_some() { Stop::Unknown(format!("Chopmark cannot read whether an earlier attempt applied this change: {why}")) } else { Stop::NotApplied(why) });
    }
    let mut now = engine.identity_now(&identity);
    now.installation_id = catalog::read_installation_id(conn).await?;
    if let Some(difference) = catalog::identity_difference(&change.database, &now) {
        return Err(Stop::NotApplied(format!(
            "this change was reviewed on another database than the one Chopmark is connected to now ({}): {difference}. Chopmark writes a change only to the database it was reviewed on",
            now.label
        )));
    }
    // 3. The mark and an earlier attempt's marker row.
    if let Some(outcome) = earlier_attempt(conn, engine, change, reviewed, first).await? {
        return Ok(Before::Decided(outcome));
    }
    // 4. Reach.
    let reach = super::grants::check(conn, &engine.writer_expected).await?;
    if !reach.problems.is_empty() {
        return Err(Stop::NotApplied(super::grants::sentence(&engine.roles.writer, &reach.problems)));
    }
    // 5. The marker row, sealed, early.
    let seal = marker::seal(&engine.lock_secret, &change.id, &change.digest);
    match send::run(conn, &sql::marker_insert(&change.id, &change.digest, approver, &seal)).await {
        Ok(1) => *marked = true,
        Ok(n) => return Err(Stop::Unknown(format!("MySQL said the marker row was inserted {n} times"))),
        Err(WireError::Server(e)) if e.code == 1062 => {
            // Another attempt committed its marker while this one waited for its lock: judged
            // as any row found (this record shows no attempt of its own yet).
            return judged_row(conn, engine, change, reviewed, first).await.map(Before::Decided);
        }
        Err(e) => return Err(e.into()),
    }
    // 6. The shape and support, as reviewed.
    let info = read_table(conn, &change.table.schema, &change.table.name).await?.ok_or_else(|| Stop::Stale(format!("table {label} no longer exists")))?;
    if let Some(difference) = shape_difference(table, &info) {
        return Err(Stop::Stale(format!("the table changed since the review: {difference}")));
    }
    let support = support(Some(&info), &engine.chosen, &engine.own_definers());
    if !support.possible(action) {
        return Err(Stop::Stale(match action {
            Action::Update => format!("table {label} is no longer supported: {}", support.reasons_for(action).join("; ")),
            Action::Insert => format!("rows can no longer be inserted into {label}: {}", support.reasons_for(action).join("; ")),
            Action::Delete => format!("rows can no longer be deleted from {label}: {}", support.reasons_for(action).join("; ")),
        }));
    }
    if let Some(settings) = engine.tables.iter().find(|t| t.schema == change.table.schema && t.name == change.table.name)
        && let Some(why) = super::preview::not_granted(settings, action)
    {
        return Err(Stop::Stale(why));
    }
    let read_back = match action {
        Action::Update => {
            for row in &change.rows {
                for column in row.asked.keys() {
                    if let Some(why) = support.locked(column) {
                        return Err(Stop::Stale(format!("column \"{column}\" cannot be changed: it is {why}")));
                    }
                }
            }
            write_update(conn, engine, change, &info).await?
        }
        Action::Insert => {
            for (column, why) in &support.null_columns {
                let Some(i) = change.columns.iter().position(|c| c.name == *column) else { continue };
                if let Some(row) = change.rows.iter().find(|r| r.after.get(i).cloned().flatten().is_some()) {
                    return Err(Stop::Stale(format!(
                        "column \"{column}\" of the new row with primary key {} holds a value, and must now be null: it is {why}",
                        key_text(&change.primary_key, &row.key)
                    )));
                }
            }
            write_insert(conn, engine, change, &info).await?
        }
        Action::Delete => return Err(Stop::Stale(format!("rows can no longer be deleted from {label}: {}", catalog::DELETES))),
    };
    // 8. The shape and the settings again, then the marker's time.
    conn.set_budgets(conn::catalog_budgets(limits.catalog_max_bytes));
    let written = read_table(conn, &change.table.schema, &change.table.name).await?.ok_or_else(|| Stop::Stale(format!("table {label} no longer exists")))?;
    if let Some(difference) = shape_difference(table, &written) {
        return Err(Stop::Stale(format!("the table changed while Chopmark was writing the change: {difference}")));
    }
    if let Some(why) = settings_hold(conn, limits.lock_timeout_ms).await? {
        return Err(Stop::NotApplied(why));
    }
    let transaction_time = match marker::read_row(conn, &change.id, false).await? {
        Some(row) if row.digest == change.digest && row.seal.as_deref() == Some(seal.as_str()) => row.applied_at,
        _ => return Err(Stop::NotApplied("the marker row this attempt inserted could not be read back".into())),
    };
    Ok(Before::Prepared(Prepared { transaction_time, read_back }))
}

/// Each reviewed row, locked by its key, must still be exactly its before-image.
async fn lock_and_compare(conn: &mut Conn, engine: &MySqlEngine, change: &Change, info: &catalog::TableShape) -> Result<HashMap<String, Vec<Cell>>, Stop> {
    let pk = &change.primary_key;
    let limit = engine.limits.max_image_bytes;
    let mut keys: Vec<&crate::model::Key> = change.rows.iter().map(|r| &r.key).collect();
    keys.sort_by(|a, b| super::preview::key_order(pk, a, b));
    let mut current: HashMap<String, Vec<Cell>> = HashMap::new();
    if let Some(why) = settings_hold(conn, engine.limits.lock_timeout_ms).await? {
        return Err(Stop::NotApplied(why));
    }
    for key in keys {
        match read_row(conn, info, key, true, limit).await {
            Ok(Some(row)) => {
                current.insert(key_text(pk, key), row);
            }
            Ok(None) => {}
            Err(WireError::TooLarge(_)) => return Err(Stop::Stale(format!("the target rows are now larger than the limit of {limit} bytes"))),
            Err(e) => return Err(e.into()),
        }
    }
    for row in &change.rows {
        let k = key_text(pk, &row.key);
        let Some(now) = current.get(&k) else {
            return Err(Stop::StaleRows(format!("the row with primary key {k} no longer exists, or its key changed"), StaleRows::of(change, &current)));
        };
        if let Some(i) = (0..row.before.len().max(now.len())).find(|i| row.before.get(*i) != now.get(*i)) {
            let column = change.columns.get(i).map(|c| c.name.as_str()).unwrap_or("?");
            return Err(Stop::StaleRows(
                format!("the row with primary key {k} changed since the review: column \"{column}\" was {} and is now {}", show(row.before.get(i)), show(now.get(i))),
                StaleRows::of(change, &current),
            ));
        }
    }
    Ok(current)
}

/// Reads each row back and compares it with its reviewed after-image, every cell byte for byte.
async fn read_back(conn: &mut Conn, engine: &MySqlEngine, change: &Change, info: &catalog::TableShape) -> Result<Vec<Vec<Cell>>, Stop> {
    let pk = &change.primary_key;
    let limit = engine.limits.max_image_bytes;
    let mut out = Vec::new();
    for row in &change.rows {
        let k = key_text(pk, &row.after_key);
        let now = match read_row(conn, info, &row.after_key, false, limit).await {
            Ok(Some(now)) => now,
            Ok(None) => return Err(Stop::NotApplied(format!("the row with primary key {k} could not be read back after the write"))),
            Err(WireError::TooLarge(_)) => return Err(Stop::NotApplied(format!("the before and after images came out larger than the limit of {limit} bytes"))),
            Err(e) => return Err(e.into()),
        };
        for (i, column) in change.columns.iter().enumerate() {
            if now.get(i) != row.after.get(i) {
                return Err(Stop::NotApplied(format!(
                    "the database produced a different result than the review showed: row {k}, column \"{}\": reviewed {}, now {}",
                    column.name,
                    show(row.after.get(i)),
                    show(now.get(i))
                )));
            }
        }
        if key_text(pk, &key_from_row(info, &now)) != k {
            return Err(Stop::NotApplied(format!("the row with primary key {k} read back with another key")));
        }
        out.push(now);
    }
    Ok(out)
}

/// The columns an update writes in one row: the asked ones, and each column MySQL sets by
/// itself on update with the previewed text (plan 6.2 row 16); refused when one of them is
/// part of an index (audit M2-1: apply never writes such a column).
fn update_set<'a>(change: &'a Change, row: &'a crate::model::RowImages, info: &'a catalog::TableShape) -> Result<Vec<Part<'a>>, Stop> {
    let mut set: Vec<Part> = row.asked.0.iter().map(|(c, v)| (c.as_str(), v.as_deref(), info.column(c).and_then(|c| c.collation.as_deref()))).collect();
    for column in info.auto_updated() {
        if row.asked.contains_key(column) {
            continue;
        }
        let Some(i) = change.columns.iter().position(|c| c.name == column) else { continue };
        set.push((column, row.after.get(i).and_then(|c| c.as_deref()), None));
    }
    if let Some((column, _, _)) = set.iter().find(|(c, _, _)| info.indexed(c)) {
        return Err(Stop::NotApplied(format!(
            "this change would write column \"{column}\", which is part of an index, and Chopmark never writes such a column in this release (MySQL does not show it the foreign keys of tables it was not given)"
        )));
    }
    Ok(set)
}

async fn write_update(conn: &mut Conn, engine: &MySqlEngine, change: &Change, info: &catalog::TableShape) -> Result<Vec<Vec<Cell>>, Stop> {
    let pk = &change.primary_key;
    let before = lock_and_compare(conn, engine, change, info).await?;
    let mut ordered: Vec<&crate::model::RowImages> = change.rows.iter().collect();
    ordered.sort_by(|a, b| super::preview::key_order(pk, &a.key, &b.key));
    for row in ordered {
        let k = key_text(pk, &row.key);
        let set = update_set(change, row, info)?;
        match send::run(conn, &sql::update_row(&info.schema, &info.name, &set, &key_parts(info, &row.key))).await? {
            1 => {}
            n => return Err(Stop::Stale(format!("the row with primary key {k} was matched {n} times, not once"))),
        }
    }
    let after = read_back(conn, engine, change, info).await?;
    // Audit M2-1: no column that is part of an index may have changed, whatever changed it.
    for (row, now) in change.rows.iter().zip(&after) {
        let k = key_text(pk, &row.key);
        if let Some(column) = before.get(&k).and_then(|was| catalog::indexed_change(info, was, now)) {
            return Err(Stop::NotApplied(format!(
                "the update changed column \"{column}\" of the row with primary key {k}, which is part of an index; a foreign key Chopmark cannot see could carry such a change into another table, so Chopmark rolled it back"
            )));
        }
    }
    Ok(after)
}

async fn write_insert(conn: &mut Conn, engine: &MySqlEngine, change: &Change, info: &catalog::TableShape) -> Result<Vec<Vec<Cell>>, Stop> {
    let pk = &change.primary_key;
    let limit = engine.limits.max_image_bytes;
    if let Some(why) = settings_hold(conn, engine.limits.lock_timeout_ms).await? {
        return Err(Stop::NotApplied(why));
    }
    // A row with a reviewed key there already: stale (the unique key is the guard; this
    // only says it plainly).
    for row in &change.rows {
        if read_row(conn, info, &row.key, false, limit).await?.is_some() {
            return Err(Stop::Stale(format!("a row with primary key {} exists already", key_text(pk, &row.key))));
        }
    }
    // The after image's cells are the columns but the virtual generated ones (ruling H1).
    let stored = info.stored();
    let given: Vec<usize> = (0..stored.columns.len()).filter(|i| !stored.columns[*i].generated()).collect();
    for row in &change.rows {
        let cells: Vec<Part> = given.iter().map(|i| (stored.columns[*i].name.as_str(), row.after.get(*i).and_then(|c| c.as_deref()), stored.columns[*i].collation.as_deref())).collect();
        match send::run(conn, &sql::insert_row(&info.schema, &info.name, &cells)).await? {
            1 => {}
            n => return Err(Stop::NotApplied(format!("MySQL inserted {n} rows for one, the row with primary key {}", key_text(pk, &row.key)))),
        }
    }
    read_back(conn, engine, change, info).await
}

/// Whether a server error ended the statement only, leaving the transaction open (a lock
/// wait timeout), as opposed to the transaction.
fn locked(e: &WireError) -> bool {
    matches!(e, WireError::Server(s) if s.code == 1205 || s.code == 3572)
}

/// How long an apply waits, after it sent KILL for a session it may have left on the server, for
/// MySQL to stop listing it before it answers (ruling R4-4). Recovery rounds go on from there.
const LEFT_SESSION_WAIT: std::time::Duration = std::time::Duration::from_secs(1);

/// How long an apply that stopped before COMMIT waits for its own session to end, before
/// recovery's reading takes the change's lock on a new connection.
const SETTLE_WAIT: std::time::Duration = std::time::Duration::from_secs(2);

/// What an apply's or recovery's GET_LOCK(name, 0) gave when it did not give the lock (rulings
/// R3-2, R4-3). None of it is a verdict.
enum NoLock {
    /// 0: another session holds the lock.
    Held(Holder),
    /// NULL, or an answer that is not 0 or 1.
    Null(String),
    /// The statement failed; the connection is not used again.
    Failed(WireError),
}

/// Who holds a change's named lock, as far as the writer's account can read it (ruling R4-3).
#[derive(Debug, PartialEq)]
enum Holder {
    /// A connection the writer's account sees as one of its own in the process list.
    Writer(u64),
    /// A connection the writer's account does not see as its own: another account's session.
    Other(u64),
    /// No session held it any more when Chopmark asked which one did.
    Released,
    /// Two looks found two sessions, and neither showed whose it is (ruling R-LOCK-1).
    Changing(u64, u64),
    /// Chopmark could not read which session holds it.
    Unread(String),
}

/// The holder from `sql::lock_holder`'s answer (pure, for tests).
fn holder_of(row: Option<&Vec<Option<String>>>, writer: &str) -> Holder {
    let Some(row) = row else { return Holder::Unread("MySQL gave no answer".into()) };
    let id = row.first().cloned().flatten().and_then(|t| t.trim().parse::<u64>().ok());
    match (id, row.get(1).cloned().flatten()) {
        (None, _) => Holder::Released,
        (Some(id), Some(user)) if user == writer => Holder::Writer(id),
        (Some(id), _) => Holder::Other(id),
    }
}

/// What two looks at the lock's holder show together (pure, for tests; ruling R-LOCK-1). One look
/// reads the holder's id and then the process list, and the holder can leave in between: an id
/// with no user is then no session of another account. So `Other` is said only when both looks
/// give it with the same id. A first look that names the holder, or finds none, stands.
fn settled(first: Holder, second: Holder) -> Holder {
    match (first, second) {
        (Holder::Other(a), Holder::Other(b)) if a != b => Holder::Changing(a, b),
        (Holder::Other(_), second) => second,
        (first, _) => first,
    }
}

/// One look at who holds that lock, on the connection that asked for it.
async fn look(conn: &mut Conn, engine: &MySqlEngine, name: &str) -> Holder {
    match send::rows(conn, &sql::lock_holder(name)).await {
        Ok(rows) => holder_of(rows.first(), &engine.roles.writer),
        Err(e) => Holder::Unread(e.to_string()),
    }
}

/// GET_LOCK(name, 0) on this connection; when it does not give the lock, who holds it.
async fn take_lock(conn: &mut Conn, engine: &MySqlEngine, name: &str) -> Result<(), NoLock> {
    let answer = match send::rows(conn, &sql::get_lock(name)).await {
        Ok(rows) => rows.first().and_then(|r| r.first()).cloned().flatten(),
        Err(e) => return Err(NoLock::Failed(e)),
    };
    match answer.as_deref() {
        Some("1") => Ok(()),
        Some("0") => {
            let first = look(conn, engine, name).await;
            let holder = match first {
                Holder::Other(_) => {
                    let second = look(conn, engine, name).await;
                    settled(first, second)
                }
                named => named,
            };
            Err(NoLock::Held(holder))
        }
        other => Err(NoLock::Null(other.unwrap_or("NULL").to_string())),
    }
}

/// Ends a connection whose GET_LOCK did not give the lock.
async fn drop_unlocked(conn: Conn, no: &NoLock) {
    match no {
        NoLock::Failed(_) => conn.destroy(),
        _ if conn.is_open() => conn.close().await,
        _ => conn.destroy(),
    }
}

/// What an apply that did not get the change's lock sent (review R6b-11, state 4: its login,
/// its session setup and GET_LOCK were sent, so never "sent nothing").
const SENT: &str = "This process sent no statement of the change.";

/// What the person is told when an apply did not get the change's lock (rulings R3-2, R4-3;
/// audit M6-12, M6-18; review R6b-11): what MySQL said, and who holds the lock as far as Chopmark
/// read it, never a cause it has not read. The service adds that the change is still pending, or
/// that it could not be put back (M6-17).
fn busy_in_apply(no: &NoLock, writer: &str) -> String {
    match no {
        NoLock::Held(Holder::Writer(id)) => format!(
            "MySQL says another session holds the lock Chopmark takes to apply this change: connection {id}, a session of Chopmark's own account {writer}. So most likely another Chopmark process (a copy of this installation, served from another folder or machine) is applying this change now, or checking it. {SENT}"
        ),
        NoLock::Held(Holder::Other(id)) => format!(
            "MySQL says another session holds the lock Chopmark takes to apply this change: connection {id}, a session of another account than Chopmark's {writer}. Chopmark applies changes only as {writer}, so that session is not an apply of Chopmark's, and Chopmark cannot see why it holds the lock. {SENT}"
        ),
        NoLock::Held(Holder::Released) => format!(
            "Another session held the lock Chopmark takes to apply this change a moment ago (MySQL's GET_LOCK answered 0), and it is not held now: when Chopmark asked which session holds it, none held it any more. {SENT} You can try again."
        ),
        NoLock::Held(Holder::Changing(a, b)) => format!(
            "MySQL says another session holds the lock Chopmark takes to apply this change (GET_LOCK answered 0); Chopmark looked twice and found two sessions (connection {a}, then connection {b}), so it could not tell whose session holds it. {SENT} You can try again."
        ),
        NoLock::Held(Holder::Unread(e)) => format!(
            "MySQL says another session holds the lock Chopmark takes to apply this change (GET_LOCK answered 0); Chopmark could not read which session ({e}). {SENT} You can try again."
        ),
        NoLock::Null(answer) => format!(
            "MySQL did not give Chopmark the lock it takes to apply this change: GET_LOCK answered {answer}, which MySQL gives on an error of its own. {SENT}"
        ),
        // Audit M7-13 (U3): the error's own full stop is not doubled.
        NoLock::Failed(e) => format!("Chopmark could not take the lock it takes to apply this change: {}. {SENT}", e.to_string().trim_end_matches('.')),
    }
}

/// What recovery says when it did not get the change's lock (ruling R4-3): no verdict that round,
/// and nothing of the change read. `left`: the connection id of the session an apply of this
/// change left on the server, when this process knows it (ruling R4-4).
fn busy_in_recovery(no: &NoLock, writer: &str, left: Option<u64>) -> String {
    let none = "Recovery read nothing of this change this round. Chopmark will try again.";
    match no {
        NoLock::Held(Holder::Writer(id)) if left == Some(*id) => format!(
            "Recovery cannot read this change yet: the session its apply left on the server (connection {id}) still holds the change's lock in MySQL. Chopmark sends KILL for that session again each round and looks again; MySQL also ends it once it has been idle for 60 seconds. {none}"
        ),
        NoLock::Held(Holder::Writer(id)) => format!(
            "Recovery cannot read this change yet: a session of Chopmark's own account {writer} (connection {id}) holds the change's lock in MySQL. That is most likely another Chopmark process (a copy of this installation) applying or checking this change, or a session an apply or a check of this change left on the server, such as one of this process before serve was restarted (MySQL ends such a session once it has been idle for 60 seconds). {none}"
        ),
        NoLock::Held(Holder::Other(id)) => format!(
            "Recovery cannot read this change yet: a session of another account than Chopmark's {writer} (connection {id}) holds the change's lock in MySQL, and Chopmark cannot see why. {none}"
        ),
        NoLock::Held(Holder::Released) => format!(
            "Recovery cannot read this change yet: another session held the change's lock in MySQL when recovery asked for it, and none did a moment later. {none}"
        ),
        NoLock::Held(Holder::Changing(a, b)) => format!(
            "Recovery cannot read this change yet: another session holds the change's lock in MySQL; Chopmark looked twice and found two sessions (connection {a}, then connection {b}), so it could not tell whose session holds it. {none}"
        ),
        NoLock::Held(Holder::Unread(e)) => format!("Recovery cannot read this change yet: another session holds the change's lock in MySQL; Chopmark could not read which ({e}). {none}"),
        NoLock::Null(answer) => format!("Recovery cannot read this change yet: MySQL did not give it the change's lock (GET_LOCK answered {answer}). {none}"),
        NoLock::Failed(e) => format!("Recovery could not take the change's lock in MySQL ({e}). {none}"),
    }
}

/// What became of a session an apply may have left on the server, for its sentence (ruling
/// R4-4; audit M2-15: the KILL is named only when it went through).
fn left_session(killed: &Killed, gone: bool) -> String {
    match (killed, gone) {
        (Killed::Done, true) => "Chopmark then ended that connection's session in MySQL (KILL)".into(),
        (Killed::Done, false) => "Chopmark then sent KILL for that connection's session, which MySQL accepted; recovery looks again in each round until MySQL no longer lists it".into(),
        (Killed::Gone | Killed::Restarted, _) | (_, true) => "MySQL no longer listed that connection's session when Chopmark looked".into(),
        (Killed::NotSent(k) | Killed::NotConfirmed(k), false) => format!(
            "Chopmark could not end that connection's session yet ({k}); it tries again in each recovery round until MySQL no longer lists it, and MySQL also ends it once it has been idle for 60 seconds"
        ),
    }
}

/// The name of the one turn an installation gives to previews and applies on tables with
/// expressions of their owner (rulings H4, J2): fixed text and 40 hex digits of HMAC-SHA256,
/// under the configuration's lock_secret, of the installation id. Every process of one
/// installation names the same lock; an account that knows the installation id but not the
/// secret cannot compute it.
pub fn turn_name(secret: &str, installation: &str) -> String {
    format!("chopmark_turn_{}", &marker::turn_key(secret, installation)[..40])
}

/// The name of the lock that says an approval is waiting for the turn, or holds it (ruling K1):
/// keyed as the turn's name is, with another message.
pub fn waiting_name(secret: &str, installation: &str) -> String {
    format!("chopmark_wait_{}", &marker::waiting_key(secret, installation)[..40])
}

/// Why a preview or an apply did not get the turn (rulings H4, K1).
pub(super) enum NoTurn {
    /// GET_LOCK answered 0: another session held the lock for the whole wait, of so many ms.
    Busy(u64),
    /// A preview: an approval is waiting for the turn, or holds it, and approvals come first.
    ApprovalFirst,
    /// GET_LOCK answered NULL, or something else.
    Null(String),
    Failed(WireError),
}

fn installation_of(engine: &MySqlEngine) -> String {
    engine.database.installation_id.clone().unwrap_or_default()
}

/// Whether an approval is waiting for the turn, or holds it (ruling K1): the waiting lock is not
/// free. An answer other than 1 counts as not free.
pub(super) async fn approval_waiting(conn: &mut Conn, engine: &MySqlEngine) -> Result<bool, WireError> {
    let name = waiting_name(&engine.lock_secret, &installation_of(engine));
    let rows = send::rows(conn, &sql::is_free_lock(&name)).await?;
    Ok(rows.first().and_then(|r| r.first()).cloned().flatten().as_deref() != Some("1"))
}

/// A preview takes the turn (rulings H4, K1) on this connection: not while an approval waits for
/// it or holds it, and given up at once (the preview is refused and its connection ends) when an
/// approval came while it waited. It waits up to the lock time limit; the turn is held until the
/// connection ends.
pub(super) async fn take_turn(conn: &mut Conn, engine: &MySqlEngine) -> Result<(), NoTurn> {
    if approval_waiting(conn, engine).await.map_err(NoTurn::Failed)? {
        return Err(NoTurn::ApprovalFirst);
    }
    let seconds = super::settings::lock_seconds(engine.limits.lock_timeout_ms);
    let name = turn_name(&engine.lock_secret, &installation_of(engine));
    match send::rows(conn, &sql::get_lock_waiting(&name, seconds)).await {
        Ok(rows) => match rows.first().and_then(|r| r.first()).cloned().flatten().as_deref() {
            Some("1") if approval_waiting(conn, engine).await.map_err(NoTurn::Failed)? => Err(NoTurn::ApprovalFirst),
            Some("1") => Ok(()),
            Some("0") => Err(NoTurn::Busy(seconds * 1000)),
            other => Err(NoTurn::Null(other.unwrap_or("NULL").to_string())),
        },
        Err(e) => Err(NoTurn::Failed(e)),
    }
}

/// An apply takes the turn (ruling K1): first the waiting lock, behind any other approval (MySQL
/// grants a named lock to its waiters in turn), which tells every preview to give the turn up;
/// then the turn itself, which a preview gives up between two of its rows. Each is waited for in
/// one GET_LOCK, up to what is left of the apply's time limit (its reply is waited for that long,
/// and 5 s). Both are held until the connection ends; nothing takes them in the other order, and
/// no preview waits for the waiting lock, so no two sessions of Chopmark's can wait for each other.
pub(super) async fn take_turn_for_apply(conn: &mut Conn, engine: &MySqlEngine, reply: std::time::Duration) -> Result<(), NoTurn> {
    let installation = installation_of(engine);
    let began = std::time::Instant::now();
    for name in [waiting_name(&engine.lock_secret, &installation), turn_name(&engine.lock_secret, &installation)] {
        let seconds = conn.time_left().unwrap_or(std::time::Duration::from_millis(engine.limits.write_timeout_ms)).as_secs();
        if seconds == 0 {
            return Err(NoTurn::Busy(began.elapsed().as_millis() as u64));
        }
        conn.set_reply_timeout(std::time::Duration::from_secs(seconds) + std::time::Duration::from_secs(5));
        let answer = send::rows(conn, &sql::get_lock_waiting(&name, seconds)).await;
        conn.set_reply_timeout(reply);
        match answer {
            Ok(rows) => match rows.first().and_then(|r| r.first()).cloned().flatten().as_deref() {
                Some("1") => {}
                Some("0") => return Err(NoTurn::Busy(began.elapsed().as_millis() as u64)),
                other => return Err(NoTurn::Null(other.unwrap_or("NULL").to_string())),
            },
            Err(e) => return Err(NoTurn::Failed(e)),
        }
    }
    Ok(())
}

/// What a preview or an apply that did not get the turn says (rulings H4, K1, K5), with no full
/// stop. It never says who holds the lock: any session of the database that knows its name can.
pub(super) fn no_turn(no: &NoTurn, apply: bool) -> String {
    let what = "tables whose owner wrote expressions that MySQL computes when it writes the table's rows (generated columns, index expressions, CHECK constraints, defaults that are expressions)";
    let who = "That may be another change being previewed or applied by this Chopmark or by another copy of this installation, or another session of the database";
    match no {
        NoTurn::Busy(ms) => format!(
            "Chopmark's turn for {what} was held by another session for the {} this {} waited for it. {who}. Chopmark works on such tables one change at a time. Try again in a moment",
            super::wire::time_limit_said(*ms),
            if apply { "approval" } else { "preview" }
        ),
        NoTurn::ApprovalFirst => approval_first(false),
        NoTurn::Null(answer) => format!("MySQL did not give Chopmark its turn for {what}: GET_LOCK answered {answer}, which MySQL gives on an error of its own. Try again in a moment"),
        NoTurn::Failed(e) => format!("Chopmark could not take its turn for {what} ({})", e.to_string().trim_end_matches('.')),
    }
}

/// Why a preview was refused for an approval (ruling K1), with no full stop. `wrote`: the
/// preview had written rows in its transaction, which its rollback takes back.
pub(super) fn approval_first(wrote: bool) -> String {
    format!(
        "An approval of another change on a table whose owner wrote expressions that MySQL computes when it writes the table's rows is waiting for Chopmark's turn for such tables, as far as Chopmark can tell (the lock that says so is held, and any session of the database that knows its name could hold it), and approvals come before previews, so this preview gave the turn up{}. Try again in a moment",
        if wrote { " and rolled back what it had written" } else { "" }
    )
}

/// The name of the change's lock, as apply takes it (ruling R3-2) and recovery takes it (R4-3).
fn change_lock_name(change: &Change) -> String {
    let installation = change.database.installation_id.clone().unwrap_or_default();
    let mark = RecordShape::from_record(&change.shape).ok().and_then(|s| s.marker_token).unwrap_or(installation);
    lock_name(&mark, &change.id)
}

/// Applies an approved change (see the top of this file).
pub async fn apply(engine: &MySqlEngine, change: &Change, approver: &str, save_attempt: &mut (dyn FnMut(Attempt) -> Result<(), String> + Send)) -> ApplyOutcome {
    if let Some(why) = change.earlier_rules() {
        return ApplyOutcome::Stale(format!("{}. Nothing was written.", capitalise(&why)), None);
    }
    let label = table_label(&change.table.schema, &change.table.name);
    let reviewed = match RecordShape::from_record(&change.shape) {
        Ok(shape) => shape,
        Err(e) => return ApplyOutcome::Stale(format!("The record's table shape cannot be read ({e}). Nothing was written."), None),
    };
    // Ruling H1: an earlier build's images hold virtual generated columns, which this build
    // never reads; such a change is final here, and says why.
    if matches!(super::preview::without_virtual(change), std::borrow::Cow::Owned(_)) {
        return ApplyOutcome::Stale(format!("{}.", super::preview::EARLIER_IMAGES), None);
    }
    // Tonight no delete, and no column in an index, is ever written (plan 6.1): said before
    // anything connects.
    match change.action() {
        Action::Delete => return ApplyOutcome::Stale(format!("Rows can no longer be deleted from {label}: {} Nothing was written.", catalog::DELETES), None),
        Action::Update => {
            for row in &change.rows {
                for column in row.asked.keys() {
                    if reviewed.table.indexed(column) {
                        return ApplyOutcome::Stale(format!("Column \"{column}\" cannot be changed: it is {}. Nothing was written.", catalog::INDEXED), None);
                    }
                }
            }
        }
        Action::Insert => {}
    }
    let started_at = now_iso();
    let limits = &engine.limits;
    // Rulings H3, H4: one time limit for the whole apply, from before it connects.
    let time_limit = TimeLimit::after(std::time::Instant::now(), limits.write_timeout_ms);
    let mut conn = match conn::open_before_lock(&engine.writer, limits.lock_timeout_ms, reply_deadline(limits.statement_timeout_ms.max(limits.lock_timeout_ms))).await {
        Ok(c) => c,
        Err(e) => return ApplyOutcome::NotApplied(format!("Chopmark could not connect to MySQL: {e}. Nothing was written.")),
    };
    conn.set_time_limit(time_limit);
    // 0. The change's named lock, before any other statement (ruling R3-2). Not getting it is
    // never a verdict: the change stays pending (ruling R4-3, audit M6-18).
    conn.set_budgets(conn::catalog_budgets(limits.catalog_max_bytes));
    if let Err(no) = take_lock(&mut conn, engine, &change_lock_name(change)).await {
        let said = busy_in_apply(&no, &engine.roles.writer);
        drop_unlocked(conn, &no).await;
        return ApplyOutcome::Busy(said);
    }
    // Which run of the server this session is on (ruling R4-5), read now that the lock is held:
    // without it Chopmark could not show later that the session's thread is its own, and would
    // not end it. Nothing of the change has been sent yet, so the change stays pending.
    if let Err(e) = conn.read_server_run().await {
        let said = format!(
            "Chopmark took the lock it holds while it applies this change, but could not read since when the MySQL server runs ({e}), which it needs to tell its own session from another one later. It sent no statement of the change."
        );
        if conn.is_open() {
            conn.close().await;
        } else {
            conn.destroy();
        }
        return ApplyOutcome::Busy(said);
    }
    let key = conn.cancel_key();
    // Rulings H4 and K1: on a table with expressions of its owner, one preview or apply at a time
    // in the installation, and an approval before any preview. Not getting the turn within the
    // time limit leaves the change pending, with nothing of it sent; a GET_LOCK whose reply was
    // lost, or cut by the limit, has its session ended at once (audit M8-7), so neither lock stays
    // held behind it. Once the turn is held, the apply's own work gets the whole time limit.
    if reviewed.table.has_owner_expressions() {
        let reply = reply_deadline(limits.statement_timeout_ms.max(limits.lock_timeout_ms));
        if let Err(no) = take_turn_for_apply(&mut conn, engine, reply).await {
            let said = format!("{}. {SENT}", no_turn(&no, true));
            if conn.is_open() {
                conn.close().await;
            } else {
                conn.destroy();
                let _ = engine.writer_control.end_and_wait(&key, SETTLE_WAIT).await;
            }
            return ApplyOutcome::Busy(said);
        }
        conn.set_time_limit(TimeLimit::after(std::time::Instant::now(), limits.write_timeout_ms));
    }
    // Whether this is the first apply of a change this process proposed (ruling E7): known only
    // here, once the lock is held, and never again for this change.
    let first = engine.first_apply(&change.id);
    let mut started = false;
    let mut marked = false;
    let prepared = match prepare(&mut conn, engine, change, &reviewed, approver, first, &mut started, &mut marked).await {
        Ok(Before::Prepared(p)) => p,
        Ok(Before::Decided(outcome)) => {
            // Ruling H4: past the time limit no ROLLBACK either; the session is ended with KILL.
            if conn.time_limit_passed() {
                conn.destroy();
                let (_, gone) = engine.writer_control.end_and_wait(&key, SETTLE_WAIT).await;
                if !gone {
                    engine.remember_left_session(&change.id, key);
                }
                return outcome;
            }
            if matches!(conn.rollback().await, TxOutcome::NotCommitted(_)) && conn.is_open() {
                // The marker row was read under the change's lock: the lock is kept until the
                // outcome is saved, as recovery keeps it (ruling R4-3).
                engine.hold_until_saved(&change.id, conn);
            } else {
                // Its end not certain: the session is ended (ruling R4-4), and, for a change left
                // unknown, again in each recovery round while it is listed.
                conn.destroy();
                let (_, gone) = engine.writer_control.end_and_wait(&key, std::time::Duration::ZERO).await;
                if !gone && matches!(outcome, ApplyOutcome::Unknown(_)) {
                    engine.remember_left_session(&change.id, key);
                }
            }
            return outcome;
        }
        Err(stop) => return end_before_commit(engine, change, conn, key, stop, started, marked).await,
    };
    // Rulings H3, H4: past the time limit, no attempt and no COMMIT.
    if conn.past_time_limit() {
        return end_before_commit(engine, change, conn, key, Stop::NotApplied(String::new()), true, true).await;
    }
    // 9. The attempt, then COMMIT. Its future is never dropped: the client's own reply
    // deadline bounds it and gives Unknown. COMMIT is not sent once the time limit has passed
    // (`Conn::commit`); its reply is waited for by the reply deadline alone.
    let attempt = Attempt { marker_sealed: false, started_at, transaction_id: Some(String::new()), transaction_time: Some(prepared.transaction_time.clone()), read_back: Some(prepared.read_back.clone()) };
    if let Err(e) = save_attempt(attempt) {
        let stop = Stop::NotApplied(format!("Chopmark could not save its record before committing ({e})"));
        return end_before_commit(engine, change, conn, key, stop, true, true).await;
    }
    // COMMIT ends the connection too, and with it the change's named lock.
    match conn.commit().await {
        TxOutcome::Committed(_) => {
            let rows = Some(prepared.read_back);
            ApplyOutcome::Applied {
                execution: Execution {
                    outcome: "applied".into(),
                    transaction_id: String::new(),
                    transaction_time: prepared.transaction_time,
                    row_digests: row_digests_of(change, rows.as_ref()),
                    learned_from: "commit reply".into(),
                },
                applied_rows: rows,
            }
        }
        // Ruling H4: COMMIT held back because the time limit passed; settled as above.
        TxOutcome::NotCommitted(why) if why.starts_with(super::wire::COMMIT_PAST_LIMIT) => past_time_limit(engine, change, &key, false, true).await,
        TxOutcome::NotCommitted(why) => {
            // COMMIT was not written: the session cannot commit; it is ended all the same, so
            // that its row locks go at once (ruling R4-4).
            let _ = engine.writer_control.end_and_wait(&key, std::time::Duration::ZERO).await;
            ApplyOutcome::NotApplied(format!("{} Nothing was written.", why.trim_end_matches('.').to_string() + "."))
        }
        unknown @ TxOutcome::Unknown { .. } => {
            // Ruling R4-4 (audit M6-11): the session may still be open on the server, holding the
            // change's rows and its lock (a COMMIT that never reached MySQL, behind a fault MySQL
            // does not see). Chopmark ends it now, and in each recovery round until MySQL no
            // longer lists it; only this thread, identified with the run of the server it was
            // opened on (ruling R4-5). KILL cannot undo a COMMIT that took effect.
            engine.remember_left_session(&change.id, key.clone());
            let (killed, gone) = engine.writer_control.end_and_wait(&key, LEFT_SESSION_WAIT).await;
            if gone {
                engine.forget_left_session(&change.id);
            }
            ApplyOutcome::Unknown(commit_unknown(&unknown, &left_session(&killed, gone)))
        }
    }
}

/// The sentence of an apply whose COMMIT outcome the client cannot know (ruling E8): what
/// became of COMMIT, as the client saw it, then what became of the session. Each begins with
/// the words `crate::engine::words::mysql_commit_said` keys recovery's verdict on.
fn commit_unknown(outcome: &TxOutcome, left: &str) -> String {
    use super::wire::CommitReply;
    use crate::engine::words::{COMMIT_LOST, COMMIT_NOT_SENT, COMMIT_UNTRUSTED};
    let TxOutcome::Unknown { why, .. } = outcome else { return String::new() };
    let what = match super::wire::commit_reply(outcome) {
        Some(CommitReply::Lost) => format!("{COMMIT_LOST} ({why})"),
        Some(CommitReply::Untrusted) => format!("{COMMIT_UNTRUSTED} ({why})"),
        _ => format!("{COMMIT_NOT_SENT} ({why})"),
    };
    // Ruling R34 of the owner's decisions: what can happen on MySQL, never that Chopmark will find
    // out from the marker row whether it committed.
    format!("{what}. {left}. {} {}", crate::engine::words::MYSQL_IF_NO_MARKER, crate::engine::words::MYSQL_IF_MARKER)
}

/// How an apply that stopped before COMMIT saw its transaction end, for its sentences (review
/// R6b-12: the rollback is named only when MySQL answered it).
enum Ended {
    /// MySQL answered the client's ROLLBACK.
    RolledBack,
    /// The ROLLBACK got no certain answer: the connection was closed and its session ended
    /// through the control connection, with this answer; then recovery's reading got the
    /// change's lock, which that session held, so the session had ended.
    Killed(Killed),
}

/// What recovery's reading said when it found a row for this change in chopmark.applied (ruling
/// K4, audit M8-4): its own sentence, which says what the row is and what this attempt knows, in
/// place of "no marker row"; None when it found none.
fn found_row(read: &str) -> Option<String> {
    if read.contains("holds no marker row") {
        return None;
    }
    let read = read.trim_end();
    Some(if read.ends_with('.') { read.to_string() } else { format!("{read}.") })
}

/// The sentence for a conversation lost before COMMIT that recovery's reading settled as not
/// committed; it names the KILL only when it went through (audit M2-15).
fn lost_before_commit(e: &WireError, ended: &Ended, found: Option<&str>) -> String {
    let how = match ended {
        Ended::Killed(Killed::Done) => "Chopmark ended the connection's session (KILL).".to_string(),
        Ended::Killed(Killed::Gone | Killed::Restarted) => "MySQL no longer listed the connection's session when Chopmark looked.".to_string(),
        Ended::Killed(Killed::NotSent(k) | Killed::NotConfirmed(k)) => format!("Chopmark could not end the connection's session itself ({k})."),
        Ended::RolledBack => "MySQL answered Chopmark's ROLLBACK.".to_string(),
    };
    match found {
        None => format!(
            "The connection was lost before COMMIT was sent ({e}). {how} Chopmark then took the change's lock in MySQL, which that session held until it ended, and found no marker row for this change in chopmark.applied: this attempt sent no COMMIT, so it committed nothing. Nothing was written."
        ),
        Some(read) => format!("The connection was lost before COMMIT was sent ({e}). {how} Chopmark then took the change's lock in MySQL, which that session held until it ended, and read chopmark.applied: {read}"),
    }
}

/// The sentence for a deadlock that recovery's reading settled as not committed.
fn deadlock_before_commit(e: &impl std::fmt::Display, found: Option<&str>) -> String {
    match found {
        None => format!(
            "MySQL chose this apply's transaction to end a deadlock with another session and rolled it back ({e}); Chopmark then read chopmark.applied under the change's lock and found no marker row for this change, so nothing of it committed. Nothing was written."
        ),
        Some(read) => format!(
            "MySQL chose this apply's transaction to end a deadlock with another session and rolled it back ({e}); Chopmark then read chopmark.applied under the change's lock: {read}"
        ),
    }
}

/// The sentence for a lock wait before the marker row that recovery's reading settled as not
/// committed (ruling R3-2; audit M6-13, review R6b-12): what was seen, never more. "Not applied"
/// is final, so the person is told the agent may propose the change again, not to approve it
/// again; the rollback is named only when MySQL answered it.
fn waited_before_commit(e: &str, ended: &Ended, found: Option<&str>) -> String {
    let how = match ended {
        Ended::RolledBack => "Chopmark rolled the transaction back (MySQL answered its ROLLBACK).".to_string(),
        Ended::Killed(Killed::Done) => "Its ROLLBACK got no certain answer, so Chopmark closed the connection and ended its session (KILL).".to_string(),
        Ended::Killed(Killed::Gone | Killed::Restarted) => "Its ROLLBACK got no certain answer, so Chopmark closed the connection; MySQL then no longer listed its session.".to_string(),
        Ended::Killed(Killed::NotSent(k) | Killed::NotConfirmed(k)) => {
            format!("Its ROLLBACK got no certain answer, so Chopmark closed the connection; its KILL of the session got no OK ({k}).")
        }
    };
    let read = match found {
        None => "it holds no marker row for this change, so this attempt committed nothing, and the change was most likely not written.".to_string(),
        Some(read) => read.to_string(),
    };
    format!(
        "MySQL ended a statement of this apply after a lock wait ({e}), before its marker row was in chopmark.applied. {how} Chopmark then read chopmark.applied under the change's lock, which every apply of this change holds until its session ends: {read} Find out what held the lock (another session's open transaction, LOCK TABLES, or a change to the table itself), then ask the agent to propose the change again if it is still wanted."
    )
}

/// Why an apply that reached its time limit stopped (rulings H3, H4), for the sentences below.
fn time_limit_why(said: &str, cut: bool) -> String {
    if cut {
        format!(
            "This apply reached its time limit of {said} (writeTimeoutMs) while MySQL was still working on one of its statements, before COMMIT; Chopmark sent no further statement of the change and closed the connection"
        )
    } else {
        format!("This apply reached its time limit of {said} (writeTimeoutMs) before COMMIT; Chopmark sent no further statement of the change and closed the connection")
    }
}

/// What became of the session of an apply that reached its time limit (ruling H4).
fn time_limit_kill(killed: &Killed, gone: bool) -> String {
    match (killed, gone) {
        // Audit M8-6: "ended" only once MySQL no longer lists the session.
        (Killed::Done, true) => "Chopmark ended its session (KILL CONNECTION).".into(),
        (Killed::Done, false) => "Chopmark sent KILL CONNECTION for its session, which MySQL accepted; Chopmark looks again in each recovery round while MySQL lists the session.".into(),
        (Killed::Gone | Killed::Restarted, _) | (_, true) => "MySQL no longer listed its session when Chopmark looked.".into(),
        (Killed::NotSent(k) | Killed::NotConfirmed(k), false) => {
            format!("Chopmark's KILL CONNECTION of its session got no OK yet ({k}); Chopmark sends it again in each recovery round while MySQL lists the session.")
        }
    }
}

/// Ends an apply that reached its time limit before COMMIT (ruling H4): it has sent nothing since,
/// not even ROLLBACK; its session is ended with KILL CONNECTION, sent again in each recovery round
/// while MySQL lists it (ruling R-10); and the change is settled by recovery's reading, which takes
/// the change's lock on a new connection and so reads only once that session, and its transaction
/// with it, is gone. "Not applied" needs that reading.
async fn past_time_limit(engine: &MySqlEngine, change: &Change, key: &CancelKey, cut: bool, started: bool) -> ApplyOutcome {
    let said = time_limit_said(engine.limits.write_timeout_ms);
    let (killed, gone) = engine.writer_control.end_and_wait(key, SETTLE_WAIT).await;
    if !gone {
        engine.remember_left_session(&change.id, key.clone());
    }
    let ended = time_limit_kill(&killed, gone);
    if !started {
        // No transaction was begun: nothing of the change was sent.
        if gone {
            engine.forget_left_session(&change.id);
        }
        return ApplyOutcome::NotApplied(format!(
            "This apply reached its time limit of {said} (writeTimeoutMs) before Chopmark began the change's transaction, so it sent no statement of the change and closed the connection. {ended} Nothing was written."
        ));
    }
    let why = time_limit_why(&said, cut);
    let (read, _) = recover_now(engine, change, true).await;
    if !matches!(read, RecoveryOutcome::Unknown(_) | RecoveryOutcome::Later | RecoveryOutcome::NoVerdict(_)) {
        // A verdict needs the change's lock, which that session held until it ended.
        engine.forget_left_session(&change.id);
    }
    match read {
        RecoveryOutcome::NotApplied(read) => ApplyOutcome::NotApplied(match found_row(&read) {
            None => format!(
                "{why}. {ended} Chopmark then took the change's lock in MySQL, which that session held until it ended, and read chopmark.applied: it holds no marker row for this change, so this attempt committed nothing. Nothing was written."
            ),
            // Ruling K4: a row was there; recovery's own sentence says what it is.
            Some(read) => format!("{why}. {ended} Chopmark then took the change's lock in MySQL, which that session held until it ended, and read chopmark.applied: {read}"),
        }),
        // Ruling R12: MySQL's recovery never gives "applied" (`recovered`); a backstop all the same.
        RecoveryOutcome::Applied { .. } => ApplyOutcome::Unknown(format!("Unknown. {} {why}. {ended}", crate::engine::words::MYSQL_NO_OUTCOME_FROM_MARKER)),
        RecoveryOutcome::Unknown(r) | RecoveryOutcome::NoVerdict(r) => unknown_after_reading(&format!("{why}. {}", ended.trim_end_matches('.')), &r),
        RecoveryOutcome::Later => ApplyOutcome::Unknown(format!("{why}. {ended} Whether the change was written is not known yet; recovery will read it.")),
    }
}

/// Ends an apply that stopped before COMMIT: the transaction ended by the client (ROLLBACK,
/// or closing), and the outcome said only as far as it is certain.
async fn end_before_commit(engine: &MySqlEngine, change: &Change, mut conn: Conn, key: CancelKey, stop: Stop, started: bool, marked: bool) -> ApplyOutcome {
    let limits = &engine.limits;
    // Ruling H4: an apply that reached its time limit stopped there, whatever its statement's
    // error was turned into, and sends nothing more: no ROLLBACK either.
    if conn.time_limit_passed() {
        let cut = !conn.is_open();
        conn.destroy();
        return past_time_limit(engine, change, &key, cut, started).await;
    }
    // What the outcome is, when nothing committed; `lost`: why the client cannot know, when
    // recovery's reading must settle it.
    enum Settled {
        Said(ApplyOutcome),
        Lost(WireError),
        Deadlock(String),
        /// A lock wait before this transaction's marker row was in: the truth rules settle it
        /// (ruling R3-2).
        Waited(String),
    }
    let (settled, lost) = match stop {
        Stop::Stale(reason) => (Settled::Said(ApplyOutcome::Stale(format!("{}. Nothing was written.", capitalise(&reason)), None)), None),
        Stop::StaleRows(reason, rows) => (Settled::Said(ApplyOutcome::Stale(format!("{}. Nothing was written.", capitalise(&reason)), rows)), None),
        Stop::NotApplied(reason) => (Settled::Said(ApplyOutcome::NotApplied(format!("{}. Nothing was written.", capitalise(reason.trim_end_matches('.'))))), None),
        Stop::Unknown(reason) => {
            let ended = if conn.is_open() { conn.rollback().await } else { TxOutcome::Unknown { why: "the connection was closed".into(), server_error: None } };
            if !matches!(ended, TxOutcome::NotCommitted(_)) {
                // Its end not certain: recovery rounds end the session if it is still listed (ruling R4-4).
                engine.remember_left_session(&change.id, key);
            }
            conn.destroy();
            return ApplyOutcome::Unknown(format!("{}.", capitalise(reason.trim_end_matches('.'))));
        }
        // After this transaction inserted the marker row, a lock wait is on the application's
        // rows: no other apply of this change can have committed, and the rollback below makes
        // "not applied" certain.
        Stop::Db(e) if locked(&e) && marked => (Settled::Said(ApplyOutcome::NotApplied(format!("{}{e}). Nothing was written.", crate::store::LOCKED_REASON))), None),
        // Before it (audit M6-14): this apply holds the change's named lock, so no other apply of
        // the change holds the marker row; what held this statement is another session's.
        Stop::Db(e) if locked(&e) => {
            let why = format!("MySQL ended a statement of this apply after a lock wait ({e}), before its marker row was in chopmark.applied");
            (Settled::Waited(e.to_string()), Some(why))
        }
        Stop::Db(WireError::Server(e)) if e.code == 1213 => {
            let why = format!("MySQL ended a deadlock by rolling this apply's transaction back ({e})");
            (Settled::Deadlock(e.to_string()), Some(why))
        }
        Stop::Db(e) if e.conversation_lost() => {
            let why = format!("the connection was lost before COMMIT was sent ({e})");
            (Settled::Lost(e), Some(why))
        }
        Stop::Db(WireError::TooLarge(_)) => (Settled::Said(ApplyOutcome::Stale(format!("The target rows are now larger than the limit of {} bytes. Nothing was written.", limits.max_image_bytes), None)), None),
        Stop::Db(WireError::Server(e)) => (Settled::Said(ApplyOutcome::NotApplied(format!("The database refused the change: {}. Nothing was written.", e.message.trim_end_matches('.')))), None),
        Stop::Db(e) => (Settled::Said(ApplyOutcome::NotApplied(format!("Chopmark stopped: {e}. Nothing was written."))), None),
    };
    // Stopped before the transaction began: nothing of it can have been written.
    if !started {
        let outcome = match settled {
            Settled::Said(outcome) => outcome,
            Settled::Lost(e) => ApplyOutcome::NotApplied(format!("The connection was lost before Chopmark began the change's transaction ({e}). Nothing was written.")),
            Settled::Deadlock(e) | Settled::Waited(e) => ApplyOutcome::NotApplied(format!("The database refused the change: {e}. Nothing was written.")),
        };
        if conn.is_open() {
            conn.close().await;
        } else {
            conn.destroy();
        }
        return outcome;
    }
    // End the transaction: only a ROLLBACK the client calls certain makes the outcome above
    // certain at once.
    let ended = if conn.is_open() { conn.rollback().await } else { TxOutcome::Unknown { why: "the connection was closed".into(), server_error: None } };
    let (read, ended, why) = match (ended, settled) {
        (TxOutcome::NotCommitted(_), Settled::Said(outcome)) if lost.is_none() => {
            conn.close().await;
            return outcome;
        }
        // The transaction ended where the client saw it, and this connection still holds the
        // change's named lock: recovery's reading on it, under that lock (ruling R4-3), kept until
        // the outcome is saved.
        (TxOutcome::NotCommitted(why), settled) if conn.is_open() => {
            let read = recover_in(&mut conn, engine, change, true).await;
            if conn.is_open() && conn.in_transaction() == Some(true) {
                let _ = conn.rollback().await;
            }
            if conn.is_open() {
                engine.hold_until_saved(&change.id, conn);
            } else {
                conn.destroy();
            }
            let read = match read {
                Ok((outcome, _)) => outcome,
                Err(e) => RecoveryOutcome::Unknown(format!("Recovery failed: {e}. Chopmark will try again.")),
            };
            (read, (settled, Ended::RolledBack), lost.unwrap_or(why))
        }
        (other, settled) => {
            conn.destroy();
            // Not certain from the client: the session is ended in the server through the
            // writer's control connection, only for a thread Chopmark can show to be this
            // apply's own session (ruling R4-5), and recovery's reading takes the change's lock
            // on a new connection once MySQL no longer lists that session.
            let (killed, gone) = engine.writer_control.end_and_wait(&key, SETTLE_WAIT).await;
            if !gone {
                engine.remember_left_session(&change.id, key);
            }
            let why = lost.unwrap_or_else(|| match &other {
                TxOutcome::Unknown { why, .. } => why.clone(),
                TxOutcome::NotCommitted(why) => why.clone(),
                TxOutcome::Committed(_) => "a ROLLBACK that answered as a COMMIT".into(),
            });
            let (read, _) = recover_now(engine, change, true).await;
            if !matches!(read, RecoveryOutcome::Unknown(_) | RecoveryOutcome::Later | RecoveryOutcome::NoVerdict(_)) {
                // A verdict needs the change's lock, which that session held until it ended.
                engine.forget_left_session(&change.id);
            }
            (read, (settled, Ended::Killed(killed)), why)
        }
    };
    let (settled, ended) = ended;
    match read {
        RecoveryOutcome::NotApplied(read) => {
            let found = found_row(&read);
            match settled {
                Settled::Said(outcome) => outcome,
                Settled::Lost(e) => ApplyOutcome::NotApplied(lost_before_commit(&e, &ended, found.as_deref())),
                Settled::Deadlock(e) => ApplyOutcome::NotApplied(deadlock_before_commit(&e, found.as_deref())),
                Settled::Waited(e) => ApplyOutcome::NotApplied(waited_before_commit(&e, &ended, found.as_deref())),
            }
        }
        // Ruling R12: MySQL's recovery never gives "applied" (`recovered`); a backstop all the same.
        RecoveryOutcome::Applied { .. } => ApplyOutcome::Unknown(format!("Unknown. {} {}.", crate::engine::words::MYSQL_NO_OUTCOME_FROM_MARKER, capitalise(why.trim_end_matches('.')))),
        // NoVerdict: MySQL's recovery gives it only from `recover` (ruling R27), never here.
        RecoveryOutcome::Unknown(r) | RecoveryOutcome::NoVerdict(r) => unknown_after_reading(&capitalise(why.trim_end_matches('.')), &r),
        RecoveryOutcome::Later => ApplyOutcome::Unknown(format!("{}. Whether the change was written is not known yet; recovery will read it.", capitalise(why.trim_end_matches('.')))),
    }
}

/// The name of the lock an apply of this change takes (ruling R3-2): fixed text and a hash of
/// the mark and the change id, 55 characters, so every process of one installation names the
/// same lock for one change, and another change's apply another lock.
pub fn lock_name(mark: &str, change_id: &str) -> String {
    let digest = crate::util::sha256_hex(&format!("{mark}\n{change_id}"));
    format!("chopmark_apply_{}", &digest[..40])
}

/// Decides an unknown change from its marker row (see the top of this file), for the
/// service's recovery rounds, at a growing interval once rounds of one kind come three times in
/// a row (engine.rs, `Pace`). Writes nothing. First, in every round, the session an apply of this
/// change left on the server is ended, until MySQL no longer lists it (ruling R4-4).
pub async fn recover(engine: &MySqlEngine, change: &Change) -> RecoveryOutcome {
    // A connection kept for this change by an earlier round whose outcome never reported saved.
    let kept = engine.held.lock().expect("held").remove(&change.id);
    if let Some(conn) = kept {
        conn.close().await;
    }
    if let Some(key) = engine.left_session(&change.id) {
        let (_, gone) = engine.writer_control.end_and_wait(&key, std::time::Duration::ZERO).await;
        if gone {
            engine.forget_left_session(&change.id);
        }
    }
    if !engine.pace.due(&change.id) {
        return RecoveryOutcome::Later;
    }
    let (outcome, round) = recover_now(engine, change, false).await;
    match outcome {
        RecoveryOutcome::Unknown(reason) => {
            let said = super::engine::undecided_before(change.engine.as_deref(), change.status_reason.as_deref());
            let reason = engine.pace.judged(&change.id, round, reason, said);
            // Ruling R27 of the owner's decisions (audit A16-1): a round that could not reach MySQL
            // gives no verdict and saves no reason, so a change Chopmark could not decide stays so,
            // and can be closed, while the database is away. The service shows the sentence while
            // it lasts. Ruling R33 (audit A17-2): for a change whose record already says Chopmark
            // cannot decide it, any round that could not read it (another session holds the
            // change's lock, or the marker row) gives no verdict either, so holding a lock that any
            // account can take does not take "cannot decide", and the close, away.
            let cannot = crate::engine::words::cannot_decide(change.engine.as_deref(), change.status_reason.as_deref());
            if round == Round::Unreachable || (cannot && round != Round::Read) { RecoveryOutcome::NoVerdict(reason) } else { RecoveryOutcome::Unknown(reason) }
        }
        other => {
            engine.pace.forget(&change.id);
            // A verdict needs the change's lock, which a session an apply left held until it ended.
            engine.forget_left_session(&change.id);
            other
        }
    }
}

/// Decides an unknown change from its marker row now, on a connection of its own that takes
/// the change's named lock first (ruling R4-3): another session holding it means no verdict this
/// round, and nothing of the change is read. The connection, with the lock, is kept until the
/// change's outcome is saved (`MySqlEngine::hold_until_saved`). `unsent`: the caller is the apply
/// itself, which knows it never sent COMMIT (ruling R3-3: only there may rows that are not seen
/// to hold the after values count towards "not applied" with no attempt on record).
pub async fn recover_now(engine: &MySqlEngine, change: &Change, unsent: bool) -> (RecoveryOutcome, Round) {
    let limits = &engine.limits;
    let mut conn = match conn::open(&engine.writer, limits.recovery_lock_timeout_ms, reply_deadline(limits.statement_timeout_ms.max(limits.recovery_lock_timeout_ms))).await {
        Ok(c) => c,
        Err(e) => return (RecoveryOutcome::Unknown(format!("Recovery could not connect to MySQL ({e}). Chopmark keeps trying.")), Round::Unreachable),
    };
    engine.pace.reached();
    conn.set_budgets(conn::catalog_budgets(limits.catalog_max_bytes));
    if let Err(no) = take_lock(&mut conn, engine, &change_lock_name(change)).await {
        let said = busy_in_recovery(&no, &engine.roles.writer, engine.left_session(&change.id).map(|k| k.connection_id()));
        drop_unlocked(conn, &no).await;
        return (RecoveryOutcome::Unknown(said), Round::Waiting);
    }
    let outcome = recover_in(&mut conn, engine, change, unsent).await;
    if conn.is_open() && conn.in_transaction() == Some(true) {
        let _ = conn.rollback().await;
    }
    if conn.is_open() {
        engine.hold_until_saved(&change.id, conn);
    } else {
        conn.destroy();
    }
    match outcome {
        Ok(o) => o,
        Err(e) => {
            let round = if e.conversation_lost() { Round::Unreachable } else { Round::Waiting };
            (RecoveryOutcome::Unknown(format!("Recovery failed: {e}. Chopmark will try again.")), round)
        }
    }
}

/// The statement that sets recovery's isolation level, in its own session, before its
/// transaction (ruling C6): READ COMMITTED, never the server's default. Under REPEATABLE READ a
/// plain read earlier in the transaction would fix the snapshot the rows are read from before
/// the marker row's FOR SHARE read returned (measured: MY-R4-RACE-01).
fn recovery_isolation() -> sql::Sql {
    sql::read_committed()
}

/// Recovery's reading, on a connection that holds the change's named lock. Its answer, and the
/// kind of round it was (engine.rs, `Round`).
async fn recover_in(conn: &mut Conn, engine: &MySqlEngine, change: &Change, unsent: bool) -> Result<(RecoveryOutcome, Round), WireError> {
    let waiting = |said: String| Ok((RecoveryOutcome::Unknown(said), Round::Waiting));
    conn.set_budgets(conn::catalog_budgets(engine.limits.catalog_max_bytes));
    send::execute(conn, &recovery_isolation()).await?;
    conn.start_transaction(Access::ReadOnly).await?;
    // The marker tables are locked for the transaction before anything of them is read, so
    // none can be dropped, renamed or altered until the marker is read.
    match touch_markers(conn).await {
        Ok(()) => {}
        Err(e) if locked(&e) => {
            // Audit M6-14: LOCK TABLES and FLUSH TABLES WITH READ LOCK hold it as well as DDL.
            return waiting(
                "Recovery cannot read chopmark.applied yet: another session holds a lock on the table itself (LOCK TABLES, FLUSH TABLES WITH READ LOCK, or a change to the table such as ALTER TABLE, waiting or running). Chopmark will try again."
                    .into(),
            );
        }
        Err(e) => return Err(e),
    }
    let differences = marker::check(conn).await?;
    if !differences.is_empty() {
        return waiting(format!("Recovery cannot decide: {}. Chopmark will try again.", marker::sentence(&differences)));
    }
    let identity = catalog::read_identity(conn).await?;
    if identity.read_only != "0" || identity.super_read_only != "0" {
        return waiting(format!(
            "Recovery cannot decide: the MySQL server is read only (read_only = {}, super_read_only = {}): it is a replica, or an administrator made it read only, and Chopmark decides outcomes only on a server that takes writes. Chopmark will try again.",
            identity.read_only, identity.super_read_only
        ));
    }
    let mut now = engine.identity_now(&identity);
    now.installation_id = catalog::read_installation_id(conn).await?;
    if let Some(difference) = catalog::identity_difference(&change.database, &now) {
        return waiting(format!(
            "Recovery cannot decide: this change was reviewed on another database than the one Chopmark is connected to now ({}): {difference}. Chopmark will try again.",
            now.label
        ));
    }
    // The mark, then the marker row, each with FOR SHARE, in this transaction.
    let installation = change.database.installation_id.clone().unwrap_or_default();
    let mark = match marker::read_mark(conn, &engine.lock_secret, &installation, true).await {
        Ok(mark) => mark,
        Err(e) if locked(&e) => {
            return waiting("Recovery cannot decide yet: the row init put in chopmark.applied to mark it is locked by another session. Chopmark will try again.".into());
        }
        Err(e) => return Err(e),
    };
    let row = match marker::read_row(conn, &change.id, true).await {
        Ok(row) => row,
        Err(e) if locked(&e) => {
            // Every apply of this change holds the change's lock until its session ends, and this
            // connection holds it now: the session that holds the marker row is not an apply of
            // Chopmark's.
            return waiting(
                "Recovery cannot read this change's marker row in chopmark.applied yet: another session holds a lock on it (an open transaction that inserted or locked that row). It is not an apply of Chopmark's: every apply of this change holds the change's lock until its session ends, and Chopmark holds that lock now. Chopmark will try again."
                    .into(),
            );
        }
        Err(e) => return Err(e),
    };
    let attempted = change.attempt.is_some();
    let reviewed = RecordShape::from_record(&change.shape).ok();
    let verdict = match &row {
        Some(row) => marker::judge(row, &change.id, &change.digest, attempted, unsent, &engine.lock_secret),
        None => match marker::untrusted_for(&mark, reviewed.as_ref().and_then(|s| s.marker_token.as_deref())) {
            Some(why) => {
                let _ = conn.rollback().await;
                return Ok((RecoveryOutcome::Unknown(marker::recovery_cannot(&why)), Round::Read));
            }
            None => Verdict::NotApplied(String::new()),
        },
    };
    if let Verdict::Unknown(why) = verdict {
        let _ = conn.rollback().await;
        return Ok((RecoveryOutcome::Unknown(why), Round::Read));
    }
    // The rows, the second witness, in this transaction: the table touched, its shape read, and
    // its rows read with no row lock, in one statement (audit M4-1, M4-4; ruling R3-4).
    let unreadable = |why: String| marker::Read { rows: marker::Rows::Unreadable(why), before: String::new(), others_differ: false };
    let read = match &reviewed {
        None => unreadable("the change's record holds a table shape Chopmark cannot read".into()),
        Some(reviewed) => match rows_now(conn, engine, change, reviewed, true, false).await {
            Ok(read) => read,
            // Inside the apply that never sent COMMIT, rows that cannot be read now say nothing.
            Err(e) if unsent && !attempted => unreadable(e.to_string()),
            Err(e) if locked(&e) => {
                return waiting(
                    "Recovery cannot decide yet: the change's table is locked by another session (LOCK TABLES, FLUSH TABLES WITH READ LOCK, or a change to the table itself such as ALTER TABLE, waiting or running). Chopmark will try again."
                        .into(),
                );
            }
            Err(e) => return Err(e),
        },
    };
    let _ = conn.rollback().await;
    let outcome = match row {
        // Ruling R12: what a committed write leaves is "cannot decide" on MySQL, never "applied";
        // the rows are still read, and what they hold is still said.
        Some(_) => recovered(marker::no_witness(marker::confirm_read(verdict, attempted, unsent, &read).0, change, &read, unsent)),
        None => match marker::missing(attempted, unsent, &read.rows) {
            Verdict::Unknown(why) => RecoveryOutcome::Unknown(format!("Recovery cannot decide: {why} Chopmark will try again.")),
            other => recovered(other),
        },
    };
    Ok((outcome, Round::Read))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn k4_not_applied_says_no_marker_row_only_when_there_is_none() {
        let none = marker::missing(false, true, &marker::Rows::Before);
        let marker::Verdict::NotApplied(none) = none else { panic!() };
        assert_eq!(found_row(&none), None, "{none}");
        let unsealed = format!("chopmark.applied already holds a row for this change that does not carry Chopmark's seal, and this record shows no attempt to apply it. {}", crate::engine::words::THIS_ATTEMPT);
        let found = found_row(&unsealed).expect("a row");
        let lost = WireError::Lost("x".into());
        for said in [
            lost_before_commit(&lost, &Ended::Killed(Killed::Done), Some(&found)),
            deadlock_before_commit(&"Deadlock found", Some(&found)),
            waited_before_commit("Lock wait timeout exceeded", &Ended::RolledBack, Some(&found)),
        ] {
            assert!(said.contains("does not carry Chopmark's seal") && said.contains(crate::engine::words::THIS_ATTEMPT), "{said}");
            assert!(!said.contains("no marker row") && !said.contains("Nothing was written."), "{said}");
        }
        for said in [lost_before_commit(&lost, &Ended::Killed(Killed::Done), None), deadlock_before_commit(&"Deadlock found", None)] {
            assert!(said.contains("found no marker row"), "{said}");
        }
        // Audit M8-6: "ended" only once the session is seen gone.
        assert!(time_limit_kill(&Killed::Done, true).contains("ended its session"));
        let accepted = time_limit_kill(&Killed::Done, false);
        assert!(accepted.contains("which MySQL accepted") && !accepted.contains("ended its session"), "{accepted}");
    }

    #[test]
    fn h4_the_turn_is_one_lock_of_the_installation_and_its_refusal_says_why() {
        let name = turn_name("secret-1", "inst-1");
        assert!(name.starts_with("chopmark_turn_") && name.len() == 54 && name.len() <= 64, "{name}");
        assert!(name["chopmark_turn_".len()..].bytes().all(|b| b.is_ascii_hexdigit()), "{name}");
        // One installation, one name, in every process that holds its configuration.
        assert_eq!(name, turn_name("secret-1", "inst-1"));
        assert_ne!(name, turn_name("secret-1", "inst-2"));
        assert_ne!(name, lock_name("inst-1", "c1"));
        // Ruling J2: keyed. Another secret, another name; and the name is no plain hash of the
        // installation id, so knowing the id alone does not give it.
        assert_ne!(name, turn_name("secret-2", "inst-1"));
        for unkeyed in [
            crate::util::sha256_hex("inst-1"),
            crate::util::sha256_hex("inst-1\nthe turn on tables with expressions of their owner"),
            crate::util::sha256_hex("chopmark mysql turn\ninst-1"),
        ] {
            assert_ne!(&name["chopmark_turn_".len()..], &unkeyed[..40]);
        }
        assert_eq!(sql::get_lock_waiting(&name, 3).text(), format!("SELECT GET_LOCK('{name}', 3)"));
        let waiting = waiting_name("secret-1", "inst-1");
        assert!(waiting.starts_with("chopmark_wait_") && waiting.len() == 54, "{waiting}");
        assert_ne!(waiting, name);
        assert_ne!(waiting, waiting_name("secret-2", "inst-1"));
        assert_eq!(sql::is_free_lock(&waiting).text(), format!("SELECT IS_FREE_LOCK('{waiting}')"));
        // Ruling K5: the busy sentence says the lock was held and who may hold it, never who does.
        for apply in [false, true] {
            let said = no_turn(&NoTurn::Busy(3000), apply);
            assert!(said.contains("was held by another session for the 3 seconds this") && said.contains("one change at a time") && said.contains("Try again"), "{said}");
            assert!(said.contains("this Chopmark") && said.contains("another copy of this installation") && said.contains("another session of the database"), "{said}");
            assert!(!said.contains("is being previewed or applied now"), "{said}");
            assert!(said.to_lowercase().contains("another change") && !said.ends_with('.'), "{said}");
        }
        // Ruling K1: a preview refused for an approval says so, and what its rollback took back.
        let first = approval_first(true);
        assert!(first.contains("approvals come before previews") && first.contains("rolled back what it had written") && first.contains("Try again"), "{first}");
        assert!(!approval_first(false).contains("rolled back"));
    }

    #[test]
    fn r3_2_the_lock_is_named_for_the_mark_and_the_change() {
        let a = lock_name("mark-token", "00000000-0000-4000-8000-000000000001");
        assert_eq!(a, lock_name("mark-token", "00000000-0000-4000-8000-000000000001"), "every process names one lock for one change");
        assert_ne!(a, lock_name("mark-token", "00000000-0000-4000-8000-000000000002"), "another change, another lock");
        assert_ne!(a, lock_name("another-mark", "00000000-0000-4000-8000-000000000001"), "another installation, another lock");
        assert!(a.len() <= 64 && a.starts_with("chopmark_apply_"), "{a}");
        assert!(a.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_'), "{a}");
        assert_eq!(super::super::sql::get_lock(&a).text(), format!("SELECT GET_LOCK('{a}', 0)"));
        // Who holds it: one statement, read with the writer's own view of the process list, and
        // no GET_LOCK in it (so it is never taken for a second try).
        let holder = super::super::sql::lock_holder(&a).text().to_string();
        assert!(holder.contains(&format!("IS_USED_LOCK('{a}')")) && holder.contains("information_schema.PROCESSLIST") && !holder.contains("GET_LOCK"), "{holder}");
    }

    #[test]
    fn r4_3_who_holds_the_lock_is_read_never_guessed() {
        let w = "chopmark_writer";
        let row = |id: Option<&str>, user: Option<&str>| vec![id.map(str::to_string), user.map(str::to_string)];
        assert_eq!(holder_of(Some(&row(Some("57"), Some(w))), w), Holder::Writer(57));
        assert_eq!(holder_of(Some(&row(Some("1234"), None)), w), Holder::Other(1234), "not in the writer's own view: another account's");
        assert_eq!(holder_of(Some(&row(Some("1234"), Some("app_rw"))), w), Holder::Other(1234), "a writer with PROCESS sees others' threads too");
        assert_eq!(holder_of(Some(&row(Some("1234"), Some("chopmark_writer2"))), w), Holder::Other(1234));
        assert_eq!(holder_of(Some(&row(None, None)), w), Holder::Released);
        assert!(matches!(holder_of(None, w), Holder::Unread(_)));
    }

    #[test]
    fn r_lock_1_another_account_is_said_only_when_two_looks_agree() {
        let unread = || Holder::Unread("no answer".into());
        // The same id, with no user Chopmark can see, both times: another account's session.
        assert_eq!(settled(Holder::Other(41), Holder::Other(41)), Holder::Other(41));
        // Gone at the second look: held a moment ago, not held now.
        assert_eq!(settled(Holder::Other(41), Holder::Released), Holder::Released, "the holder had left: its id says nothing about its account");
        // A holder it can name at the second look is named.
        assert_eq!(settled(Holder::Other(41), Holder::Writer(52)), Holder::Writer(52));
        assert_eq!(settled(Holder::Other(41), Holder::Writer(41)), Holder::Writer(41));
        // Two ids, neither with a user it can see: the looks do not agree, so no account is named.
        let two = settled(Holder::Other(41), Holder::Other(52));
        assert!(!matches!(two, Holder::Other(_) | Holder::Writer(_)), "{two:?}");
        // A second look that could not be read does not make the first one true.
        assert!(!matches!(settled(Holder::Other(41), unread()), Holder::Other(_) | Holder::Writer(_)));
    }

    #[test]
    fn r_lock_1_a_first_look_that_names_or_finds_none_stands() {
        // Controls: no id without a user, so nothing to look at twice.
        assert_eq!(settled(Holder::Writer(57), Holder::Released), Holder::Writer(57));
        assert_eq!(settled(Holder::Released, Holder::Released), Holder::Released);
    }

    #[test]
    fn r_lock_1_a_lock_that_is_free_again_says_to_try_again() {
        let said = busy_in_apply(&NoLock::Held(Holder::Released), "chopmark_writer");
        assert!(said.contains("held") && !said.contains("another account"), "{said}");
        assert!(said.to_lowercase().contains("try again"), "the person is not told to try again: {said}");
        let recovery = busy_in_recovery(&NoLock::Held(Holder::Released), "chopmark_writer", None);
        assert!(recovery.contains("Chopmark will try again") && !recovery.contains("another account"), "{recovery}");
    }

    #[test]
    fn r4_3_the_busy_sentence_says_what_is_known_in_each_state() {
        // Ruling R4-3 (audit M6-12, M6-17, M6-18; review R6b-11; ASSUMPTIONS A-R7-W1).
        let w = "chopmark_writer";
        let states = [
            NoLock::Held(Holder::Writer(57)),
            NoLock::Held(Holder::Other(1234)),
            NoLock::Held(Holder::Released),
            NoLock::Held(Holder::Unread("no answer".into())),
            NoLock::Null("NULL".into()),
            NoLock::Failed(WireError::Refused("Query execution was interrupted".into())),
        ];
        for no in &states {
            let said = busy_in_apply(no, w);
            assert!(!said.contains("Nothing was written") && !said.contains("sent nothing") && said.contains("sent no statement of the change"), "{said}");
            assert!(!said.contains("pending"), "the service says what became of the change: {said}");
            assert!(!said.contains("Another Chopmark process is applying"), "never stated as a fact: {said}");
            let rec = busy_in_recovery(no, w, None);
            assert!(rec.contains("read nothing of this change") && !rec.contains(crate::engine::words::CANNOT_DECIDE), "{rec}");
            assert!(!rec.starts_with("Not applied") && !rec.starts_with("Applied"), "{rec}");
        }
        // A session of the writer's account: another Chopmark process, most likely, and the id.
        let copy = busy_in_apply(&states[0], w);
        assert!(copy.contains("another session holds the lock") && copy.contains("connection 57") && copy.contains("most likely another Chopmark process") && copy.contains("is applying this change now, or checking it"), "{copy}");
        // Another account's: its id and that it is another account's; never a Chopmark process.
        let other = busy_in_apply(&states[1], w);
        assert!(other.contains("connection 1234") && other.contains("another account") && !other.contains("Chopmark process"), "{other}");
        // NULL and an error: that the lock could not be taken; no session named.
        assert!(busy_in_apply(&states[4], w).contains("did not give Chopmark the lock"));
        assert!(busy_in_apply(&states[5], w).contains("could not take the lock"));
        // Recovery, its own apply's session left behind: named as that.
        let left = busy_in_recovery(&states[0], w, Some(57));
        assert!(left.contains("the session its apply left on the server (connection 57)") && left.contains("KILL"), "{left}");
        assert!(!busy_in_recovery(&states[0], w, Some(58)).contains("the session its apply left"), "another id is not its apply's");
    }

    #[test]
    fn r4_4_the_left_session_is_named_only_as_far_as_it_is_known() {
        assert!(left_session(&Killed::Done, true).contains("ended that connection's session in MySQL (KILL)"));
        let sent = left_session(&Killed::Done, false);
        assert!(sent.contains("which MySQL accepted") && sent.contains("each round") && !sent.contains("ended that"), "{sent}");
        assert!(left_session(&Killed::Gone, false).contains("no longer listed"));
        let failed = left_session(&Killed::NotSent("no route".into()), false);
        assert!(failed.contains("could not end that connection's session yet (no route)") && failed.contains("60 seconds"), "{failed}");
    }

    #[test]
    fn c6_recovery_sets_read_committed_itself() {
        // Ruling C6: the statement recovery sends before START TRANSACTION, whatever the
        // server's default. A change of level, or of the statement, turns this red.
        assert_eq!(recovery_isolation().text(), "SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
        assert!(!recovery_isolation().text().contains("GLOBAL"), "for this session, never the server's");
    }

    #[test]
    fn m2_15_the_lost_connection_sentence_names_the_kill_only_when_it_went_through() {
        let lost = WireError::Refused("the connection closed".into());
        let said = lost_before_commit(&lost, &Ended::Killed(Killed::Done), None);
        assert!(said.contains("Chopmark ended the connection's session (KILL). Chopmark then took the change's lock"), "{said}");
        let failed = lost_before_commit(&lost, &Ended::Killed(Killed::NotSent("no route".into())), None);
        assert!(!failed.contains("Chopmark ended the connection's session"), "{failed}");
        // Review R6b-12: what shows the session ended is the lock it held, not a guess.
        assert!(failed.contains("Chopmark could not end the connection's session itself (no route). Chopmark then took the change's lock in MySQL, which that session held until it ended"), "{failed}");
        assert!(failed.starts_with("The connection was lost before COMMIT was sent") && failed.ends_with("Nothing was written."));
        assert!(!failed.contains("transaction had ended") && failed.contains("this attempt sent no COMMIT, so it committed nothing"));
    }

    #[test]
    fn m6_13_a_lock_wait_before_the_marker_row_is_final_and_says_what_was_seen() {
        // Audit M6-13, review R6b-12, ASSUMPTIONS A-R7-W11.
        for ended in [Ended::RolledBack, Ended::Killed(Killed::Done), Ended::Killed(Killed::Gone), Ended::Killed(Killed::NotConfirmed("x".into()))] {
            let said = waited_before_commit("Lock wait timeout exceeded", &ended, None);
            assert!(said.contains("holds no marker row for this change") && said.contains("lock"), "{said}");
            assert!(!said.contains("Nothing was written") && !said.to_lowercase().contains("approve"), "{said}");
            assert!(said.contains("propose the change again") && said.contains(crate::engine::words::AS_SEEN), "{said}");
            assert!(!said.contains("another apply of this change may hold it"), "{said}");
            assert_eq!(said.contains("Chopmark rolled the transaction back"), matches!(ended, Ended::RolledBack), "{said}");
        }
    }

    // ---- ruling R12 of the owner's decisions (B19's own tests) --------------------------------

    #[test]
    fn r12_no_verdict_becomes_applied_on_mysql_and_a_cannot_decide_reason_begins_with_it() {
        use crate::engine::words::{CANNOT_DECIDE, MYSQL_NO_OUTCOME_FROM_MARKER};
        // The backstops: a verdict of what a committed write leaves, were it ever to reach the
        // outcome makers unconverted, is "cannot decide", never "applied".
        match outcome_of(Verdict::Applied("2026-12-21 16:31:05.523881".into())) {
            ApplyOutcome::Unknown(s) => assert_eq!(s, format!("Unknown. {MYSQL_NO_OUTCOME_FROM_MARKER}")),
            _ => panic!("another outcome"),
        }
        match recovered(Verdict::Applied("t".into())) {
            RecoveryOutcome::Unknown(s) => assert!(s.starts_with(CANNOT_DECIDE), "{s}"),
            _ => panic!("another outcome"),
        }
        assert!(crate::engine::words::cannot_decide(Some(crate::engine::MYSQL), Some(&format!("Unknown. {MYSQL_NO_OUTCOME_FROM_MARKER}"))));
        // An approval that meets an earlier attempt's marker row (Addendum 6, point 3): its "cannot
        // decide" begins "Unknown. ", as the Postgres apply's does; other unknowns as they were.
        let r12 = format!("{CANNOT_DECIDE}: x.");
        assert!(matches!(outcome_of(Verdict::Unknown(r12.clone())), ApplyOutcome::Unknown(s) if s == format!("Unknown. {r12}")));
        assert!(matches!(outcome_of(Verdict::Unknown("Chopmark could not read x".into())), ApplyOutcome::Unknown(s) if s == "Chopmark could not read x"));
        assert!(matches!(outcome_of(Verdict::NotApplied("n".into())), ApplyOutcome::NotApplied(s) if s == "n"));
        // An apply whose reading on its behalf says "cannot decide": that comes first (ruling R29),
        // then the apply's own account; any other reading as before, byte for byte.
        match unknown_after_reading("The connection was lost before COMMIT was sent (x)", &r12) {
            ApplyOutcome::Unknown(s) => {
                assert_eq!(s, format!("Unknown. {r12} The connection was lost before COMMIT was sent (x)."));
                assert!(crate::engine::words::cannot_decide(Some(crate::engine::MYSQL), Some(&s)));
                assert!(!s.contains("not known yet"), "{s}");
            }
            _ => panic!("another outcome"),
        }
        match unknown_after_reading("This apply reached its time limit. Chopmark ended its session (KILL CONNECTION)", "Recovery failed: y. Chopmark will try again.") {
            ApplyOutcome::Unknown(s) => assert_eq!(
                s,
                "This apply reached its time limit. Chopmark ended its session (KILL CONNECTION). Whether the change was written is not known yet: Recovery failed: y. Chopmark will try again."
            ),
            _ => panic!("another outcome"),
        }
    }

    /// The text of a source file before its tests.
    fn code_of(source: &str) -> &str {
        source.split("\n#[cfg(test)]\nmod tests").next().unwrap_or(source)
    }

    #[test]
    fn r12_the_mysql_engine_makes_applied_only_from_the_commit_reply() {
        // Ruling R12 (audit M7): every path of the MySQL engine that can end in "applied" is read
        // here from the source. Exactly one ApplyOutcome::Applied is built, in `apply`, from
        // TxOutcome::Committed, with learned_from "commit reply"; RecoveryOutcome::Applied is never
        // built (only matched, to be turned into "cannot decide"); no other Execution is made.
        let files = [
            ("apply.rs", include_str!("apply.rs")),
            ("auth.rs", include_str!("auth.rs")),
            ("catalog.rs", include_str!("catalog.rs")),
            ("conn.rs", include_str!("conn.rs")),
            ("describe.rs", include_str!("describe.rs")),
            ("engine.rs", include_str!("engine.rs")),
            ("grants.rs", include_str!("grants.rs")),
            ("init.rs", include_str!("init.rs")),
            ("marker.rs", include_str!("marker.rs")),
            ("mod.rs", include_str!("mod.rs")),
            ("narrow.rs", include_str!("narrow.rs")),
            ("preview.rs", include_str!("preview.rs")),
            ("read.rs", include_str!("read.rs")),
            ("settings.rs", include_str!("settings.rs")),
            ("sql.rs", include_str!("sql.rs")),
            ("tls.rs", include_str!("tls.rs")),
            ("url.rs", include_str!("url.rs")),
            ("wire.rs", include_str!("wire.rs")),
        ];
        let mut applied = Vec::new();
        for (name, source) in files {
            let code = code_of(source);
            for (at, _) in code.match_indices("ApplyOutcome::Applied") {
                applied.push((name, at));
            }
            for (at, _) in code.match_indices("RecoveryOutcome::Applied") {
                assert!(code[at..].starts_with("RecoveryOutcome::Applied { .. } =>"), "{name}: RecoveryOutcome::Applied is built at byte {at}: {}", &code[at..(at + 120).min(code.len())]);
            }
            assert_eq!(code.matches("Execution {").count(), if name == "apply.rs" { 1 } else { 0 }, "{name}: an Execution is made");
            assert!(!code.contains("\"marker from an earlier attempt\"") && !code.contains("learned_from: \"recovery\""), "{name}");
        }
        assert_eq!(applied.len(), 1, "one ApplyOutcome::Applied on MySQL: {applied:?}");
        let (name, at) = applied[0];
        assert_eq!(name, "apply.rs");
        let code = code_of(include_str!("apply.rs"));
        let before = &code[..at];
        let block = &code[at..(at + 600).min(code.len())];
        assert!(before.trim_end().ends_with("TxOutcome::Committed(_) => {\n            let rows = Some(prepared.read_back);"), "the one Applied follows the server's OK to COMMIT: {}", &before[before.len().saturating_sub(200)..]);
        assert!(block.contains("learned_from: \"commit reply\".into()"), "{block}");
    }
}
