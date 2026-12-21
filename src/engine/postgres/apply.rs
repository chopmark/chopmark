// Apply and recovery (design sections 5 and 14).
//
// Apply runs in one READ COMMITTED transaction:
//   1. take a transaction-level advisory lock derived from the change id;
//   2. LOCK TABLE ... IN ROW EXCLUSIVE MODE, so no ALTER TABLE can commit
//      between the column check and the write; check the table's columns and
//      types, and that it is still supported;
//   3. insert the marker row into chopmark.applied (already there: an earlier
//      attempt applied this change);
//   4. lock the target rows in primary-key order (SELECT ... FOR UPDATE), read
//      each whole row in the one text form and compare it byte for byte with
//      the before-image. While the rows are locked, nothing can change them;
//   5. update only the asked columns, by primary key, exactly one row each;
//   6. SET CONSTRAINTS ALL IMMEDIATE, read the rows back, read the table's
//      shape again (section 19, item 3: a function replaced after the first
//      check makes the change stale), and require every cell to equal the
//      approved after-image;
//   7. on any mismatch roll back and write nothing; otherwise save the attempt
//      and send COMMIT.
//
// If the reply to COMMIT is lost, the outcome is unknown. Recovery opens a new
// connection and takes the same advisory lock, which it can only get once the
// original transaction has ended either way, then reads the marker.
//
// Section 15.1 adds, before anything is locked: the database must be the one
// the change was reviewed on (finding 1); and inside the transaction: the
// fixed settings are set again and checked before each image read, each
// update and after the last statement that can run code (finding 3); the
// foreign keys are part of the shape that must be unchanged, and a column
// another table references with an action must come out unchanged (finding
// 2); the rows read are held to the image size limit (finding 9). Recovery
// checks the database too before it reads a marker.
//
// Section 21.2: a change an earlier version previewed under rules this release
// does not support (acknowledged triggers, automatic columns, accept unseen
// effects) is never applied; apply refuses it before it connects.
//
// The seal (ruling P2-2, with Addenda 1 and 2). Where chopmark.applied has the
// seal column, the marker row carries HMAC-SHA256 under the lock secret of the
// change id and digest, sent as a parameter, and the attempt on record says so.
// A marker row is judged by one function for apply and recovery (`verdict`, below):
// the seal (or, for an attempt made without the seal, release 0.3.0's digest) is one
// witness of three, and never enough alone. A row for a change whose record holds no
// attempt is never proof. A sealed installation whose table lost the column takes
// no row as proof and applies nothing until init --replace puts the column back.
//
// Three witnesses (rulings E1, F1 and G1 to G3 of the second Postgres round). A seal can be
// seen in the server's log and written again by an account that can insert into the table,
// so recovery also asks Postgres what became of the attempt's transaction (`pg_xact_status`
// on the id the attempt recorded before COMMIT was sent), and the marker row counts only
// when that transaction wrote it (its `xmin`). Applied needs the transaction committed (or
// no longer known to the server), the row its own, and the right seal (the digest, for an
// attempt made without sealing). A transaction rolled back with no row is not applied; one
// in progress is still settling; an error from the status question gives no verdict at all
// (Chopmark could not ask); every other case cannot be decided from the database. No
// verdict rests on the seal alone.

use crate::catalog::{TableSettings, TableShape, Compatibility, TableInfo, compatibility, identity_difference, read_identity, read_installation_id, read_table, shape_difference, table_label, table_shape};
use crate::config::Limits;
use crate::model::{Action, Attempt, Change, Execution, Key, StaleRows, key_text};
use crate::privileges::{Access, Expected, problems_sentence};
use crate::pg::{Cell, CommitReply, Conn, ConnInfo, OverBudget, PgError, RowBudget, reply_deadline, row_size};
use crate::preview::json_string;
use crate::rows::{delete_rows, insert_row, insert_rows, key_from_row, select_rows, sequence_stands_past, set_local_timeouts, update_row};
use crate::sql::qualified;
use crate::marker::SealState;
use crate::util::{keyed_hash, now_iso, sha256_hex};
use std::collections::HashMap;
use std::time::Duration;

pub use crate::engine::{ApplyOutcome, RecoveryOutcome};

/// The advisory lock key (design section 17): the first 64 bits of HMAC-SHA-256,
/// keyed with the configuration's secret, over "chopmark apply <change id>", as a
/// signed integer. The agent knows the change id but never the secret, so it
/// cannot take the lock first and make an apply wait.
pub fn advisory_key(secret: &str, change_id: &str) -> String {
    let mac = keyed_hash(secret.as_bytes(), format!("chopmark apply {change_id}").as_bytes());
    let first: [u8; 8] = mac[..8].try_into().expect("8 bytes");
    i64::from_be_bytes(first).to_string()
}

/// The key earlier versions derived from the change id alone: 64 bits of SHA-256 of
/// "chopmark apply <change id>". Recovery takes it for a change such a version approved,
/// because that is the lock its apply held.
pub fn legacy_advisory_key(change_id: &str) -> String {
    let hex = sha256_hex(&format!("chopmark apply {change_id}"));
    let unsigned = u64::from_str_radix(&hex[..16], 16).expect("hex digits");
    (unsigned as i64).to_string()
}

/// The lock key for this change: the keyed one, unless an earlier version approved it.
pub fn lock_key(secret: &str, change: &Change) -> String {
    if change.keyed_lock { advisory_key(secret, &change.id) } else { legacy_advisory_key(&change.id) }
}

enum Stop {
    Stale(String),
    /// Stale because a row compared had other values or was gone: the same message, and the
    /// rows that differ, from the rows already read.
    StaleRows(String, Option<StaleRows>),
    NotApplied(String),
    /// Whether an earlier attempt applied the change could not be read (design section 22.8).
    Unknown(String),
    Db(PgError),
}

impl From<PgError> for Stop {
    fn from(e: PgError) -> Stop {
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

/// A row of chopmark.applied as apply and recovery read it. `seal`: the `mac` column, None
/// where the row has none or the table has no such column.
#[derive(Clone, Debug, PartialEq)]
pub struct MarkerRow {
    pub digest: String,
    pub seal: Option<String>,
    pub transaction_id: String,
    pub transaction_time: String,
    /// The row's `xmin`, as text: the transaction that wrote this row version (ruling G2).
    pub xmin: String,
}

/// Reads the change's marker row; the seal only when the table has the column now, as the
/// check under this transaction's lock said (`seal_column`), so a table whose column was
/// removed is still read, and its rows judged without a seal.
async fn read_marker(conn: &mut Conn, change_id: &str, seal_column: bool) -> Result<Option<MarkerRow>, PgError> {
    // The row and the transaction that wrote it in one statement, so one snapshot (ruling G2).
    let sql = if seal_column {
        "SELECT digest, xact_id, applied_at, mac, xmin::pg_catalog.text FROM chopmark.applied WHERE change_id = $1"
    } else {
        "SELECT digest, xact_id, applied_at, xmin::pg_catalog.text FROM chopmark.applied WHERE change_id = $1"
    };
    let result = conn.query(sql, &[Some(change_id)]).await?;
    let at = |r: &Vec<Cell>, i: usize| r.get(i).cloned().flatten();
    Ok(result.rows.first().map(|r| MarkerRow {
        digest: at(r, 0).unwrap_or_default(),
        transaction_id: at(r, 1).unwrap_or_default(),
        transaction_time: at(r, 2).unwrap_or_default(),
        seal: if seal_column { at(r, 3) } else { None },
        xmin: at(r, if seal_column { 4 } else { 3 }).unwrap_or_default(),
    }))
}

/// What a marker row, or its absence, says of a change.
#[derive(Debug, PartialEq)]
pub enum Judged {
    Applied,
    NotApplied(String),
    /// Unknown, and Chopmark cannot decide this from the database: the sentence says what
    /// was seen (ruling E2).
    Unknown(String),
    /// Unknown, and recovery can still decide: the attempt's transaction is still in progress.
    Settling(String),
    /// No verdict (ruling G1): the status question failed, so Chopmark could not ask. Nothing is
    /// saved; recovery asks again.
    CouldNotAsk(String),
}

/// What Postgres says of a transaction (`pg_catalog.pg_xact_status`, Postgres 13 and later).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TxStatus {
    Committed,
    Aborted,
    InProgress,
    /// The server's own answer, NULL: the transaction is too old for it to keep its status.
    NotAvailable,
    /// The server has not given the id out yet (SQLSTATE 22023): the database is not in the state
    /// the attempt ran in (ruling G1).
    Future,
    /// The question failed (cancelled, timed out, refused, the connection lost) or the answer
    /// was not one of the server's words: Chopmark could not ask (ruling G1).
    CouldNotAsk,
}

/// Reads what `pg_xact_status` answered: exactly "committed", "aborted" or "in progress"; NULL is
/// not available; anything else means Chopmark could not ask.
pub fn tx_status(answer: Option<&str>) -> TxStatus {
    match answer {
        Some("committed") => TxStatus::Committed,
        Some("aborted") => TxStatus::Aborted,
        Some("in progress") => TxStatus::InProgress,
        None => TxStatus::NotAvailable,
        Some(_) => TxStatus::CouldNotAsk,
    }
}

/// What the status question's error means (ruling G1): SQLSTATE 22023, an id in the future, is
/// Future; any other error, or none (a lost connection), means Chopmark could not ask.
pub fn tx_status_after_error(sqlstate: Option<&str>) -> TxStatus {
    if sqlstate == Some("22023") { TxStatus::Future } else { TxStatus::CouldNotAsk }
}

/// Whether a marker row was written by the attempt's transaction (ruling G2): its `xmin`, 32 bits,
/// equals the attempt's transaction id (an xid8, 64 bits) modulo 2^32. The epoch is checked by
/// the status question, which takes the whole xid8. Text that does not parse is not the attempt's.
pub fn own_row(xmin: &str, transaction_id: &str) -> bool {
    match (xmin.parse::<u32>(), transaction_id.parse::<u64>()) {
        (Ok(xmin), Ok(id)) => u64::from(xmin) == id % (1u64 << 32),
        _ => false,
    }
}

/// The statement recovery asks the status with, right after it reads the marker row; `$1` is
/// the attempt's transaction id, or NULL when the record holds none.
const STATUS_SQL: &str = "SELECT pg_catalog.pg_xact_status($1::pg_catalog.xid8)::pg_catalog.text";

/// What a person can check (Postgres keeps no record of who wrote a row).
const PG_LOOK: &str = "A person must look: rows that hold the after values do not prove that this change wrote them, and rows that hold other values do not prove that it did not.";
const LEFT: &str = "Chopmark left that row as it is.";

/// The verdicts of `judge_marker` and `judge_missing` (RULINGS-T12.md, section 2 and Addenda 1
/// and 2). Each says what was seen, never that the change was or was not written.
fn unsealed_with_attempt() -> String {
    format!("chopmark.applied holds a row for this change that does not carry the seal this installation makes now, so that row proves nothing either way, and whether Chopmark's earlier attempt committed is not known. {LEFT} {PG_LOOK}")
}
fn different_with_attempt() -> String {
    format!("chopmark.applied holds a different record for this change id (another digest), so the marker row of Chopmark's earlier attempt is not there as it was written, and whether that attempt committed is not known. {LEFT} {PG_LOOK}")
}
fn sealed_no_attempt() -> String {
    format!("chopmark.applied holds a row for this change that carries Chopmark's seal, but this record shows no attempt to apply it (another copy of Chopmark, or this one before its records were restored from a copy, may have written it). {LEFT} {PG_LOOK}")
}
fn unsealed_no_attempt() -> String {
    format!("chopmark.applied holds a row for this change that does not carry the seal this installation makes now, and this record shows no attempt to apply it, so whether the change was written is not known. {LEFT} {PG_LOOK}")
}
fn different_no_attempt() -> String {
    format!("chopmark.applied holds a different record for this change id (another digest), which is not a marker row sealed by Chopmark for this change, and this record shows no attempt to apply it, so whether the change was written is not known. {LEFT} {PG_LOOK}")
}
fn lost_row() -> String {
    format!("chopmark.applied holds a row for this change, but the table has lost the column for Chopmark's seal, so that row proves nothing either way, and whether the change was written is not known. {LEFT} {PG_LOOK}")
}
fn lost_no_row() -> String {
    format!("chopmark.applied holds no row for this change, but that table was changed after this installation was sealed (it lost the column for Chopmark's seal), so a missing row proves nothing either way, and whether the change was written is not known. {PG_LOOK}")
}
/// Release 0.3.0's words, kept for a change whose attempt was made without the seal.
const RELEASED_DIFFERENT: &str = "chopmark.applied holds a different digest for this change id.";

/// The verdicts that rest on the status of the attempt's transaction (ruling E1, RULINGS-T12.md
/// Addendum 4); `xid` is the attempt's transaction id.
fn rolled_back(xid: &str) -> String {
    format!("The database rolled this attempt back: Postgres reports its transaction {xid} as aborted, and chopmark.applied holds no row for this change.")
}
fn in_progress(xid: &str) -> String {
    format!("Postgres reports the transaction of Chopmark's attempt ({xid}) as still in progress, so whether it will commit is not known yet. Chopmark will ask again.")
}
fn aborted_with_row(xid: &str) -> String {
    format!("Postgres reports the transaction of Chopmark's attempt ({xid}) as rolled back, but chopmark.applied holds a row for this change, which that transaction did not write. {LEFT} {PG_LOOK}")
}
fn committed_no_row(xid: &str) -> String {
    format!("Postgres reports the transaction of Chopmark's attempt ({xid}) as committed, but chopmark.applied holds no row for this change: the row was removed, or that transaction id now names another transaction (after a failover or a restore). {PG_LOOK}")
}
fn committed_unsealed(xid: &str) -> String {
    format!("Postgres reports the transaction of Chopmark's attempt ({xid}) as committed, but the row chopmark.applied holds for this change does not carry the seal this installation makes now: the row was changed, or that transaction id now names another transaction (after a failover or a restore). {LEFT} {PG_LOOK}")
}
fn could_not_ask(xid: &str) -> String {
    format!("Chopmark could not ask the database what became of the transaction of its attempt ({xid}), so whether the change was written is not known yet. Chopmark will ask again.")
}
fn future(xid: &str) -> String {
    format!("Postgres has not yet given out the transaction id of Chopmark's attempt ({xid}), so the database is not in the state the attempt ran in (after a crash that lost recent work, a failover or a restore), and whether the change was written is not known. {PG_LOOK}")
}
fn committed_other_writer(xid: &str, xmin: &str) -> String {
    format!("Postgres reports the transaction of Chopmark's attempt ({xid}) as committed, but the row chopmark.applied holds for this change was written by another transaction ({xmin}): the row was written again, or that transaction id now names another transaction (after a crash, a failover or a restore). {LEFT} {PG_LOOK}")
}
fn not_known_no_row(xid: &str) -> String {
    format!("Postgres no longer knows the transaction of Chopmark's attempt ({xid}) (it is too old), and chopmark.applied holds no row for this change, so whether the change was written is not known. {PG_LOOK}")
}
fn not_known_row(xid: &str) -> String {
    format!("Postgres no longer knows the transaction of Chopmark's attempt ({xid}) (it is too old), and the row chopmark.applied holds for this change does not show that this transaction wrote it for this change (it was written by another transaction, holds another digest, or does not carry the seal this installation makes now), so whether the change was written is not known. {LEFT} {PG_LOOK}")
}
/// An attempt on record that names no transaction (a record edited by hand, or written by a build
/// that kept none): the status cannot be asked, and no row can be shown to be the attempt's own.
fn no_id(row: bool) -> String {
    if row {
        format!("Postgres cannot be asked what became of Chopmark's attempt, because this record names no transaction for it, so the row chopmark.applied holds for this change cannot be shown to be that attempt's, and whether the change was written is not known. {LEFT} {PG_LOOK}")
    } else {
        format!("Postgres cannot be asked what became of Chopmark's attempt, because this record names no transaction for it, and chopmark.applied holds no row for this change, so whether the change was written is not known. {PG_LOOK}")
    }
}
fn committed_other_digest(xid: &str) -> String {
    format!("Postgres reports the transaction of Chopmark's attempt ({xid}) as committed, but chopmark.applied holds a different record for this change id (another digest). {LEFT} {PG_LOOK}")
}

/// The reason of a state Chopmark cannot decide from the database (ruling E2): MySQL's form,
/// so that the page and the agent's next step take their words from it.
fn cannot_decide(sentence: &str) -> String {
    format!("{}: {sentence}", crate::engine::words::CANNOT_DECIDE)
}

/// Whether the row carries Chopmark's seal for this change and the row's digest, under this
/// installation's secret, compared in constant time.
fn sealed_by_chopmark(row: &MarkerRow, change: &Change, secret: &str) -> bool {
    row.seal.as_deref().is_some_and(|s| crate::util::same_secret(s.as_bytes(), crate::engine::marker_seal(secret, &change.id, &row.digest).as_bytes()))
}

/// The seal and digest check of a row of chopmark.applied found with a change's id (ruling P2-2,
/// Addenda 1 and 2), and its sentences. `verdict` uses it only for a change whose record holds no
/// attempt, where no row is ever proof (A2); for a change with an attempt, "applied" also needs
/// the transaction's status and the row's own writer (rulings E1, G2, G3), which this does not
/// see, so nothing calls it for one. Pure.
pub fn judge_marker(row: &MarkerRow, change: &Change, secret: &str, state: SealState) -> Judged {
    if state == SealState::Lost {
        return Judged::Unknown(lost_row());
    }
    let same_digest = row.digest == change.digest;
    match &change.attempt {
        Some(attempt) if attempt.marker_sealed => match (same_digest, sealed_by_chopmark(row, change, secret)) {
            (false, _) => Judged::Unknown(different_with_attempt()),
            (true, true) => Judged::Applied,
            (true, false) => Judged::Unknown(unsealed_with_attempt()),
        },
        // Made without the seal: release 0.3.0's rule, the digest alone.
        Some(_) if same_digest => Judged::Applied,
        Some(_) => Judged::Unknown(RELEASED_DIFFERENT.into()),
        None if !same_digest => Judged::Unknown(different_no_attempt()),
        None if state == SealState::Sealed && sealed_by_chopmark(row, change, secret) => Judged::Unknown(sealed_no_attempt()),
        None => Judged::Unknown(unsealed_no_attempt()),
    }
}

/// The verdict when chopmark.applied holds no row for the change (ruling B1), or None where
/// release 0.3.0's rule stands ("not applied"). With the seal column lost, a missing row proves
/// nothing for any change; after init put it back (`lost_at`), nothing for an attempt made
/// before the loss was repaired. Pure.
pub fn judge_missing(change: &Change, state: SealState, lost_at: Option<&str>) -> Option<Judged> {
    if state == SealState::Lost {
        return Some(Judged::Unknown(lost_no_row()));
    }
    let (SealState::Sealed, Some(lost_at), Some(attempt)) = (state, lost_at, &change.attempt) else { return None };
    // A time that cannot be read is taken as before the repair: the missing row then proves nothing.
    let before = match (crate::util::ms_from_iso(&attempt.started_at), crate::util::ms_from_iso(lost_at)) {
        (Some(started), Some(lost)) => started < lost,
        _ => true,
    };
    before.then(|| Judged::Unknown(lost_no_row()))
}

/// The one verdict for the apply and for recovery (rulings E1, F1 and G1 to G3, RULINGS-T12.md
/// Addenda 4 to 6): the marker row, or its absence, together with the status Postgres gives for
/// the transaction of each attempt on the record (`attempts`, as (transaction id, status); empty
/// when the record holds no attempt or no id). None only where the record holds no attempt and
/// there is no row (release 0.3.0's rule). No path gives Applied without the transaction
/// committed (or no longer known), the row its own and the seal right. Pure.
pub fn verdict(row: Option<&MarkerRow>, change: &Change, secret: &str, state: SealState, lost_at: Option<&str>, attempts: &[(String, TxStatus)]) -> Option<Judged> {
    let find = |status: TxStatus| attempts.iter().rev().find(|(_, s)| *s == status).map(|(xid, _)| xid.as_str());
    // 1. The question failed: no verdict, recovery asks again (G1).
    if let Some(xid) = find(TxStatus::CouldNotAsk) {
        return Some(Judged::CouldNotAsk(could_not_ask(xid)));
    }
    // 2. A transaction still open: recovery asks again.
    if let Some(xid) = find(TxStatus::InProgress) {
        return Some(Judged::Settling(in_progress(xid)));
    }
    // 3. An id the server has not given out yet: not the database the attempt ran in (G1).
    if let Some(xid) = find(TxStatus::Future) {
        return Some(Judged::Unknown(future(xid)));
    }
    let rolled = attempts.last().filter(|_| attempts.iter().all(|(_, s)| *s == TxStatus::Aborted)).map(|(xid, _)| xid.as_str());
    // 4. Every attempt rolled back and no row: nothing was written, whatever happened to the
    // marker table (F1).
    if let (Some(xid), None) = (rolled, row) {
        return Some(Judged::NotApplied(rolled_back(xid)));
    }
    // 5. The seal column lost, or lost and put back after this attempt (A3, B1).
    if state == SealState::Lost {
        return Some(Judged::Unknown(if row.is_some() { lost_row() } else { lost_no_row() }));
    }
    if row.is_none()
        && let Some(judged) = judge_missing(change, state, lost_at)
    {
        return Some(judged);
    }
    // The row is proof for an attempt only when that attempt's transaction wrote it (G2), with the
    // change's digest and, for a sealed attempt, the right seal (the digest alone for an attempt
    // made without sealing).
    let sealed = change.attempt.as_ref().is_some_and(|a| a.marker_sealed);
    let right = |r: &MarkerRow| r.digest == change.digest && (!sealed || sealed_by_chopmark(r, change, secret));
    // 6. A committed attempt.
    if let Some(xid) = find(TxStatus::Committed) {
        return Some(match row {
            None => Judged::Unknown(committed_no_row(xid)),
            Some(r) if !own_row(&r.xmin, xid) => Judged::Unknown(committed_other_writer(xid, &r.xmin)),
            Some(r) if r.digest != change.digest => Judged::Unknown(committed_other_digest(xid)),
            Some(r) if right(r) => Judged::Applied,
            Some(_) => Judged::Unknown(committed_unsealed(xid)),
        });
    }
    // 7. Every attempt rolled back, and a row is there: someone else wrote it.
    if let Some(xid) = rolled {
        return Some(Judged::Unknown(aborted_with_row(xid)));
    }
    // 8. The server no longer knows the transaction: the row must still be the attempt's own, with
    // the right seal (G3).
    if let Some(xid) = find(TxStatus::NotAvailable) {
        return Some(match row {
            None => Judged::Unknown(not_known_no_row(xid)),
            Some(r) if own_row(&r.xmin, xid) && right(r) => Judged::Applied,
            Some(_) => Judged::Unknown(not_known_row(xid)),
        });
    }
    // An attempt on record that names no transaction: nothing can be asked, and no row shown to be
    // its own (G3: no verdict rests on the seal alone).
    if change.attempt.is_some() {
        return Some(Judged::Unknown(no_id(row.is_some())));
    }
    // 9. No attempt on record: a row is never proof (A2); no row is release 0.3.0's rule.
    row.map(|r| judge_marker(r, change, secret, state))
}

/// What the apply says of a marker row it found: applied by an earlier attempt only where the
/// row is proof; otherwise its verdict's sentence, passed on as it is. The apply never has an
/// attempt on record, so no status is asked.
fn outcome_of_marker(change: &Change, row: MarkerRow, secret: &str, state: SealState, lost_at: Option<&str>) -> ApplyOutcome {
    // The apply never has an attempt on record: the verdict is A2's, and never "applied".
    let judged = verdict(Some(&row), change, secret, state, lost_at, &[]).unwrap_or_else(|| Judged::Unknown(unsealed_no_attempt()));
    match judged {
        Judged::Applied => {
            let read_back = change.attempt.as_ref().and_then(|a| a.read_back.clone());
            ApplyOutcome::Applied {
                execution: Execution {
                    outcome: "applied".into(),
                    transaction_id: row.transaction_id,
                    transaction_time: row.transaction_time,
                    row_digests: row_digests_of(change, read_back.as_ref()),
                    learned_from: "marker from an earlier attempt".into(),
                },
                applied_rows: read_back,
            }
        }
        Judged::NotApplied(why) => ApplyOutcome::NotApplied(why),
        Judged::Settling(why) | Judged::CouldNotAsk(why) => ApplyOutcome::Unknown(why),
        Judged::Unknown(why) => ApplyOutcome::Unknown(format!("Unknown. {}", cannot_decide(&why))),
    }
}

/// What the apply says when chopmark.applied holds no row for the change, or None to go on.
/// With the seal column lost, an approval applies nothing (ruling A3): "not applied" for this
/// attempt, which wrote nothing; a change with an attempt on record is unknown (B1).
fn missing_in_apply(change: &Change, state: SealState, lost_at: Option<&str>) -> Option<ApplyOutcome> {
    if state == SealState::Lost && change.attempt.is_none() {
        return Some(ApplyOutcome::NotApplied(crate::marker::APPLY_LOST.into()));
    }
    verdict(None, change, "", state, lost_at, &[]).map(|judged| match judged {
        Judged::Applied => ApplyOutcome::Unknown(format!("Unknown. {}", cannot_decide(&lost_no_row()))),
        Judged::NotApplied(why) => ApplyOutcome::NotApplied(why),
        Judged::Settling(why) | Judged::CouldNotAsk(why) => ApplyOutcome::Unknown(why),
        Judged::Unknown(why) => ApplyOutcome::Unknown(format!("Unknown. {}", cannot_decide(&why))),
    })
}

/// What apply and recovery need for the seal (ruling P2-2): the secret, what the configuration
/// remembers, and where to note the state they saw under their lock (the Database page's).
pub struct Seal<'a> {
    pub secret: &'a str,
    pub config_sealed: bool,
    pub lost_at: Option<&'a str>,
    pub on_state: &'a (dyn Fn(SealState) + Sync),
}

/// Why the outcome is unknown when the marker row could not be read (design section 22.8).
fn marker_unreadable(e: &PgError) -> String {
    format!(
        "Chopmark could not read chopmark.applied to see whether an earlier attempt applied this change ({e}). Nothing was written by this attempt; Chopmark will find out from the marker table"
    )
}

pub use crate::model::row_digests_of;

/// What apply did inside its transaction, up to the point of sending COMMIT.
struct Prepared {
    transaction_id: String,
    transaction_time: String,
    read_back: Vec<Vec<Cell>>,
    /// The marker row carries the seal.
    marker_sealed: bool,
}

enum Before {
    Prepared(Prepared),
    /// Decided from chopmark.applied before anything was written: a marker row there already
    /// (applied by an earlier attempt only where it is proof), or the seal column lost. The
    /// outcome's words are passed on as they are.
    Decided(ApplyOutcome),
}

/// The database this connection reaches, against the one the change was reviewed on.
async fn other_database(conn: &mut Conn, info: &ConnInfo, change: &Change) -> Result<Option<String>, PgError> {
    let (mut now, _, standby) = read_identity(conn, info).await?;
    // A standby is never the judge (design section 22.6): apply refuses, and recovery
    // leaves the change unknown, whatever its marker table says.
    if standby {
        return Ok(Some(crate::catalog::standby_sentence(&now.label)));
    }
    now.installation_id = read_installation_id(conn).await?;
    Ok(identity_difference(&change.database, &now).map(|difference| {
        format!(
            "this change was reviewed on another database than the one Chopmark is connected to now ({}): {difference}. Chopmark writes a change only to the database it was reviewed on",
            now.label
        )
    }))
}

/// The fixed settings must still hold; when they do not, nothing is written.
async fn settings_hold(conn: &mut Conn) -> Result<(), Stop> {
    match conn.settings_changed().await? {
        Some(why) => Err(Stop::NotApplied(why)),
        None => Ok(()),
    }
}

/// Who the roles are and what they were given, and who is told what they can reach.
pub struct Reach<'a> {
    pub expected: &'a Expected,
    pub on_access: &'a (dyn Fn(&Access) + Sync),
}

#[allow(clippy::too_many_arguments)]
async fn prepare(conn: &mut Conn, info_now: &ConnInfo, change: &Change, reviewed: &TableShape, approver: &str, limits: &Limits, reach: &Reach<'_>, seal: &Seal<'_>, key: &str) -> Result<Before, Stop> {
    let label = table_label(&change.table.schema, &change.table.name);
    conn.execute("BEGIN ISOLATION LEVEL READ COMMITTED").await?;
    set_local_timeouts(conn, limits.lock_timeout_ms, limits.statement_timeout_ms).await?;
    if let Some(why) = conn.fix_settings_for_transaction().await? {
        return Err(Stop::NotApplied(why));
    }

    // 0. Only the database the change was reviewed on: a standby refuses first, before
    // anything is locked.
    let (mut now, _, standby) = read_identity(conn, info_now).await?;
    if standby {
        return Err(Stop::NotApplied(crate::catalog::standby_sentence(&now.label)));
    }
    // The marker tables, locked and checked from the catalogs before either is read
    // (design section 23.17, T4). When they are not as init made them, their rows are not
    // read: an attempt that went as far as COMMIT before may have applied the change, so
    // its outcome is unknown until recovery can read them; otherwise nothing was written.
    let checked = crate::marker::lock_and_check(conn, "ROW EXCLUSIVE").await?;
    if !checked.differences.is_empty() {
        let why = crate::marker::sentence(&checked.differences);
        return Err(if change.attempt.is_some() { Stop::Unknown(format!("Chopmark cannot read whether an earlier attempt applied this change: {why}")) } else { Stop::NotApplied(why) });
    }
    // The installation's seal, as seen under this lock (rulings P2-2, A3).
    let state = crate::marker::seal_state(checked.seal_column, seal.config_sealed);
    (seal.on_state)(state);
    now.installation_id = read_installation_id(conn).await?;
    if let Some(difference) = identity_difference(&change.database, &now) {
        return Err(Stop::NotApplied(format!(
            "this change was reviewed on another database than the one Chopmark is connected to now ({}): {difference}. Chopmark writes a change only to the database it was reviewed on",
            now.label
        )));
    }

    // 0a. The marker row, before any check that can end the change as stale or not
    // applied (design section 22.8): a marker that is there decides the change, whatever
    // the table is like now (applied by an earlier attempt where it is proof, unknown
    // otherwise; ruling P2-2). An error while reading it leaves the outcome unknown, for
    // recovery to decide. With no marker table (or no schema) there is no marker: asked
    // with to_regclass, which never errs on a missing name, so the transaction stays usable
    // and the marker table check below ends the change as not applied, as before.
    let exists = match conn.query("SELECT pg_catalog.to_regclass('chopmark.applied') IS NOT NULL", &[]).await {
        Ok(result) => result.rows.first().and_then(|r| r[0].as_deref()) == Some("t"),
        Err(e) => return Err(Stop::Unknown(marker_unreadable(&e))),
    };
    let found = if exists { read_marker(conn, &change.id, checked.seal_column).await } else { Ok(None) };
    match found {
        Ok(None) => {
            // With the seal column lost, an approval applies nothing (ruling A3, B1).
            if let Some(outcome) = missing_in_apply(change, state, seal.lost_at) {
                let _ = conn.execute("ROLLBACK").await;
                return Ok(Before::Decided(outcome));
            }
        }
        Ok(Some(row)) => {
            let _ = conn.execute("ROLLBACK").await;
            return Ok(Before::Decided(outcome_of_marker(change, row, seal.secret, state, seal.lost_at)));
        }
        Err(e) => return Err(Stop::Unknown(marker_unreadable(&e))),
    }

    // 0b. What the roles can reach, again (design section 16.1): a grant made since the
    // review must not stand next to a write.
    let access = reach.expected.check(conn).await?;
    (reach.on_access)(&access);
    if !access.problems.is_empty() {
        return Err(Stop::NotApplied(problems_sentence(&access.problems).trim_end_matches('.').to_string()));
    }

    // 1. One apply or recovery of this change at a time.
    conn.query("SELECT pg_catalog.pg_advisory_xact_lock($1::pg_catalog.int8)", &[Some(key)]).await?;

    // 2. The table lock an UPDATE takes anyway, taken first; then columns, types and support.
    let named = read_table(conn, &change.table.schema, &change.table.name).await?.ok_or_else(|| Stop::Stale(format!("table {label} no longer exists")))?;
    conn.execute(&format!("LOCK TABLE ONLY {} IN ROW EXCLUSIVE MODE", qualified(&named.schema, &named.name))).await?;
    // The chosen tables at the other end of its foreign keys too, before they are read
    // (design section 22.11): a key's check can use their indexes. A key added in between
    // changes the shape, which makes the change stale below.
    crate::rows::lock_tables(conn, &crate::catalog::chosen_partners(&named, &reach.expected.chosen)).await?;
    let info = read_table(conn, &change.table.schema, &change.table.name).await?.ok_or_else(|| Stop::Stale(format!("table {label} no longer exists")))?;
    if let Some(difference) = shape_difference(reviewed, &table_shape(&info)) {
        return Err(Stop::Stale(format!("the table changed since the review: {difference}")));
    }
    let compat = compatibility(Some(&info), &reach.expected.chosen);
    let action = change.action();
    let support = compat.action(action);
    if !support.supported {
        return Err(Stop::Stale(match action {
            Action::Update => format!("table {label} is no longer supported: {}", support.reasons.join("; ")),
            Action::Insert => format!("rows can no longer be inserted into {label}: {}", support.reasons.join("; ")),
            Action::Delete => format!("rows can no longer be deleted from {label}: {}", support.reasons.join("; ")),
        }));
    }
    // What init granted (design section 23, D2), as the configuration records it now.
    if let Some(settings) = reach.expected.tables.iter().find(|t| t.schema == change.table.schema && t.name == change.table.name)
        && let Some(why) = crate::catalog::not_granted(settings, action)
    {
        return Err(Stop::Stale(why));
    }
    match action {
        // The shape check covers foreign keys already; this says it plainly for the columns asked.
        Action::Update => {
            for row in &change.rows {
                for column in row.asked.keys() {
                    if let Some(why) = compat.locked(column) {
                        return Err(Stop::Stale(format!("column \"{column}\" can no longer be changed: it is now {why}")));
                    }
                }
            }
        }
        // A key whose other end the agent cannot read whole runs no check only when its
        // columns are null (design section 23, A4); a peer given row security since the
        // review counts too (A6).
        Action::Insert => {
            for (column, why) in &compat.null_columns {
                let Some(i) = change.columns.iter().position(|c| c.name == *column) else { continue };
                if let Some(row) = change.rows.iter().find(|r| r.after.get(i).cloned().flatten().is_some()) {
                    return Err(Stop::Stale(format!(
                        "column \"{column}\" of the new row with primary key {} holds a value, and must now be null: it is {why}",
                        key_text(&change.primary_key, &row.key)
                    )));
                }
            }
        }
        Action::Delete => {}
    }

    // 3. The marker table, locked so that no ALTER TABLE can change it before this
    // transaction ends, must be as init made it (design section 18, finding 2): an
    // unlogged one would lose the marker in a crash that keeps the change.
    conn.execute("LOCK TABLE chopmark.applied IN ROW EXCLUSIVE MODE").await?;
    let checked = crate::marker::check(conn).await?;
    if !checked.differences.is_empty() {
        return Err(Stop::NotApplied(crate::marker::sentence(&checked.differences)));
    }
    let state = crate::marker::seal_state(checked.seal_column, seal.config_sealed);
    if state == SealState::Lost {
        // Not reached while the table stays locked since the first check, which found the
        // column; said all the same rather than written without a seal.
        let _ = conn.execute("ROLLBACK").await;
        return Ok(Before::Decided(ApplyOutcome::NotApplied(crate::marker::APPLY_LOST.into())));
    }

    // 4. The marker row, sealed where the table has the seal column (ruling P2-2): the seal is
    // a parameter, never in the statement's text. Present already: another attempt's row,
    // judged as at step 0a.
    let marker_sealed = checked.seal_column;
    let inserted = if marker_sealed {
        let mac = crate::engine::marker_seal(seal.secret, &change.id, &change.digest);
        conn.query(
            "INSERT INTO chopmark.applied (change_id, digest, approver, mac) VALUES ($1, $2, $3, $4) ON CONFLICT (change_id) DO NOTHING RETURNING xact_id, applied_at",
            &[Some(&change.id), Some(&change.digest), Some(approver), Some(&mac)],
        )
        .await?
    } else {
        conn.query(
            "INSERT INTO chopmark.applied (change_id, digest, approver) VALUES ($1, $2, $3) ON CONFLICT (change_id) DO NOTHING RETURNING xact_id, applied_at",
            &[Some(&change.id), Some(&change.digest), Some(approver)],
        )
        .await?
    };
    let Some(marker_row) = inserted.rows.first() else {
        // A marker row was committed while this transaction waited for the change's lock.
        let row = match read_marker(conn, &change.id, checked.seal_column).await {
            Ok(Some(row)) => row,
            Ok(None) => return Err(Stop::Unknown("the marker row for this change was there and then was not".into())),
            Err(e) => return Err(Stop::Unknown(marker_unreadable(&e))),
        };
        let _ = conn.execute("ROLLBACK").await;
        return Ok(Before::Decided(outcome_of_marker(change, row, seal.secret, state, seal.lost_at)));
    };
    // The transaction's id goes on the attempt's record before COMMIT is sent (ruling E1):
    // without one, nothing is committed.
    let Some(transaction_id) = marker_row[0].clone().filter(|id| !id.is_empty()) else {
        return Err(Stop::NotApplied("the marker row did not return its transaction id".into()));
    };
    let transaction_time = marker_row[1].clone().unwrap_or_default();

    let read_back = match action {
        Action::Update => write_update(conn, change, reviewed, &info, &compat, limits).await?,
        Action::Insert => {
            let settings = reach.expected.tables.iter().find(|t| t.schema == change.table.schema && t.name == change.table.name);
            write_insert(conn, change, reviewed, &info, limits, settings).await?
        }
        Action::Delete => write_delete(conn, change, reviewed, &info, limits).await?,
    };
    Ok(Before::Prepared(Prepared { transaction_id, transaction_time, read_back, marker_sealed }))
}

/// The code that ran must be the code that was reviewed (design section 19, item 3): a
/// function in the stored shape (an extension's, treated as built in) can be replaced or
/// given another owner by another session after the shape check, and the change is
/// visible here. So the shape is read again, after the last statement that can run code.
async fn shape_again(conn: &mut Conn, change: &Change, reviewed: &TableShape) -> Result<(), Stop> {
    let label = table_label(&change.table.schema, &change.table.name);
    let written = read_table(conn, &change.table.schema, &change.table.name).await?.ok_or_else(|| Stop::Stale(format!("table {label} no longer exists")))?;
    if let Some(difference) = shape_difference(reviewed, &table_shape(&written)) {
        return Err(Stop::Stale(format!("the table changed while Chopmark was writing the change: {difference}")));
    }
    Ok(())
}

/// Compares each row read back with its reviewed after-image, every cell byte for byte.
fn compare_after(change: &Change, info: &TableInfo, read: Vec<Vec<Cell>>) -> Result<Vec<Vec<Cell>>, Stop> {
    let pk = &change.primary_key;
    let mut read_by_key: HashMap<String, Vec<Cell>> = HashMap::new();
    for row in read {
        read_by_key.insert(key_text(pk, &key_from_row(info, &row)), row);
    }
    let mut read_back = Vec::new();
    for row in &change.rows {
        let k = key_text(pk, &row.after_key);
        let Some(now) = read_by_key.remove(&k) else {
            return Err(Stop::NotApplied(format!("the row with primary key {k} could not be read back after the write")));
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
        read_back.push(now);
    }
    Ok(read_back)
}

/// After the last write: SET CONSTRAINTS ALL IMMEDIATE and the settings (design section 23, A5).
async fn constraints_now(conn: &mut Conn) -> Result<(), Stop> {
    conn.execute("SET CONSTRAINTS ALL IMMEDIATE").await?;
    // That was the last statement that can run code in the database.
    settings_hold(conn).await
}

/// Reads rows by key within what is left of the image limit; past it, not applied.
async fn read_within(conn: &mut Conn, info: &TableInfo, keys: &[Key], left: u64, limit: u64) -> Result<Vec<Vec<Cell>>, Stop> {
    conn.set_row_budget(Some(RowBudget { bytes: left, over: OverBudget::Stop }));
    let read = select_rows(conn, info, keys, false).await;
    conn.set_row_budget(None);
    match read {
        // The message names the limit itself (design section 19, item 6), since what was left can be 0.
        Err(PgError::TooLarge(_)) => Err(Stop::NotApplied(format!("the before and after images came out larger than the limit of {limit} bytes"))),
        other => Ok(other?),
    }
}

async fn write_update(conn: &mut Conn, change: &Change, reviewed: &TableShape, info: &TableInfo, compat: &Compatibility, limits: &Limits) -> Result<Vec<Vec<Cell>>, Stop> {
    let pk = &change.primary_key;
    // 5. Lock the rows in primary-key order; compare every column's text, byte for byte.
    let keys: Vec<_> = change.rows.iter().map(|r| r.key.clone()).collect();
    settings_hold(conn).await?;
    conn.set_row_budget(Some(RowBudget { bytes: limits.max_image_bytes, over: OverBudget::Stop }));
    let current = select_rows(conn, info, &keys, true).await;
    conn.set_row_budget(None);
    let current = match current {
        Err(PgError::TooLarge(_)) => return Err(Stop::Stale(format!("the target rows are now larger than the limit of {} bytes", limits.max_image_bytes))),
        other => other?,
    };
    let before_bytes: u64 = current.iter().map(|r| row_size(r)).sum();
    let mut current_by_key: HashMap<String, Vec<Cell>> = HashMap::new();
    for row in current {
        current_by_key.insert(key_text(pk, &key_from_row(info, &row)), row);
    }
    compare_before(change, &current_by_key)?;

    // 6. Only the asked columns, by primary key, exactly one row each.
    for row in &change.rows {
        let k = key_text(pk, &row.key);
        settings_hold(conn).await?;
        let after_key =
            update_row(conn, info, &row.key, &row.asked).await?.ok_or_else(|| Stop::Stale(format!("the row with primary key {k} was not updated exactly once")))?;
        if key_text(pk, &after_key) != key_text(pk, &row.after_key) {
            return Err(Stop::NotApplied(format!(
                "the row with primary key {k} came out with key {}, but the review showed {}",
                key_text(pk, &after_key),
                key_text(pk, &row.after_key)
            )));
        }
    }

    // 7. Deferred constraints now; then read back and compare with the approved after-images.
    constraints_now(conn).await?;
    let after_keys: Vec<_> = change.rows.iter().map(|r| r.after_key.clone()).collect();
    let read = read_within(conn, info, &after_keys, limits.max_image_bytes.saturating_sub(before_bytes), limits.max_image_bytes).await?;
    // The check follows the last read too (design section 16.1).
    settings_hold(conn).await?;
    shape_again(conn, change, reviewed).await?;
    // A referenced column with an action must be as it was: a change would cascade.
    for row in &change.rows {
        let k = key_text(pk, &row.after_key);
        let before = current_by_key.get(&key_text(pk, &row.key)).cloned().unwrap_or_default();
        let Some(now) = read.iter().find(|r| key_text(pk, &key_from_row(info, r)) == k) else { continue };
        for (column, why) in &compat.locked_columns {
            if let Some(i) = info.column_index(column)
                && before.get(i) != now.get(i)
            {
                return Err(Stop::NotApplied(format!("the database changed column \"{column}\" of the row with primary key {k}, and it is {why}")));
            }
        }
    }
    compare_after(change, info, read)
}

/// Each reviewed row must still be exactly its before-image (a missing or different row: stale).
fn compare_before(change: &Change, current_by_key: &HashMap<String, Vec<Cell>>) -> Result<(), Stop> {
    let pk = &change.primary_key;
    for row in &change.rows {
        let k = key_text(pk, &row.key);
        // For the page (design section 24.15, M2): every reviewed row that differs or is
        // gone, from the rows already read. The message and the decision are as before.
        let Some(now) = current_by_key.get(&k) else {
            return Err(Stop::StaleRows(format!("the row with primary key {k} no longer exists, or its key changed"), StaleRows::of(change, current_by_key)));
        };
        if let Some(i) = (0..row.before.len().max(now.len())).find(|i| row.before.get(*i) != now.get(*i)) {
            let column = change.columns.get(i).map(|c| c.name.as_str()).unwrap_or("?");
            return Err(Stop::StaleRows(
                format!(
                    "the row with primary key {k} changed since the review: column \"{column}\" was {} and is now {}",
                    show(row.before.get(i)),
                    show(now.get(i))
                ),
                StaleRows::of(change, current_by_key),
            ));
        }
    }
    Ok(())
}

/// Insert (design section 23, D3, A3, A5, A8): no default runs again. Every column that is
/// not generated is given the reviewed after-image's text, so the stored row is the row
/// the person saw, a sequence's number and a preview's time included.
async fn write_insert(conn: &mut Conn, change: &Change, reviewed: &TableShape, info: &TableInfo, limits: &Limits, settings: Option<&TableSettings>) -> Result<Vec<Vec<Cell>>, Stop> {
    let pk = &change.primary_key;
    // The reviewed columns are the table's columns now: the shape check said so.
    let given_columns: Vec<usize> = (0..info.columns.len()).filter(|i| !info.columns[*i].generated).collect();
    let judged: Vec<crate::defaults::Judged> = info.columns.iter().map(crate::defaults::judge).collect();
    let keys: Vec<Key> = change.rows.iter().map(|r| r.key.clone()).collect();
    // A row with a reviewed key there already: stale. Only for a clearer message: the
    // unique index is the guard against an insert of the same key by another session (A5).
    settings_hold(conn).await?;
    let there = read_within(conn, info, &keys, limits.max_image_bytes, limits.max_image_bytes).await?;
    if let Some(row) = there.first() {
        return Err(Stop::Stale(format!("a row with primary key {} exists already", key_text(pk, &key_from_row(info, row)))));
    }
    // A number from a sequence is stored only when the sequence stands at or past it (A3):
    // a crash, a reset or a number given by hand can leave a sequence behind, and it would
    // hand the same number out again. Chopmark never calls setval. A number the preview did
    // not draw itself (an undo of a delete gives one back) needs the rule of an undo too: a
    // sequence that passes the isolation rule and caches one number (design section 23.15,
    // R2 and R3).
    for row in &change.rows {
        for &i in &given_columns {
            let j = &judged[i];
            let Some(value) = row.after.get(i).cloned().flatten() else { continue };
            if j.agent_may_give.is_ok() {
                continue;
            }
            let column = &info.columns[i].name;
            let drawn = row.filled.get(column.as_str()).is_some_and(|f| f == "sequence");
            if !drawn && let Err(why) = &j.undo_may_give {
                return Err(Stop::Stale(format!("column \"{column}\" cannot be given the reviewed number: {why}")));
            }
            let Some(seq) = &j.sequence else {
                return Err(Stop::Stale(format!(
                    "column \"{column}\" takes numbers from a sequence Chopmark can no longer compare the reviewed value with ({})",
                    j.undo_may_give.clone().err().unwrap_or_default()
                )));
            };
            // What init granted on the sequence (design section 23.15, R11).
            if let Some(why) = settings.and_then(|t| crate::preview::sequence_not_granted(t, seq, false)) {
                return Err(Stop::Stale(format!("column \"{column}\" {why}")));
            }
            settings_hold(conn).await?;
            let stands = match sequence_stands_past(conn, &seq.oid, &value).await {
                Ok(stands) => stands,
                Err(e) if e.code() == Some("42501") => {
                    return Err(Stop::Stale(format!(
                        "column \"{column}\" takes numbers from the sequence {}.{}, which Chopmark's writer role may not read ({e}). To grant it, run chopmark init --replace (with the same --dir)",
                        crate::sql::quote_shown(&seq.schema),
                        crate::sql::quote_shown(&seq.name)
                    )));
                }
                Err(e) => return Err(e.into()),
            };
            if !stands {
                return Err(Stop::Stale(format!(
                    "the sequence {}.{} of column \"{column}\" does not stand at or past {}, the reviewed value of the row with primary key {}, so it could hand that number out again",
                    crate::sql::quote_shown(&seq.schema),
                    crate::sql::quote_shown(&seq.name),
                    json_string(&value),
                    key_text(pk, &row.key)
                )));
            }
        }
    }
    let overriding = given_columns.iter().any(|i| !info.columns[*i].identity.is_empty());
    if !given_columns.is_empty() && change.rows.len() * given_columns.len() <= crate::rows::MAX_PARAMETERS {
        // Every row in one statement (design section 23.15, R4): every column that is not
        // generated is given for every row, so the shape is uniform, and a key of the table
        // onto itself is checked once all the rows are there. The keys come back as a set.
        let values: Vec<Vec<Cell>> = change.rows.iter().map(|row| given_columns.iter().map(|i| row.after.get(*i).cloned().flatten()).collect()).collect();
        settings_hold(conn).await?;
        let returned = insert_rows(conn, info, &given_columns, &values, overriding)
            .await?
            .ok_or_else(|| Stop::NotApplied("the insert did not return exactly one row per reviewed row".into()))?;
        let mut wanted: Vec<String> = keys.iter().map(|k| key_text(pk, k)).collect();
        for key in &returned {
            let k = key_text(pk, key);
            let Some(at) = wanted.iter().position(|w| *w == k) else {
                return Err(Stop::NotApplied(format!("a new row came out with primary key {k}, which the review did not show")));
            };
            wanted.remove(at);
        }
    } else {
        // Past the protocol's limit of parameters: row by row, in the reviewed order.
        for row in &change.rows {
            let k = key_text(pk, &row.key);
            let given: Vec<(usize, Cell)> = given_columns.iter().map(|i| (*i, row.after.get(*i).cloned().flatten())).collect();
            settings_hold(conn).await?;
            let key =
                insert_row(conn, info, &given, overriding).await?.ok_or_else(|| Stop::NotApplied(format!("the insert of the row with primary key {k} did not return exactly one row")))?;
            if key_text(pk, &key) != k {
                return Err(Stop::NotApplied(format!("the new row came out with primary key {}, but the review showed {k}", key_text(pk, &key))));
            }
        }
    }
    constraints_now(conn).await?;
    let read = read_within(conn, info, &keys, limits.max_image_bytes, limits.max_image_bytes).await?;
    settings_hold(conn).await?;
    shape_again(conn, change, reviewed).await?;
    compare_after(change, info, read)
}

/// Delete (design section 23, D6, A5): the reviewed rows are compared first, without a
/// row lock (FOR UPDATE needs UPDATE, which a table may not have granted), then one
/// DELETE for the whole key set locks and removes them and returns each whole: the
/// returned set must be the reviewed key set exactly, each row byte for byte its
/// before-image. Returns the deleted rows.
async fn write_delete(conn: &mut Conn, change: &Change, reviewed: &TableShape, info: &TableInfo, limits: &Limits) -> Result<Vec<Vec<Cell>>, Stop> {
    let pk = &change.primary_key;
    let keys: Vec<Key> = change.rows.iter().map(|r| r.key.clone()).collect();
    settings_hold(conn).await?;
    conn.set_row_budget(Some(RowBudget { bytes: limits.max_image_bytes, over: OverBudget::Stop }));
    let current = select_rows(conn, info, &keys, false).await;
    conn.set_row_budget(None);
    let current = match current {
        Err(PgError::TooLarge(_)) => return Err(Stop::Stale(format!("the target rows are now larger than the limit of {} bytes", limits.max_image_bytes))),
        other => other?,
    };
    let mut current_by_key: HashMap<String, Vec<Cell>> = HashMap::new();
    for row in current {
        current_by_key.insert(key_text(pk, &key_from_row(info, &row)), row);
    }
    compare_before(change, &current_by_key)?;
    let before: HashMap<String, Vec<Cell>> = change.rows.iter().map(|r| (key_text(pk, &r.key), r.before.clone())).collect();
    settings_hold(conn).await?;
    conn.set_row_budget(Some(RowBudget { bytes: limits.max_image_bytes, over: OverBudget::Stop }));
    let deleted = delete_rows(conn, info, &keys).await;
    conn.set_row_budget(None);
    let deleted = match deleted {
        Err(PgError::TooLarge(_)) => return Err(Stop::Stale(format!("the target rows are now larger than the limit of {} bytes", limits.max_image_bytes))),
        other => other?,
    };
    crate::preview::check_deleted(pk, info, &before, &deleted).map_err(|why| Stop::Stale(format!("the rows changed as they were deleted: {why}")))?;
    constraints_now(conn).await?;
    // Confirm they are gone.
    let left = read_within(conn, info, &keys, limits.max_image_bytes, limits.max_image_bytes).await?;
    settings_hold(conn).await?;
    if let Some(row) = left.first() {
        return Err(Stop::NotApplied(format!("the row with primary key {} was still there after the delete", key_text(pk, &key_from_row(info, row)))));
    }
    shape_again(conn, change, reviewed).await?;
    // In the reviewed order, for the receipt and for an undo.
    let mut by_key: HashMap<String, Vec<Cell>> = deleted.into_iter().map(|row| (key_text(pk, &key_from_row(info, &row)), row)).collect();
    Ok(change.rows.iter().filter_map(|r| by_key.remove(&key_text(pk, &r.key))).collect())
}

/// Applies an approved change under the database lock `key` (lock_key). `save_attempt`
/// is called with the transaction id and the rows read back just before COMMIT is
/// sent, so a lost reply can still end in a complete receipt.
pub async fn apply_change(
    writer: &ConnInfo,
    limits: &Limits,
    change: &Change,
    approver: &str,
    reach: &Reach<'_>,
    seal: &Seal<'_>,
    key: &str,
    save_attempt: impl FnOnce(Attempt) -> Result<(), String>,
) -> ApplyOutcome {
    // A change previewed under rules this release does not support is refused before this
    // (`AnyEngine::apply`, for every engine; design section 21.2).
    // The shape the change was reviewed against, as its record holds it (checked when the
    // record was read, so this does not fail for a record the store gave).
    let reviewed = match crate::catalog::TableShape::from_record(&change.shape) {
        Ok(shape) => shape,
        Err(e) => return ApplyOutcome::Stale(format!("The record's table shape cannot be read ({e}). Nothing was written."), None),
    };
    let started_at = now_iso();
    let mut conn = match Conn::connect(writer, "apply", Duration::from_secs(10)).await {
        Ok(c) => c,
        Err(e) => return ApplyOutcome::NotApplied(format!("Chopmark could not connect to the database: {e}. Nothing was written.")),
    };
    // A reply that never comes counts as lost: before COMMIT that is "not applied", after it "unknown".
    conn.set_reply_timeout(Some(reply_deadline(limits.statement_timeout_ms.max(limits.lock_timeout_ms))));
    conn.set_catalog_budget(limits.catalog_max_bytes);
    let prepared = match prepare(&mut conn, writer, change, &reviewed, approver, limits, reach, seal, key).await {
        Ok(Before::Prepared(p)) => p,
        Ok(Before::Decided(outcome)) => {
            conn.close().await;
            return outcome;
        }
        Err(stop) => {
            let outcome = match stop {
                Stop::Stale(reason) => ApplyOutcome::Stale(format!("{}. Nothing was written.", capitalise(&reason)), None),
                Stop::StaleRows(reason, rows) => ApplyOutcome::Stale(format!("{}. Nothing was written.", capitalise(&reason)), rows),
                Stop::NotApplied(reason) => ApplyOutcome::NotApplied(format!("{}. Nothing was written.", capitalise(&reason))),
                Stop::Unknown(reason) => ApplyOutcome::Unknown(format!("{}.", capitalise(&reason))),
                Stop::Db(e) if e.conversation_lost() => ApplyOutcome::NotApplied(format!(
                    "The connection was lost before COMMIT was sent ({e}). The transaction cannot have committed. Nothing was written."
                )),
                Stop::Db(PgError::TooLarge(_)) => {
                    ApplyOutcome::Stale(format!("The target rows are now larger than the limit of {} bytes. Nothing was written.", limits.max_image_bytes), None)
                }
                Stop::Db(e) if e.code() == Some("55P03") => {
                    ApplyOutcome::NotApplied(format!("The rows or this change were locked by another session ({e}). Nothing was written."))
                }
                Stop::Db(PgError::Refused(why)) => ApplyOutcome::NotApplied(format!("Chopmark stopped: {why}. Nothing was written.")),
                Stop::Db(e) => ApplyOutcome::NotApplied(format!("The database refused the change: {e}. Nothing was written.")),
            };
            if conn.transaction_status() != b'I' {
                let _ = conn.execute("ROLLBACK").await;
            }
            conn.close().await;
            return outcome;
        }
    };

    // 8. Commit. Save what recovery will need first: the transaction's id among it, so that no
    // COMMIT is sent for a transaction whose id is not on the record (ruling E1).
    let attempt = Attempt {
        marker_sealed: prepared.marker_sealed,
        started_at,
        transaction_id: Some(prepared.transaction_id.clone()),
        transaction_time: Some(prepared.transaction_time.clone()),
        read_back: Some(prepared.read_back.clone()),
    };
    if let Err(e) = save_attempt(attempt) {
        let _ = conn.execute("ROLLBACK").await;
        conn.close().await;
        return ApplyOutcome::NotApplied(format!("Chopmark could not save its record before committing ({e}). Nothing was written."));
    }
    // Once COMMIT may have been sent, only a complete plain reply decides the outcome
    // (design section 18, finding 4); everything else is left to recovery.
    let reply = conn.commit().await;
    if reply == CommitReply::Committed {
        conn.close().await;
    } else {
        // The conversation did not end plainly; do not wait on it.
        conn.destroy();
    }
    match reply {
        CommitReply::Committed => {
            let rows = Some(prepared.read_back);
            ApplyOutcome::Applied {
                execution: Execution {
                    outcome: "applied".into(),
                    transaction_id: prepared.transaction_id,
                    transaction_time: prepared.transaction_time,
                    row_digests: row_digests_of(change, rows.as_ref()),
                    learned_from: "commit reply".into(),
                },
                applied_rows: rows,
            }
        }
        CommitReply::RolledBack(why) => ApplyOutcome::NotApplied(format!("{}. Nothing was written.", capitalise(&why))),
        CommitReply::NotSent(why) => ApplyOutcome::NotApplied(format!("{why}. COMMIT was not sent, so nothing was written.")),
        CommitReply::Unknown(why) => ApplyOutcome::Unknown(format!(
            "The reply to COMMIT was lost or could not be trusted ({why}). Chopmark will find out whether it committed once it can take this change's lock."
        )),
    }
}

/// Decides the outcome of a change whose COMMIT reply was lost, under the same
/// database lock `key` its apply took (lock_key).
pub async fn recover_change(writer: &ConnInfo, limits: &Limits, change: &Change, seal: &Seal<'_>, key: &str) -> RecoveryOutcome {
    // Ruling R27 of the owner's decisions (audit A16-1): a round that could not reach the database
    // (no connection, or one that broke) gives no verdict and saves no reason, as one that could not
    // ask it does (ruling G1), so a change Chopmark could not decide stays so while the database is
    // away. The service shows the sentence while it lasts.
    let mut conn = match Conn::connect(writer, "recovery", Duration::from_secs(5)).await {
        Ok(c) => c,
        Err(e) => return RecoveryOutcome::NoVerdict(format!("Recovery could not connect: {e}")),
    };
    conn.set_reply_timeout(Some(reply_deadline(limits.statement_timeout_ms.max(limits.recovery_lock_timeout_ms))));
    conn.set_catalog_budget(limits.catalog_max_bytes);
    let outcome = recover_in(&mut conn, writer, limits, change, seal, key).await;
    if conn.transaction_status() != b'I' {
        let _ = conn.execute("ROLLBACK").await;
    }
    conn.close().await;
    // Ruling R33 of the owner's decisions (audit A17-2): for a change whose record already says
    // Chopmark cannot decide it, a round that could not read it (another session holds the change's
    // advisory lock, or chopmark.applied, which any role that can read pg_locks can learn and take;
    // the marker table not as init made it; another database) gives no verdict and saves no reason,
    // as one that could not reach the database does (R27). So "cannot decide", and the close, stay.
    let cannot = crate::engine::words::cannot_decide(change.engine.as_deref(), change.status_reason.as_deref());
    match outcome {
        Ok((RecoveryOutcome::Unknown(why), false)) if cannot => RecoveryOutcome::NoVerdict(why),
        Ok((o, _)) => o,
        Err(e @ PgError::Lost(_)) => RecoveryOutcome::NoVerdict(format!("Recovery failed: {e}. Chopmark will try again.")),
        Err(e) if cannot => RecoveryOutcome::NoVerdict(format!("Recovery failed: {e}. Chopmark will try again.")),
        Err(e) => RecoveryOutcome::Unknown(format!("Recovery failed: {e}. Chopmark will try again.")),
    }
}

async fn recover_in(conn: &mut Conn, writer: &ConnInfo, limits: &Limits, change: &Change, seal: &Seal<'_>, key: &str) -> Result<(RecoveryOutcome, bool), PgError> {
    conn.execute("BEGIN ISOLATION LEVEL READ COMMITTED").await?;
    set_local_timeouts(conn, limits.recovery_lock_timeout_ms, limits.statement_timeout_ms).await?;
    // The marker table, locked against ALTER TABLE until this transaction ends, must be
    // as init made it; otherwise its rows cannot be believed (design section 18, finding 2).
    // Checked from the catalogs before either marker table is read (design section 22.11).
    // Both marker tables are locked and checked before either is read (design section
    // 23.17, T4).
    let checked = match crate::marker::lock_and_check(conn, "ACCESS SHARE").await {
        Ok(checked) => checked,
        Err(e) if e.code() == Some("55P03") => {
            return Ok((RecoveryOutcome::Unknown("Recovery cannot decide yet: chopmark.applied is locked by another session. Chopmark will try again.".into()), false));
        }
        Err(e) => return Err(e),
    };
    if !checked.differences.is_empty() {
        return Ok((RecoveryOutcome::Unknown(format!("Recovery cannot decide: {}. Chopmark will try again.", crate::marker::sentence(&checked.differences))), false));
    }
    // The installation's seal, as seen under this lock (rulings P2-2, A3).
    let state = crate::marker::seal_state(checked.seal_column, seal.config_sealed);
    (seal.on_state)(state);
    // Another database's marker table says nothing about this change.
    if let Some(why) = other_database(conn, writer, change).await? {
        return Ok((RecoveryOutcome::Unknown(format!("Recovery cannot decide: {why}. Chopmark will try again.")), false));
    }
    if let Err(e) = conn.query("SELECT pg_catalog.pg_advisory_xact_lock($1::pg_catalog.int8)", &[Some(key)]).await {
        if e.code() == Some("55P03") {
            return Ok((RecoveryOutcome::Unknown("The original transaction may still be open: its lock is held. Chopmark will try again.".into()), false));
        }
        return Err(e);
    }
    // A new statement takes a new snapshot, after the lock was granted.
    let marker = read_marker(conn, &change.id, checked.seal_column).await?;
    // The second witness (ruling E1): what Postgres says of the attempt's transaction, asked in
    // every round, right after the marker row. The lock above was granted, so the transaction
    // that took it has ended. Only the server's NULL is "not available"; an id it has not given
    // out yet (22023) is its own case; any other error means Chopmark could not ask, and the
    // round takes no verdict (ruling G1).
    let xid = change.attempt.as_ref().and_then(|a| a.transaction_id.clone()).filter(|id| !id.is_empty());
    let status = match conn.query(STATUS_SQL, &[xid.as_deref()]).await {
        Ok(result) => match result.rows.first() {
            Some(r) => tx_status(r.first().and_then(|c| c.as_deref())),
            None => TxStatus::CouldNotAsk,
        },
        Err(e) => tx_status_after_error(e.code()),
    };
    let rolled_back = conn.execute("ROLLBACK").await;
    // With no verdict to take, a ROLLBACK that fails (the connection gone) changes nothing.
    if !(xid.is_some() && status == TxStatus::CouldNotAsk) {
        rolled_back?;
    }
    let attempts: Vec<(String, TxStatus)> = xid.map(|id| (id, status)).into_iter().collect();
    let judged = verdict(marker.as_ref(), change, seal.secret, state, seal.lost_at, &attempts);
    let outcome = match (judged, marker) {
        (Some(Judged::Applied), Some(m)) => RecoveryOutcome::Applied { transaction_id: m.transaction_id, transaction_time: m.transaction_time, note: String::new() },
        (Some(Judged::Applied), None) => RecoveryOutcome::Unknown(cannot_decide(&lost_no_row())),
        (Some(Judged::NotApplied(why)), _) => RecoveryOutcome::NotApplied(why),
        (Some(Judged::Settling(why)), _) => RecoveryOutcome::Unknown(why),
        (Some(Judged::CouldNotAsk(why)), _) => RecoveryOutcome::NoVerdict(why),
        (Some(Judged::Unknown(why)), _) => RecoveryOutcome::Unknown(cannot_decide(&why)),
        // No row, and no reason to doubt its absence: release 0.3.0's rule and words.
        (None, _) => RecoveryOutcome::NotApplied("The transaction ended without committing (no marker row). Nothing was written.".into()),
    };
    Ok((outcome, true))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_advisory_keys_match_the_prototype() {
        // Node: BigInt.asIntN(64, BigInt("0x" + sha256("chopmark apply " + id).slice(0, 16))).
        assert_eq!(legacy_advisory_key("0f8fad5b-d9cb-469f-a165-70867728950e"), "280093517065892648");
        assert_eq!(legacy_advisory_key("7c9e6679-7425-40de-944b-e07fc1f90ae7"), "-7622811298827411568");
    }

    #[test]
    fn the_lock_key_depends_on_the_secret_and_earlier_changes_keep_their_key() {
        // Design section 17: the agent knows the change id, never the secret.
        let id = "0f8fad5b-d9cb-469f-a165-70867728950e";
        let (one, two) = (advisory_key("secret one", id), advisory_key("secret two", id));
        assert_ne!(one, two);
        assert_ne!(one, legacy_advisory_key(id));
        assert_eq!(one, advisory_key("secret one", id), "the same secret and id give the same key");
        assert!(one.parse::<i64>().is_ok());
        // Node: BigInt.asIntN(64, BigInt("0x" + crypto.createHmac("sha256", "secret one").update("chopmark apply " + id).digest("hex").slice(0, 16))).
        assert_eq!(one, "-582359147831473149");
        // A change an earlier version approved keeps the key that version's apply took.
        let mut change = crate::store::tests::sample(id, crate::model::Status::Unknown, "2026-12-12T00:00:00.000Z");
        assert_eq!(lock_key("secret one", &change), legacy_advisory_key(id));
        change.keyed_lock = true;
        assert_eq!(lock_key("secret one", &change), one);
    }
}
