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

use crate::catalog::{TableSettings, Compatibility, TableInfo, compatibility, identity_difference, read_identity, read_installation_id, read_table, shape_difference, table_label, table_shape};
use crate::config::Limits;
use crate::model::{Action, Attempt, Change, Execution, Key, RowDigest, StaleRow, key_text, row_digest};
use crate::privileges::{Access, Expected, problems_sentence};
use crate::pg::{Cell, CommitReply, Conn, ConnInfo, OverBudget, PgError, RowBudget, reply_deadline, row_size};
use crate::preview::json_string;
use crate::rows::{delete_rows, insert_row, insert_rows, key_from_row, select_rows, sequence_stands_past, set_local_timeouts, update_row};
use crate::sql::qualified;
use crate::util::{keyed_hash, now_iso, sha256_hex};
use std::collections::HashMap;
use std::time::Duration;

pub enum ApplyOutcome {
    Applied { execution: Execution, applied_rows: Option<Vec<Vec<Cell>>> },
    /// The message, and the row whose values had changed when that is why (design
    /// section 24.13, M3).
    Stale(String, Option<StaleRow>),
    NotApplied(String),
    Unknown(String),
}

pub enum RecoveryOutcome {
    Applied { transaction_id: String, transaction_time: String },
    NotApplied(String),
    Unknown(String),
}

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
    /// Stale because a row compared had other values: the same message, and that row.
    StaleRow(String, Option<StaleRow>),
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

struct Marker {
    digest: String,
    transaction_id: String,
    transaction_time: String,
}

async fn read_marker(conn: &mut Conn, change_id: &str) -> Result<Option<Marker>, PgError> {
    let result = conn.query("SELECT digest, xact_id, applied_at FROM chopmark.applied WHERE change_id = $1", &[Some(change_id)]).await?;
    Ok(result.rows.first().map(|r| Marker {
        digest: r[0].clone().unwrap_or_default(),
        transaction_id: r[1].clone().unwrap_or_default(),
        transaction_time: r[2].clone().unwrap_or_default(),
    }))
}

/// What a marker row found by apply says: applied by an earlier attempt, when its digest
/// is this change's.
fn outcome_of_marker(change: &Change, marker: Marker) -> ApplyOutcome {
    if marker.digest != change.digest {
        return ApplyOutcome::NotApplied("chopmark.applied holds a different record for this change id. Nothing was written.".into());
    }
    let read_back = change.attempt.as_ref().and_then(|a| a.read_back.clone());
    ApplyOutcome::Applied {
        execution: Execution {
            outcome: "applied".into(),
            transaction_id: marker.transaction_id,
            transaction_time: marker.transaction_time,
            row_digests: row_digests_of(change, read_back.as_ref()),
            learned_from: "marker from an earlier attempt".into(),
        },
        applied_rows: read_back,
    }
}

/// Why the outcome is unknown when the marker row could not be read (design section 22.8).
fn marker_unreadable(e: &PgError) -> String {
    format!(
        "Chopmark could not read chopmark.applied to see whether an earlier attempt applied this change ({e}). Nothing was written by this attempt; Chopmark will find out from the marker table"
    )
}

pub fn row_digests_of(change: &Change, read_back: Option<&Vec<Vec<Cell>>>) -> Vec<RowDigest> {
    let Some(read_back) = read_back else { return Vec::new() };
    change
        .rows
        .iter()
        .enumerate()
        .map(|(i, row)| RowDigest { key: row.after_key.clone(), digest: read_back.get(i).map(|r| row_digest(r)).unwrap_or_default() })
        .collect()
}

/// What apply did inside its transaction, up to the point of sending COMMIT.
struct Prepared {
    transaction_id: String,
    transaction_time: String,
    read_back: Vec<Vec<Cell>>,
}

enum Before {
    Prepared(Prepared),
    /// The marker row was there already: an earlier attempt applied this change.
    AlreadyApplied(ApplyOutcome),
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

async fn prepare(conn: &mut Conn, info_now: &ConnInfo, change: &Change, approver: &str, limits: &Limits, reach: &Reach<'_>, key: &str) -> Result<Before, Stop> {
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
    let marker = crate::marker::lock_and_check(conn, "ROW EXCLUSIVE").await?;
    if !marker.is_empty() {
        let why = crate::marker::sentence(&marker);
        return Err(if change.attempt.is_some() { Stop::Unknown(format!("Chopmark cannot read whether an earlier attempt applied this change: {why}")) } else { Stop::NotApplied(why) });
    }
    now.installation_id = read_installation_id(conn).await?;
    if let Some(difference) = identity_difference(&change.database, &now) {
        return Err(Stop::NotApplied(format!(
            "this change was reviewed on another database than the one Chopmark is connected to now ({}): {difference}. Chopmark writes a change only to the database it was reviewed on",
            now.label
        )));
    }

    // 0a. The marker row, before any check that can end the change as stale or not
    // applied (design section 22.8): a marker that is there means an earlier attempt
    // applied this change, whatever the table is like now. An error while reading it
    // leaves the outcome unknown, for recovery to decide. With no marker table (or no
    // schema) there is no marker: asked with to_regclass, which never errs on a missing
    // name, so the transaction stays usable and the marker table check below ends the
    // change as not applied, as before.
    let exists = match conn.query("SELECT pg_catalog.to_regclass('chopmark.applied') IS NOT NULL", &[]).await {
        Ok(result) => result.rows.first().and_then(|r| r[0].as_deref()) == Some("t"),
        Err(e) => return Err(Stop::Unknown(marker_unreadable(&e))),
    };
    let found = if exists { read_marker(conn, &change.id).await } else { Ok(None) };
    match found {
        Ok(None) => {}
        Ok(Some(marker)) => {
            let _ = conn.execute("ROLLBACK").await;
            return Ok(Before::AlreadyApplied(outcome_of_marker(change, marker)));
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
    if let Some(difference) = shape_difference(&change.shape, &table_shape(&info)) {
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
    let marker = crate::marker::check(conn).await?;
    if !marker.is_empty() {
        return Err(Stop::NotApplied(crate::marker::sentence(&marker)));
    }

    // 4. The marker row. Present already: an earlier attempt applied this change.
    let inserted = conn
        .query(
            "INSERT INTO chopmark.applied (change_id, digest, approver) VALUES ($1, $2, $3) ON CONFLICT (change_id) DO NOTHING RETURNING xact_id, applied_at",
            &[Some(&change.id), Some(&change.digest), Some(approver)],
        )
        .await?;
    let Some(marker_row) = inserted.rows.first() else {
        // The marker was committed while this transaction waited for the change's lock.
        let marker = match read_marker(conn, &change.id).await {
            Ok(Some(marker)) => marker,
            Ok(None) => return Err(Stop::Unknown("the marker row for this change was there and then was not".into())),
            Err(e) => return Err(Stop::Unknown(marker_unreadable(&e))),
        };
        let _ = conn.execute("ROLLBACK").await;
        return Ok(Before::AlreadyApplied(outcome_of_marker(change, marker)));
    };
    let transaction_id = marker_row[0].clone().unwrap_or_default();
    let transaction_time = marker_row[1].clone().unwrap_or_default();

    let read_back = match action {
        Action::Update => write_update(conn, change, &info, &compat, limits).await?,
        Action::Insert => {
            let settings = reach.expected.tables.iter().find(|t| t.schema == change.table.schema && t.name == change.table.name);
            write_insert(conn, change, &info, limits, settings).await?
        }
        Action::Delete => write_delete(conn, change, &info, limits).await?,
    };
    Ok(Before::Prepared(Prepared { transaction_id, transaction_time, read_back }))
}

/// The code that ran must be the code that was reviewed (design section 19, item 3): a
/// function in the stored shape (an extension's, treated as built in) can be replaced or
/// given another owner by another session after the shape check, and the change is
/// visible here. So the shape is read again, after the last statement that can run code.
async fn shape_again(conn: &mut Conn, change: &Change) -> Result<(), Stop> {
    let label = table_label(&change.table.schema, &change.table.name);
    let written = read_table(conn, &change.table.schema, &change.table.name).await?.ok_or_else(|| Stop::Stale(format!("table {label} no longer exists")))?;
    if let Some(difference) = shape_difference(&change.shape, &table_shape(&written)) {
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

async fn write_update(conn: &mut Conn, change: &Change, info: &TableInfo, compat: &Compatibility, limits: &Limits) -> Result<Vec<Vec<Cell>>, Stop> {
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
    shape_again(conn, change).await?;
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
    for (r, row) in change.rows.iter().enumerate() {
        let k = key_text(pk, &row.key);
        let Some(now) = current_by_key.get(&k) else {
            return Err(Stop::Stale(format!("the row with primary key {k} no longer exists, or its key changed")));
        };
        if let Some(i) = (0..row.before.len().max(now.len())).find(|i| row.before.get(*i) != now.get(*i)) {
            let column = change.columns.get(i).map(|c| c.name.as_str()).unwrap_or("?");
            // For the page (design section 24.13, M3): this row's changed cells, and how
            // many later rows also differ or are gone, from the rows already read.
            let more_rows = change.rows[r + 1..].iter().filter(|later| current_by_key.get(&key_text(pk, &later.key)) != Some(&later.before)).count();
            return Err(Stop::StaleRow(
                format!(
                    "the row with primary key {k} changed since the review: column \"{column}\" was {} and is now {}",
                    show(row.before.get(i)),
                    show(now.get(i))
                ),
                StaleRow::of(change, r, now, more_rows),
            ));
        }
    }
    Ok(())
}

/// Insert (design section 23, D3, A3, A5, A8): no default runs again. Every column that is
/// not generated is given the reviewed after-image's text, so the stored row is the row
/// the person saw, a sequence's number and a preview's time included.
async fn write_insert(conn: &mut Conn, change: &Change, info: &TableInfo, limits: &Limits, settings: Option<&TableSettings>) -> Result<Vec<Vec<Cell>>, Stop> {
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
    shape_again(conn, change).await?;
    compare_after(change, info, read)
}

/// Delete (design section 23, D6, A5): the reviewed rows are compared first, without a
/// row lock (FOR UPDATE needs UPDATE, which a table may not have granted), then one
/// DELETE for the whole key set locks and removes them and returns each whole: the
/// returned set must be the reviewed key set exactly, each row byte for byte its
/// before-image. Returns the deleted rows.
async fn write_delete(conn: &mut Conn, change: &Change, info: &TableInfo, limits: &Limits) -> Result<Vec<Vec<Cell>>, Stop> {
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
    shape_again(conn, change).await?;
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
    key: &str,
    save_attempt: impl FnOnce(Attempt) -> Result<(), String>,
) -> ApplyOutcome {
    // Previewed under rules this release does not support (design section 21.2): never
    // applied, whatever the table is like now. Nothing is connected to or written.
    if let Some(why) = change.earlier_rules() {
        return ApplyOutcome::Stale(format!("{}. Nothing was written.", capitalise(&why)), None);
    }
    let started_at = now_iso();
    let mut conn = match Conn::connect(writer, "apply", Duration::from_secs(10)).await {
        Ok(c) => c,
        Err(e) => return ApplyOutcome::NotApplied(format!("Chopmark could not connect to the database: {e}. Nothing was written.")),
    };
    // A reply that never comes counts as lost: before COMMIT that is "not applied", after it "unknown".
    conn.set_reply_timeout(Some(reply_deadline(limits.statement_timeout_ms.max(limits.lock_timeout_ms))));
    conn.set_catalog_budget(limits.catalog_max_bytes);
    let prepared = match prepare(&mut conn, writer, change, approver, limits, reach, key).await {
        Ok(Before::Prepared(p)) => p,
        Ok(Before::AlreadyApplied(outcome)) => {
            conn.close().await;
            return outcome;
        }
        Err(stop) => {
            let outcome = match stop {
                Stop::Stale(reason) => ApplyOutcome::Stale(format!("{}. Nothing was written.", capitalise(&reason)), None),
                Stop::StaleRow(reason, row) => ApplyOutcome::Stale(format!("{}. Nothing was written.", capitalise(&reason)), row),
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

    // 8. Commit. Save what recovery will need first.
    let attempt = Attempt {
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
pub async fn recover_change(writer: &ConnInfo, limits: &Limits, change: &Change, key: &str) -> RecoveryOutcome {
    let mut conn = match Conn::connect(writer, "recovery", Duration::from_secs(5)).await {
        Ok(c) => c,
        Err(e) => return RecoveryOutcome::Unknown(format!("Recovery could not connect: {e}")),
    };
    conn.set_reply_timeout(Some(reply_deadline(limits.statement_timeout_ms.max(limits.recovery_lock_timeout_ms))));
    conn.set_catalog_budget(limits.catalog_max_bytes);
    let outcome = recover_in(&mut conn, writer, limits, change, key).await;
    if conn.transaction_status() != b'I' {
        let _ = conn.execute("ROLLBACK").await;
    }
    conn.close().await;
    match outcome {
        Ok(o) => o,
        Err(e) => RecoveryOutcome::Unknown(format!("Recovery failed: {e}. Chopmark will try again.")),
    }
}

async fn recover_in(conn: &mut Conn, writer: &ConnInfo, limits: &Limits, change: &Change, key: &str) -> Result<RecoveryOutcome, PgError> {
    conn.execute("BEGIN ISOLATION LEVEL READ COMMITTED").await?;
    set_local_timeouts(conn, limits.recovery_lock_timeout_ms, limits.statement_timeout_ms).await?;
    // The marker table, locked against ALTER TABLE until this transaction ends, must be
    // as init made it; otherwise its rows cannot be believed (design section 18, finding 2).
    // Checked from the catalogs before either marker table is read (design section 22.11).
    // Both marker tables are locked and checked before either is read (design section
    // 23.17, T4).
    let marker = match crate::marker::lock_and_check(conn, "ACCESS SHARE").await {
        Ok(marker) => marker,
        Err(e) if e.code() == Some("55P03") => {
            return Ok(RecoveryOutcome::Unknown("Recovery cannot decide yet: chopmark.applied is locked by another session. Chopmark will try again.".into()));
        }
        Err(e) => return Err(e),
    };
    if !marker.is_empty() {
        return Ok(RecoveryOutcome::Unknown(format!("Recovery cannot decide: {}. Chopmark will try again.", crate::marker::sentence(&marker))));
    }
    // Another database's marker table says nothing about this change.
    if let Some(why) = other_database(conn, writer, change).await? {
        return Ok(RecoveryOutcome::Unknown(format!("Recovery cannot decide: {why}. Chopmark will try again.")));
    }
    if let Err(e) = conn.query("SELECT pg_catalog.pg_advisory_xact_lock($1::pg_catalog.int8)", &[Some(key)]).await {
        if e.code() == Some("55P03") {
            return Ok(RecoveryOutcome::Unknown("The original transaction may still be open: its lock is held. Chopmark will try again.".into()));
        }
        return Err(e);
    }
    // A new statement takes a new snapshot, after the lock was granted.
    let marker = read_marker(conn, &change.id).await?;
    conn.execute("ROLLBACK").await?;
    Ok(match marker {
        Some(m) if m.digest == change.digest => RecoveryOutcome::Applied { transaction_id: m.transaction_id, transaction_time: m.transaction_time },
        Some(_) => RecoveryOutcome::Unknown("chopmark.applied holds a different digest for this change id.".into()),
        None => RecoveryOutcome::NotApplied("The transaction ended without committing (no marker row). Nothing was written.".into()),
    })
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
