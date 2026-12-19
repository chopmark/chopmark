// Propose on MySQL: the preview (plan 6.9).
//
// On a new writer connection, with the settings fixed and checked (conn.rs):
//   1. the table's shape is read, to know the chosen tables at the other end of its keys;
//   2. SET TRANSACTION ISOLATION LEVEL READ COMMITTED; START TRANSACTION READ WRITE;
//   3. the touch: `SELECT 1 FROM <table> WHERE FALSE` for the table and each such partner,
//      the first statement of the transaction. Its metadata lock is held until the
//      transaction ends, so no ALTER TABLE or CREATE TRIGGER can change what is read next
//      (plan 6.2 row 28; FACT-07);
//   4. the server: its uuid and version, read only flags and durability (sync_binlog too, while
//      the binary log is on); the marker tables' check, then the installation id; the database
//      it reaches must be the configured one; the mark init put in chopmark.applied, sealed,
//      whose token the change's record keeps (marker.rs);
//   5. what the writer can reach (grants.rs);
//   6. the shape again, now under the lock, and what the table supports for the action;
//   7. update: each row by its key in key order, `FOR UPDATE`, the key read back byte for
//      byte (any other row is "no row with that exact key"); the UPDATE of the asked columns
//      by key, exactly one row; each row read back, and refused when a column that is part of
//      an index differs between its before and after images (audit M2-1). Insert: every
//      column judged before anything runs, AUTO_INCREMENT numbers counted through `numbers`,
//      each row inserted in the order given, its key the given key or, for the AUTO_INCREMENT
//      column only, LAST_INSERT_ID(), and read back;
//   8. the shape again and the settings again, still under the lock; then ROLLBACK. Nothing is
//      read after it: what changes once the lock is let go is the apply's to find, and it does
//      (ruling J1).
// The values the reviewer sees are the values MySQL produced in this transaction: a
// rounded DECIMAL, a CHAR without its trailing spaces, a normalised JSON, the time an ON
// UPDATE CURRENT_TIMESTAMP column took. Apply writes exactly those texts.
//
// Every statement is an `Sql` made in sql.rs and sent through `send` (audit M3-11).

use super::catalog::{self, Filled, Support, TableShape, judge, read_table, shape_difference, support};
use super::conn::{self, text_rows};
use super::engine::MySqlEngine;
use super::sql::{self, Part, send, table_label};
use super::wire::{Access, Budgets, Conn, OverBudget, WireError};
use crate::engine::{Operations, PreviewOptions, ProposalInput};
use crate::model::{Action, Cell, Change, ChangeColumn, Key, Operation, OrderedMap, RowImages, Status, TableName, key_text};
use crate::refusal::{Refusal, json_string};
use crate::util::{now_iso, uuid_v4};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::Duration;

/// The shape a MySQL change's record keeps: the table as reviewed, and the token of the mark
/// chopmark.applied held then (marker.rs). A record that names no token (made before the
/// mark existed) never lets recovery read "no marker row" as "not applied".
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RecordShape {
    pub table: TableShape,
    #[serde(default)]
    pub marker_token: Option<String>,
}

impl RecordShape {
    pub fn from_record(shape: &crate::model::Shape) -> Result<RecordShape, String> {
        let mut record: RecordShape = serde_json::from_str(shape.text()).map_err(|e| e.to_string())?;
        // Worked out from the shape, never kept (ruling H1).
        record.table = record.table.with_index_sources();
        Ok(record)
    }
}

/// A change as this build's statements and images take it (ruling H1): a record made by an
/// earlier build kept whole-row images that hold the table's virtual generated columns; here
/// they are taken out of its columns and of every image (before, after, the attempt's read-back,
/// the applied rows), as they were read in the table's order. The record on disk is not changed;
/// a change with no such column is given back as it is.
pub fn without_virtual(change: &Change) -> std::borrow::Cow<'_, Change> {
    let Ok(shape) = RecordShape::from_record(&change.shape) else { return std::borrow::Cow::Borrowed(change) };
    let virtuals: std::collections::HashSet<&str> = shape.table.columns.iter().filter(|c| c.virtual_generated()).map(|c| c.name.as_str()).collect();
    if !change.columns.iter().any(|c| virtuals.contains(c.name.as_str())) {
        return std::borrow::Cow::Borrowed(change);
    }
    let keep: Vec<usize> = change.columns.iter().enumerate().filter(|(_, c)| !virtuals.contains(c.name.as_str())).map(|(i, _)| i).collect();
    let pick = |cells: &Vec<Cell>| -> Vec<Cell> { if cells.is_empty() { Vec::new() } else { keep.iter().map(|i| cells.get(*i).cloned().flatten()).collect() } };
    let mut out = change.clone();
    out.columns = keep.iter().map(|i| change.columns[*i].clone()).collect();
    for row in &mut out.rows {
        row.before = pick(&row.before);
        row.after = pick(&row.after);
        row.asked.0.retain(|(k, _)| !virtuals.contains(k.as_str()));
        row.filled.0.retain(|(k, _)| !virtuals.contains(k.as_str()));
    }
    if let Some(rows) = out.attempt.as_mut().and_then(|a| a.read_back.as_mut()) {
        for r in rows.iter_mut() {
            *r = pick(r);
        }
    }
    if let Some(rows) = out.applied_rows.as_mut() {
        for r in rows.iter_mut() {
            *r = pick(r);
        }
    }
    std::borrow::Cow::Owned(out)
}

/// Why apply does not write a change whose record an earlier build made with virtual generated
/// columns in its row images (ruling H1).
pub const EARLIER_IMAGES: &str = "This change was reviewed by an earlier build of Chopmark, whose row images hold the table's virtual generated columns. This build never reads such a column, so it cannot check the rows against those images. Nothing was written. Ask the agent to propose the change again";

/// The refusal of a preview that reached its time limit (ruling H4): what was seen, never more.
fn time_limit_refusal(limit_ms: u64, cut: bool, killed: &super::wire::Killed) -> String {
    use super::wire::Killed;
    let said = super::wire::time_limit_said(limit_ms);
    let when = if cut { " while MySQL was still working on one of its statements" } else { "" };
    let ended = match killed {
        // Audit M8-6: MySQL accepted the KILL; the thread may still be finishing its row.
        Killed::Done => "sent KILL CONNECTION for its session, which MySQL accepted".to_string(),
        Killed::Gone | Killed::Restarted => "found its session gone".to_string(),
        Killed::NotSent(k) | Killed::NotConfirmed(k) => format!("sent KILL CONNECTION for its session, which got no OK yet ({k}); it sends it again while MySQL lists the session"),
    };
    format!(
        "The preview reached its time limit of {said} (writeTimeoutMs){when}. Chopmark sent no further statement, closed the connection and {ended}; MySQL rolls back what the preview wrote. Nothing was proposed. Ask for a smaller change, or raise writeTimeoutMs."
    )
}

/// What a refusal of an insert preview that took AUTO_INCREMENT numbers adds.
pub const NUMBERS_NOTE: &str = "Numbers may have been taken from the table's AUTO_INCREMENT counter for this preview, as any rolled-back insert in MySQL takes them; nothing was written to a table.";

/// How long past its limits Chopmark waits for one reply.
pub fn reply_deadline(ms: u64) -> Duration {
    Duration::from_millis(ms) + Duration::from_secs(5)
}

pub(super) enum Step {
    Refused(Refusal),
    Db(WireError),
}

impl From<Refusal> for Step {
    fn from(r: Refusal) -> Step {
        Step::Refused(r)
    }
}

impl From<WireError> for Step {
    fn from(e: WireError) -> Step {
        Step::Db(e)
    }
}

fn refuse(message: String) -> Step {
    Step::Refused(Refusal(message))
}

// ---- rows, read and written by key (shared with apply) -----------------------------------

/// Every column Chopmark's statements name, invisible ones included, in the table's order: every
/// column but the virtual generated ones (ruling H1: MySQL computes those on every read, so no
/// statement of the write path names one, and no row image holds one).
pub fn column_names(info: &TableShape) -> Vec<&str> {
    info.columns.iter().filter(|c| !c.virtual_generated()).map(|c| c.name.as_str()).collect()
}

/// The parts that find a row by its key, each value in its column's collation (so the index
/// is used and one record is locked; plan 6.2 row 17).
pub fn key_parts<'a>(info: &'a TableShape, key: &'a Key) -> Vec<Part<'a>> {
    info.primary_key.iter().map(|pk| (pk.as_str(), key.get(pk).map(String::as_str), info.column(pk).and_then(|c| c.collation.as_deref()))).collect()
}

/// The key cells of a row, in primary-key order.
pub fn key_from_row(info: &TableShape, row: &[Cell]) -> Key {
    // A row's cells are in `column_names` order (ruling H1: no virtual generated column).
    let names = column_names(info);
    OrderedMap(info.primary_key.iter().map(|pk| (pk.clone(), names.iter().position(|n| n == pk).and_then(|i| row.get(i).cloned().flatten()).unwrap_or_default())).collect())
}

/// A row's cells as text: MySQL's own text of every validated type is UTF-8.
pub fn cells_of(row: &[Option<Vec<u8>>]) -> Result<Vec<Cell>, WireError> {
    row.iter()
        .map(|c| match c {
            None => Ok(None),
            Some(b) => String::from_utf8(b.clone()).map(Some).map_err(|_| WireError::Refused("MySQL sent a value that is not UTF-8 text in a row Chopmark reads.".into())),
        })
        .collect()
}

/// Reads the row with this key: at most one row, whose key reads back byte for byte as
/// given, or none. `lock`: FOR UPDATE. `budget`: the most the row may hold.
pub async fn read_row(conn: &mut Conn, info: &TableShape, key: &Key, lock: bool, budget: u64) -> Result<Option<Vec<Cell>>, WireError> {
    let statement = sql::select_row(&info.schema, &info.name, &column_names(info), &key_parts(info, key), lock);
    read_row_by(conn, info, key, statement, budget).await
}

/// As `read_row`, with FOR SHARE (audit M4-1, M4-4).
pub async fn read_row_shared(conn: &mut Conn, info: &TableShape, key: &Key, budget: u64) -> Result<Option<Vec<Cell>>, WireError> {
    let statement = sql::select_row_shared(&info.schema, &info.name, &column_names(info), &key_parts(info, key));
    read_row_by(conn, info, key, statement, budget).await
}

async fn read_row_by(conn: &mut Conn, info: &TableShape, key: &Key, statement: sql::Sql, budget: u64) -> Result<Option<Vec<Cell>>, WireError> {
    conn.set_budgets(Budgets { max_packet: conn::MAX_MESSAGE, max_rows: 2, max_row_bytes: budget, max_result_bytes: budget.saturating_mul(2).saturating_add(64 * 1024), over: OverBudget::Stop, ..Budgets::default() });
    let rs = send::select(conn, &statement).await;
    conn.set_budgets(Budgets { max_packet: conn::MAX_MESSAGE, ..Budgets::default() });
    let rs = rs?;
    let mut found = Vec::new();
    for row in &rs.rows {
        let cells = cells_of(row)?;
        if key_text(&info.primary_key, &key_from_row(info, &cells)) == key_text(&info.primary_key, key) {
            found.push(cells);
        }
    }
    Ok(found.into_iter().next())
}

/// Reads the rows with these keys in one statement with no lock (recovery, ruling R3-4): each
/// key's row, or None. `budget`: the most one row may hold.
pub async fn read_rows_once(conn: &mut Conn, info: &TableShape, keys: &[&Key], budget: u64) -> Result<Vec<Option<Vec<Cell>>>, WireError> {
    let parts: Vec<Vec<Part>> = keys.iter().map(|k| key_parts(info, k)).collect();
    let statement = sql::select_rows(&info.schema, &info.name, &column_names(info), &parts);
    let n = keys.len() as u64;
    conn.set_budgets(Budgets {
        max_packet: conn::MAX_MESSAGE,
        max_rows: n.saturating_mul(2).saturating_add(1),
        max_row_bytes: budget,
        max_result_bytes: budget.saturating_mul(n.saturating_mul(2)).saturating_add(64 * 1024),
        over: OverBudget::Stop,
        ..Budgets::default()
    });
    let rs = send::select(conn, &statement).await;
    conn.set_budgets(Budgets { max_packet: conn::MAX_MESSAGE, ..Budgets::default() });
    let rs = rs?;
    let mut found: Vec<Vec<Cell>> = Vec::new();
    for row in &rs.rows {
        found.push(cells_of(row)?);
    }
    Ok(keys
        .iter()
        .map(|k| {
            let want = key_text(&info.primary_key, k);
            found.iter().find(|cells| key_text(&info.primary_key, &key_from_row(info, cells)) == want).cloned()
        })
        .collect())
}

/// The fixed settings must still hold.
pub async fn settings_hold(conn: &mut Conn, lock_timeout_ms: u64) -> Result<Option<String>, WireError> {
    let read = send::rows(conn, &sql::session_check()).await?;
    let row = read.into_iter().next().unwrap_or_default();
    if row.is_empty() {
        return Ok(Some("MySQL gave no answer to the check of its session settings".into()));
    }
    Ok(super::settings::difference(&row[1..], super::settings::lock_seconds(lock_timeout_ms)))
}

/// The touch: a statement that opens the table, taking its metadata lock for the
/// transaction, and reads no row. For an update, the table's lock is the one a write takes
/// (SHARED_WRITE, by FOR UPDATE, which locks no row here since none is read): a transaction
/// holding only SHARED_READ would need it later, and a waiting ALTER TABLE makes that wait a
/// deadlock (MySQL then ends the preview or apply). The writer holds UPDATE on a table only
/// where updates were granted, so an insert's touch takes SHARED_READ, and a DDL statement
/// waiting at the same moment can end an insert's preview or apply instead (never with a
/// wrong outcome). The other tables (key partners) are only read.
pub async fn touch(conn: &mut Conn, target: &(String, String), partners: &[(String, String)], for_update: bool) -> Result<(), WireError> {
    send::select(conn, &sql::touch(&target.0, &target.1, for_update)).await?;
    for (schema, name) in partners {
        send::select(conn, &sql::touch(schema, name, false)).await?;
    }
    Ok(())
}

/// The database a new connection reaches, before any transaction: it must be the one
/// Chopmark was set up for (or a change was reviewed on), and take writes. The database name
/// and the server uuid only; the installation id is read once the marker tables passed their
/// check, inside the transaction.
pub async fn precheck(conn: &mut Conn, engine: &MySqlEngine, stored: &crate::model::DatabaseIdentity) -> Result<Option<(String, bool)>, WireError> {
    let identity = catalog::read_identity(conn).await?;
    if let Some(why) = identity.refusal() {
        return Ok(Some((why, false)));
    }
    let mut now = engine.identity_now(&identity);
    now.installation_id = stored.installation_id.clone();
    Ok(catalog::identity_difference(stored, &now).map(|d| (format!("{} ({d})", now.label), true)))
}

// ---- the table the agent names ---------------------------------------------------------

/// Finds the table among those Chopmark was given: as describe shows it, as database and
/// name joined, or by its name alone when only one table has it. Agent text is compared,
/// never placed in SQL.
pub fn resolve_table<'a>(tables: &'a [crate::config::TableSettings], requested: &serde_json::Value) -> Result<&'a crate::config::TableSettings, Refusal> {
    let serde_json::Value::String(requested) = requested else { return Err(Refusal("Name the table as \"database.table\".".into())) };
    if requested.is_empty() {
        return Err(Refusal("Name the table as \"database.table\".".into()));
    }
    let mut found: Vec<&crate::config::TableSettings> = Vec::new();
    for t in tables {
        if (table_label(&t.schema, &t.name) == *requested || format!("{}.{}", t.schema, t.name) == *requested) && !found.iter().any(|f| f.schema == t.schema && f.name == t.name) {
            found.push(t);
        }
    }
    match found.len() {
        1 => return Ok(found[0]),
        0 => {}
        _ => {
            let names: Vec<String> = found.iter().map(|t| table_label(&t.schema, &t.name)).collect();
            return Err(Refusal(format!(
                "{} names more than one table given to Chopmark: {}. Chopmark will not guess which one is meant; name it exactly as describe shows it.",
                json_string(requested),
                names.join(" and ")
            )));
        }
    }
    let by_name: Vec<&crate::config::TableSettings> = tables.iter().filter(|t| t.name == *requested || super::sql::shown_name(&t.name) == *requested).collect();
    match by_name.len() {
        1 => Ok(by_name[0]),
        0 => Err(Refusal(format!("Table {} was not given to Chopmark. Use describe to see the tables it was given.", json_string(requested)))),
        _ => Err(Refusal(format!("More than one table given to Chopmark is named {}; name it as \"database.table\".", json_string(requested)))),
    }
}

/// The columns of a table by their exact name and by how describe shows them, built once per
/// table (ruling G2, audit M7-54): each name an operation gives is looked up, not searched for.
/// Where two columns share a name or a shown name, the first in the table's order is kept, as
/// a search in that order finds it.
pub struct Names<'a> {
    exact: HashMap<&'a str, &'a str>,
    shown: HashMap<String, &'a str>,
}

impl<'a> Names<'a> {
    pub fn of(info: &'a TableShape) -> Names<'a> {
        let mut exact = HashMap::with_capacity(info.columns.len());
        let mut shown = HashMap::with_capacity(info.columns.len());
        for c in &info.columns {
            exact.entry(c.name.as_str()).or_insert(c.name.as_str());
            shown.entry(super::sql::shown_name(&c.name)).or_insert(c.name.as_str());
        }
        Names { exact, shown }
    }

    /// The column an operation names: its exact name, or as describe shows it.
    fn resolve(&self, text: &str) -> Result<Option<&'a str>, String> {
        let exact = self.exact.get(text).copied();
        let shown = self.shown.get(text).copied();
        match (exact, shown) {
            (Some(e), Some(s)) if e != s => Err(format!(
                "{} is the name of the column {} and how Chopmark shows the column {}; Chopmark will not guess which one is meant",
                json_string(text),
                super::sql::shown_name(e),
                super::sql::shown_name(s)
            )),
            (Some(e), _) => Ok(Some(e)),
            (None, Some(s)) => Ok(Some(s)),
            (None, None) => Ok(None),
        }
    }
}

/// The most values one change names on MySQL, counted over all its operations: key values, set
/// values, inserted values (ruling G2). More is refused before any work on the list.
pub const MAX_VALUES: usize = 20_000;

/// The values a proposal's operations name, counted from the agent's arguments as they came
/// (each operation's key, set, insert and delete maps by their length), before anything else
/// reads them (ruling G2); None when the operations are not a list (parse_input says why).
pub fn values_named(operations: Option<&serde_json::Value>) -> Option<usize> {
    let ops = operations?.as_array()?;
    Some(ops.iter().map(|op| ["key", "set", "insert", "delete"].iter().map(|k| op.get(*k).and_then(serde_json::Value::as_object).map_or(0, serde_json::Map::len)).sum::<usize>()).sum())
}

/// The refusal of a change that names more than MAX_VALUES values (ruling G2).
pub fn too_many_values(n: usize) -> String {
    format!(
        "This change names {} values over its operations (key values, set values and inserted values counted together), and on MySQL one change names at most 20,000. Nothing was proposed. Send smaller changes, each of at most 20,000 values.",
        n
    )
}

/// Each operation names at most as many columns as its table has, in its key, its set and its
/// insert (ruling F3); checked before any name is looked up.
fn count_names(info: &TableShape, operations: &[Operation]) -> Result<(), Step> {
    let label = table_label(&info.schema, &info.name);
    let has = info.columns.len();
    for (i, op) in operations.iter().enumerate() {
        let n = i + 1;
        for (part, len) in [("key", op.key.0.len()), ("set", op.set.0.len()), ("insert", op.insert.as_ref().map_or(0, |m| m.0.len())), ("delete", op.delete.as_ref().map_or(0, |m| m.0.len()))] {
            if len > has {
                return Err(refuse(format!(
                    "Operation {n} names {len} columns in its \"{part}\", and {label} has {has} columns: an operation names each column at most once. Nothing was proposed."
                )));
            }
        }
    }
    Ok(())
}

fn normalise_names(info: &TableShape, operations: &[Operation]) -> Result<Vec<Operation>, Step> {
    let names = Names::of(info);
    let rename = |n: usize, map: &OrderedMap<Cell>| -> Result<OrderedMap<Cell>, Step> {
        let mut out: Vec<(String, Cell)> = Vec::with_capacity(map.0.len());
        // Audit M7-54: the names already taken, in a set, so the check is linear.
        let mut taken: std::collections::HashSet<String> = std::collections::HashSet::with_capacity(map.0.len());
        for (k, v) in &map.0 {
            let name = names.resolve(k).map_err(|why| refuse(format!("Operation {n}: {why}.")))?.map(str::to_string).unwrap_or_else(|| k.clone());
            if !taken.insert(name.clone()) {
                return Err(refuse(format!("Operation {n} names the column {} twice.", super::sql::shown_name(&name))));
            }
            out.push((name, v.clone()));
        }
        Ok(OrderedMap(out))
    };
    let rename_key = |n: usize, map: &Key| -> Result<Key, Step> {
        let cells: OrderedMap<Cell> = OrderedMap(map.0.iter().map(|(k, v)| (k.clone(), Some(v.clone()))).collect());
        Ok(OrderedMap(rename(n, &cells)?.0.into_iter().map(|(k, v)| (k, v.unwrap_or_default())).collect()))
    };
    let mut out = Vec::new();
    for (i, op) in operations.iter().enumerate() {
        let n = i + 1;
        out.push(Operation {
            key: rename_key(n, &op.key)?,
            set: rename(n, &op.set)?,
            insert: op.insert.as_ref().map(|m| rename(n, m)).transpose()?,
            delete: op.delete.as_ref().map(|k| rename_key(n, k)).transpose()?,
        });
    }
    Ok(out)
}

/// Why the table does not take the action, as a refusal.
pub fn unsupported(label: &str, action: Action, reasons: &[String]) -> String {
    match action {
        Action::Update => format!("Table {label} is not supported: {}.", reasons.join("; ")),
        Action::Insert => format!("Rows cannot be inserted into {label}: {}. Nothing was proposed.", reasons.join("; ")),
        Action::Delete => format!("Rows cannot be deleted from {label}: {} Nothing was proposed.", reasons.join("; ")),
    }
}

/// Why the writer may not take an action init did not grant it, or None.
pub fn not_granted(settings: &crate::config::TableSettings, action: Action) -> Option<String> {
    if settings.granted().contains(&action) {
        return None;
    }
    let label = table_label(&settings.schema, &settings.name);
    let verb = match action {
        Action::Update => format!("update {label}"),
        Action::Insert => format!("insert into {label}"),
        Action::Delete => format!("delete from {label}"),
    };
    Some(format!(
        "init did not grant Chopmark's writer role {} on {label} (the table did not support it when init ran, or --actions left it out), so it may not {verb}. To grant it, run chopmark init --replace (with the same --dir)",
        action.privilege()
    ))
}

// ---- the preview -------------------------------------------------------------------------

pub async fn preview(
    engine: &MySqlEngine,
    permit: Option<tokio::sync::OwnedSemaphorePermit>,
    input: ProposalInput,
    options: PreviewOptions,
    numbers: &(dyn Fn(u64) -> Result<(), String> + Sync),
) -> Result<Change, Refusal> {
    let Operations::Rows(operations) = input.operations;
    // Ruling G2, for every way a change is made (propose counts it before parsing; an undo is
    // made from its record): at most MAX_VALUES values.
    let values: usize = operations.iter().map(|op| op.key.0.len() + op.set.0.len() + op.insert.as_ref().map_or(0, |m| m.0.len()) + op.delete.as_ref().map_or(0, |m| m.0.len())).sum();
    if values > MAX_VALUES {
        return Err(Refusal(too_many_values(values)));
    }
    let settings = match &options.table {
        Some((schema, name)) => engine
            .tables
            .iter()
            .find(|t| t.schema == *schema && t.name == *name)
            .ok_or_else(|| Refusal(format!("Table {} is no longer given to Chopmark.", json_string(&table_label(schema, name)))))?,
        None => resolve_table(&engine.tables, &input.object)?,
    };
    let label = table_label(&settings.schema, &settings.name);
    // Tonight no delete is possible on MySQL (plan 6.1): said before anything connects.
    if input.action == Action::Delete {
        return Err(Refusal(unsupported(&label, Action::Delete, &[catalog::DELETES.to_string()])));
    }
    let limits = &engine.limits;
    // Ruling H4: one time limit for the whole preview, from before it connects.
    let time_limit = super::wire::TimeLimit::after(std::time::Instant::now(), limits.write_timeout_ms);
    let mut conn = conn::open(&engine.writer, limits.lock_timeout_ms, reply_deadline(limits.statement_timeout_ms.max(limits.lock_timeout_ms)))
        .await
        .map_err(|e| Refusal(format!("Chopmark could not connect to MySQL to preview the change: {e}.")))?;
    conn.set_time_limit(time_limit);
    let guard = super::wire::CancelGuard::new(Some(conn.cancel_key()), permit, engine.writer_control.clone());
    let mut took = false;
    let mut input = crate::engine::rows::PreviewInput { table: input.object, reason: input.reason, action: input.action, operations };
    let result = preview_in(&mut conn, engine, settings, &mut input, &options, numbers, &mut took).await;
    // Ruling H4: past the time limit nothing more is sent, not even ROLLBACK: the session is
    // ended with KILL CONNECTION, sent again while MySQL lists the thread, and the preview is
    // refused. A preview that ends within it keeps nothing either: ROLLBACK, or the connection
    // closed, which rolls back.
    if conn.time_limit_passed() {
        let cut = !conn.is_open();
        conn.destroy();
        let killed = guard.cancel().await;
        let said = time_limit_refusal(limits.write_timeout_ms, cut, &killed);
        return Err(Refusal(if took { format!("{said} {NUMBERS_NOTE}") } else { said }));
    }
    let ended_cleanly = match conn.in_transaction() {
        Some(false) if conn.is_open() => true,
        _ if conn.is_open() => matches!(conn.rollback().await, super::wire::TxOutcome::NotCommitted(_)) && conn.is_open(),
        _ => false,
    };
    if ended_cleanly {
        conn.close().await;
        guard.done();
    } else {
        conn.destroy();
        guard.cancel().await;
    }
    result.map_err(|e| {
        let Refusal(said) = match e {
            Step::Refused(r) => r,
            Step::Db(e) if e.code() == Some(1205) => Refusal("The target rows are locked by another session. Try again shortly.".into()),
            Step::Db(e) if e.code() == Some(3572) => Refusal("The target rows are locked by another session. Try again shortly.".into()),
            Step::Db(e) if e.code() == Some(1213) => Refusal("The target rows changed while the preview ran (MySQL ended a deadlock). Try again.".into()),
            Step::Db(WireError::Server(e)) => Refusal(format!("The preview failed: {}", e.message)),
            Step::Db(e) => Refusal(format!("The preview failed: {e}")),
        };
        Refusal(if took { format!("{said} {NUMBERS_NOTE}") } else { said })
    })
}

#[allow(clippy::too_many_arguments)]
async fn preview_in(
    conn: &mut Conn,
    engine: &MySqlEngine,
    settings: &crate::config::TableSettings,
    input: &mut crate::engine::rows::PreviewInput,
    options: &PreviewOptions,
    numbers: &(dyn Fn(u64) -> Result<(), String> + Sync),
    took: &mut bool,
) -> Result<Change, Step> {
    let limits = &engine.limits;
    let label = table_label(&settings.schema, &settings.name);
    conn.set_budgets(conn::catalog_budgets(limits.catalog_max_bytes));
    // 1. The partners, read before the transaction.
    let first = read_table(conn, &settings.schema, &settings.name).await.map_err(|e| refuse(format!("Chopmark could not read the catalogs: {}.", conn::catalog_said(&e, limits.catalog_max_bytes))))?;
    let partners = first.as_ref().map(|t| t.partners(&engine.chosen)).unwrap_or_default();
    // Ruling H4: on a table with expressions of its owner, one preview or apply at a time in the
    // installation, before the transaction; waited for up to the lock time limit.
    let turn = first.as_ref().is_some_and(|t| t.has_owner_expressions());
    if turn && let Err(no) = super::apply::take_turn(conn, engine).await {
        if let super::apply::NoTurn::Failed(e) = no {
            return Err(Step::Db(e));
        }
        return Err(refuse(format!("{}. Nothing was proposed.", super::apply::no_turn(&no, false))));
    }
    match precheck(conn, engine, &engine.database).await? {
        Some((why, false)) => return Err(refuse(format!("Chopmark will not preview a change here: {why}. Nothing was proposed."))),
        Some((reached, true)) => {
            return Err(refuse(format!("The preview reached {reached}, which is not the database Chopmark was set up for ({}). Nothing was proposed.", engine.database.label)));
        }
        None => {}
    }
    // 2 and 3. The transaction, and the touch as its first statement.
    send::execute(conn, &sql::read_committed()).await?;
    conn.start_transaction(Access::ReadWrite).await?;
    if first.is_some() {
        // The write lock only where the writer may update the table; elsewhere the preview is
        // refused below anyway, and a plain touch is all the writer's grants allow.
        let writable = input.action == Action::Update && settings.granted().contains(&Action::Update);
        touch(conn, &(settings.schema.clone(), settings.name.clone()), &partners, writable).await?;
    }
    // 4. The server and the database.
    let identity = catalog::read_identity(conn).await?;
    if let Some(why) = identity.refusal() {
        return Err(refuse(format!("Chopmark will not preview a change here: {why}. Nothing was proposed.")));
    }
    let marker = super::marker::check(conn).await?;
    if !marker.is_empty() {
        return Err(refuse(format!("Chopmark will not read its marker tables: {}. Nothing was proposed.", super::marker::sentence(&marker))));
    }
    let mut database = engine.identity_now(&identity);
    database.installation_id = catalog::read_installation_id(conn).await?;
    if let Some(difference) = catalog::identity_difference(&engine.database, &database) {
        return Err(refuse(format!(
            "The preview reached {}, which is not the database Chopmark was set up for ({}): {difference}. Nothing was proposed.",
            database.label, engine.database.label
        )));
    }
    // The mark init put in chopmark.applied, whose token the record keeps (marker.rs, M2-2).
    let installation = database.installation_id.clone().unwrap_or_default();
    let marker_token = match super::marker::read_mark(conn, &engine.lock_secret, &installation, false).await? {
        super::marker::Mark::Sealed(token) => token,
        other => {
            let why = super::marker::untrusted(&other).unwrap_or_default();
            return Err(refuse(format!("Chopmark will not preview a change here: {why}. {}. Nothing was proposed.", super::marker::REMARK)));
        }
    };
    // 5. What the writer can reach.
    let reach = super::grants::check(conn, &engine.writer_expected).await?;
    if !reach.problems.is_empty() {
        return Err(refuse(format!("{}. Nothing was proposed.", super::grants::sentence(&engine.roles.writer, &reach.problems))));
    }
    // 6. The shape, under the lock, and support.
    let action = input.action;
    let info = read_table(conn, &settings.schema, &settings.name).await?;
    let support = support(info.as_ref(), &engine.chosen, &engine.own_definers());
    let info = match info {
        Some(info) if support.possible(action) => info,
        _ => return Err(refuse(unsupported(&label, action, &support.reasons_for(action)))),
    };
    if let Some(why) = not_granted(settings, action) {
        return Err(refuse(format!("{why}. Nothing was proposed.")));
    }
    if info.has_owner_expressions() && !turn {
        return Err(refuse(format!("The table {label} changed as the preview began (it has expressions of its owner now). Nothing was proposed; try again.")));
    }
    if info.partners(&engine.chosen) != partners {
        return Err(refuse(format!("A foreign key of {label} changed as the preview began. Nothing was proposed; try again.")));
    }
    if let Some(expected) = &options.expected_shape {
        let expected = RecordShape::from_record(expected).map_err(|e| refuse(format!("The applied change's record holds a table shape Chopmark cannot read ({e}). Nothing was proposed.")))?;
        if let Some(difference) = shape_difference(&expected.table, &info) {
            return Err(refuse(format!("Stale: the table changed since the change was applied: {difference}.")));
        }
    }
    count_names(&info, &input.operations)?;
    if !options.exact_names {
        input.operations = normalise_names(&info, &input.operations)?;
    }
    if let Some(why) = settings_hold(conn, limits.lock_timeout_ms).await? {
        return Err(refuse(format!("Chopmark refused the preview: {why}.")));
    }

    // 7. The rows.
    let rows = match action {
        Action::Update => preview_update(conn, engine, &info, &support, input, options, turn).await?,
        Action::Insert => preview_insert(conn, engine, &info, &support, input, numbers, took, turn).await?,
        Action::Delete => return Err(refuse(unsupported(&label, Action::Delete, &[catalog::DELETES.to_string()]))),
    };

    // 8. The shape and the settings again, after the last statement and still under the lock, so
    // they hold for the whole preview; then the rollback. The shape is not read after it (ruling
    // J1): by then the lock is gone, an ALTER TABLE that waited for it may run, and a change made
    // after the preview is the apply's to find (it compares the shape under its own lock and
    // ends stale), not a reason to refuse a preview that ran under the lock.
    conn.set_budgets(conn::catalog_budgets(limits.catalog_max_bytes));
    let ran = read_table(conn, &settings.schema, &settings.name).await?;
    if let Some(difference) = ran.as_ref().map_or(Some("the table was dropped".to_string()), |ran| shape_difference(&info, ran)) {
        return Err(refuse(format!("The table changed while the preview ran: {difference}. Nothing was proposed; try again.")));
    }
    if let Some(why) = settings_hold(conn, limits.lock_timeout_ms).await? {
        return Err(refuse(format!("Chopmark refused the preview: {why}.")));
    }
    match conn.rollback().await {
        super::wire::TxOutcome::NotCommitted(_) => {}
        other => return Err(refuse(format!("The preview's transaction did not end plainly ({other:?}). Nothing was proposed."))),
    }
    if !conn.is_open() {
        return Err(refuse("The preview's connection closed as its transaction ended. Nothing was proposed; try again.".into()));
    }

    let images: Vec<[&Vec<Cell>; 2]> = rows.iter().map(|r| [&r.before, &r.after]).collect();
    let image_bytes = crate::canonical::canonical_json(&serde_json::to_value(&images).expect("cells serialise")).len() as u64;
    if image_bytes > limits.max_image_bytes {
        return Err(refuse(format!(
            "The before and after images of this change are {image_bytes} bytes, more than the limit of {}. Split the change.",
            limits.max_image_bytes
        )));
    }
    let now = now_iso();
    let record_shape = RecordShape { table: info.clone(), marker_token: Some(marker_token) };
    let shape = crate::model::Shape::of(&record_shape).map_err(|e| refuse(format!("Chopmark could not record the table's shape: {e}.")))?;
    Ok(Change {
        format: 1,
        engine: Some(crate::engine::MYSQL.into()),
        id: uuid_v4(),
        kind: options.kind.to_string(),
        undo_of: options.undo_of.clone(),
        created_at: now.clone(),
        updated_at: now,
        database,
        table: TableName { schema: info.schema.clone(), name: info.name.clone() },
        reason: input.reason.trim().to_string(),
        shape,
        // The row images' columns: every column but the virtual generated ones (ruling H1).
        columns: info.columns.iter().filter(|c| !c.virtual_generated()).map(|c| ChangeColumn { name: c.name.clone(), type_name: c.column_type.clone() }).collect(),
        primary_key: info.primary_key.clone(),
        action: Some(action),
        undo_note: None,
        undo_summary: None,
        utc_times: None,
        earlier_automatic_columns: Vec::new(),
        earlier_acknowledged_triggers: Vec::new(),
        earlier_accept_unseen_effects: false,
        operations: std::mem::take(&mut input.operations),
        rows,
        documents: None,
        digest: String::new(),
        status: Status::Pending,
        status_reason: None,
        history: Vec::new(),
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
    })
}

/// Each column's place in the table by its exact name, the first where two share one, as
/// `TableShape::column_index` finds it; made once per preview (ruling G2).
fn column_map(info: &TableShape) -> HashMap<&str, usize> {
    let mut at = HashMap::with_capacity(info.columns.len());
    for (i, c) in info.columns.iter().enumerate() {
        at.entry(c.name.as_str()).or_insert(i);
    }
    at
}

/// Checks that each key names every primary key column and nothing else, and that no two
/// operations name the same row.
fn check_keys(info: &TableShape, keys: &[&Key]) -> Result<(), Step> {
    let label = table_label(&info.schema, &info.name);
    let mut seen = std::collections::HashSet::new();
    for (i, key) in keys.iter().enumerate() {
        let n = i + 1;
        for column in key.keys() {
            if !info.is_primary_key(column) {
                return Err(refuse(format!(
                    "Operation {n}: {} is not a primary key column of {label}. The primary key is ({}).",
                    json_string(column),
                    info.primary_key.join(", ")
                )));
            }
        }
        for pk in &info.primary_key {
            if !key.contains_key(pk) {
                return Err(refuse(format!("Operation {n}: the key must give every primary key column of {label}: ({}).", info.primary_key.join(", "))));
            }
        }
        let k = key_text(&info.primary_key, key);
        if !seen.insert(k.clone()) {
            return Err(refuse(format!("Two operations name the same row (primary key {k}). Give one operation per row.")));
        }
    }
    Ok(())
}

/// What a statement the preview runs for the agent's values may answer: MySQL's refusal is
/// the agent's to read (A28); a lock wait is said as one; a broken conversation stops.
fn refused_in_preview(e: WireError) -> Step {
    match e {
        WireError::Server(s) if !matches!(s.code, 1205 | 1213 | 3572) && !s.ends_connection() => {
            refuse(format!("The database refused the change in the preview: {}", s.message))
        }
        other => Step::Db(other),
    }
}

async fn preview_update(
    conn: &mut Conn,
    engine: &MySqlEngine,
    info: &TableShape,
    support: &Support,
    input: &crate::engine::rows::PreviewInput,
    options: &PreviewOptions,
    turn: bool,
) -> Result<Vec<RowImages>, Step> {
    let label = table_label(&info.schema, &info.name);
    let pk = &info.primary_key;
    check_keys(info, &input.operations.iter().map(|op| &op.key).collect::<Vec<_>>())?;
    // Names are checked against the whole table (a virtual generated column is refused as one);
    // rows are read, and images kept, without the virtual generated columns (ruling H1).
    let full = info;
    let stored = full.stored();
    let info = &stored;
    let named = column_map(full);
    // Each name looked up in maps made once (ruling G2), finding what a search in order finds.
    let at = column_map(info);
    let mut locked: HashMap<&str, &str> = HashMap::with_capacity(support.locked.len());
    for (c, why) in &support.locked {
        locked.entry(c.as_str()).or_insert(why.as_str());
    }
    for (i, op) in input.operations.iter().enumerate() {
        let n = i + 1;
        if op.set.is_empty() {
            return Err(refuse(format!("Operation {n}: \"set\" names no column.")));
        }
        for column in op.set.keys() {
            let Some(c) = named.get(column.as_str()).map(|i| &full.columns[*i]) else {
                return Err(refuse(format!("Operation {n}: {label} has no column {}.", json_string(column))));
            };
            if c.generated() {
                return Err(refuse(format!("Operation {n}: column \"{column}\" is generated by the database and cannot be set.")));
            }
            if let Some(locked) = locked.get(column.as_str()) {
                return Err(refuse(format!("Operation {n}: column \"{column}\" cannot be changed: it is {locked}.")));
            }
        }
    }
    let limit = engine.limits.max_image_bytes;
    // Before-images, each row locked by its key, in key order.
    let mut ordered: Vec<&Operation> = input.operations.iter().collect();
    ordered.sort_by(|a, b| key_order(pk, &a.key, &b.key));
    let mut befores: HashMap<String, Vec<Cell>> = HashMap::new();
    for op in &ordered {
        let k = key_text(pk, &op.key);
        match read_row(conn, info, &op.key, true, limit).await {
            Ok(Some(row)) => {
                befores.insert(k, row);
            }
            Ok(None) => {
                return Err(refuse(format!(
                    "No row of {label} has exactly the primary key text {k}. Give keys as the text MySQL shows for them (read returns it); MySQL would compare another text as equal, but Chopmark changes only the row whose key is exactly the one given."
                )));
            }
            Err(WireError::TooLarge(_)) => return Err(refuse(format!("The before and after images of this change are more than the limit of {limit} bytes. Split the change."))),
            Err(e) => return Err(Step::Db(e)),
        }
    }
    if let Some(expected_before) = &options.expected_before {
        check_expected_before(info, &befores, expected_before)?;
    }
    // The updates, by key, exactly one row each. Ruling K1: holding the turn, the preview looks
    // before each write for an approval waiting for it, and gives it up.
    for (written, op) in ordered.iter().enumerate() {
        if turn && super::apply::approval_waiting(conn, engine).await? {
            return Err(refuse(format!("{}. Nothing was proposed.", super::apply::approval_first(written > 0))));
        }
        let k = key_text(pk, &op.key);
        let set: Vec<Part> = op.set.0.iter().map(|(c, v)| (c.as_str(), v.as_deref(), at.get(c.as_str()).and_then(|i| info.columns[*i].collation.as_deref()))).collect();
        match send::run(conn, &sql::update_row(&info.schema, &info.name, &set, &key_parts(info, &op.key))).await {
            Ok(1) => {}
            Ok(n) => return Err(refuse(format!("The row with primary key {k} matched {n} rows in the preview, not one. Nothing was proposed."))),
            Err(e) => return Err(refused_in_preview(e)),
        }
    }
    if let Some(why) = settings_hold(conn, engine.limits.lock_timeout_ms).await? {
        return Err(refuse(format!("Chopmark refused the preview: {why}.")));
    }
    // After-images, as MySQL produced them, in the agent's order of operations.
    let mut rows = Vec::new();
    for op in &input.operations {
        let k = key_text(pk, &op.key);
        let after = match read_row(conn, info, &op.key, false, limit).await {
            Ok(Some(row)) => row,
            Ok(None) => return Err(refuse(format!("The row with primary key {k} could not be read back after the update."))),
            Err(WireError::TooLarge(_)) => return Err(refuse(format!("The before and after images of this change are more than the limit of {limit} bytes. Split the change."))),
            Err(e) => return Err(Step::Db(e)),
        };
        let before = befores.remove(&k).unwrap_or_default();
        // Audit M2-1: no update whose images differ in a column that is part of an index.
        if let Some(column) = catalog::indexed_change(info, &before, &after) {
            return Err(refuse(format!(
                "The update would change column {} of the row with primary key {k}, which is part of an index. MySQL does not show Chopmark the foreign keys of tables it was not given, and such a key could carry that change into one of them, so Chopmark changes no column that is part of an index in this release. Nothing was proposed.",
                super::sql::shown_name(column)
            )));
        }
        rows.push(RowImages { key: op.key.clone(), after_key: key_from_row(info, &after), asked: op.set.clone(), before, after, filled: OrderedMap::default() });
    }
    rows.sort_by(|a, b| key_order(pk, &a.key, &b.key));
    Ok(rows)
}

/// The order of two keys as the primary key orders them, near enough for a stable order of
/// locks and rows: column by column, as numbers when both texts are numbers, else as text.
pub fn key_order(pk: &[String], a: &Key, b: &Key) -> std::cmp::Ordering {
    for column in pk {
        let (x, y) = (a.get(column).map(String::as_str).unwrap_or(""), b.get(column).map(String::as_str).unwrap_or(""));
        let ordering = match (x.parse::<f64>(), y.parse::<f64>()) {
            (Ok(p), Ok(q)) => p.partial_cmp(&q).unwrap_or(std::cmp::Ordering::Equal).then_with(|| x.cmp(y)),
            _ => x.cmp(y),
        };
        if ordering != std::cmp::Ordering::Equal {
            return ordering;
        }
    }
    std::cmp::Ordering::Equal
}

/// For an undo: the rows must still be exactly as the change left them.
fn check_expected_before(info: &TableShape, by_key: &HashMap<String, Vec<Cell>>, expected_before: &HashMap<String, Vec<Cell>>) -> Result<(), Step> {
    let mut expected: Vec<(&String, &Vec<Cell>)> = expected_before.iter().collect();
    expected.sort();
    for (k, cells) in expected {
        let Some(actual) = by_key.get(k) else {
            return Err(refuse(format!("Stale: the row with primary key {k} no longer exists as it was after the change.")));
        };
        if let Some(i) = (0..cells.len().max(actual.len())).find(|i| cells.get(*i) != actual.get(*i)) {
            let show = |c: Option<&Cell>| match c.cloned().flatten() {
                Some(t) => json_string(&t),
                None => "null".into(),
            };
            let column = info.columns.get(i).map(|c| c.name.clone()).unwrap_or_default();
            return Err(refuse(format!(
                "Stale: the row with primary key {k} changed since the change was applied: column \"{column}\" was {} and is now {}.",
                show(cells.get(i)),
                show(actual.get(i))
            )));
        }
    }
    Ok(())
}

async fn preview_insert(
    conn: &mut Conn,
    engine: &MySqlEngine,
    info: &TableShape,
    support: &Support,
    input: &crate::engine::rows::PreviewInput,
    numbers: &(dyn Fn(u64) -> Result<(), String> + Sync),
    took: &mut bool,
    turn: bool,
) -> Result<Vec<RowImages>, Step> {
    let label = table_label(&info.schema, &info.name);
    let pk = &info.primary_key;
    // As in preview_update: names against the whole table, rows without the virtual columns.
    let full = info;
    let stored = full.stored();
    let info = &stored;
    let named = column_map(full);
    let judged: Vec<catalog::Judged> = info.columns.iter().map(judge).collect();
    let at = column_map(info);
    let mut plans: Vec<(OrderedMap<Cell>, OrderedMap<String>)> = Vec::new();
    let mut counted = 0u64;
    for (i, op) in input.operations.iter().enumerate() {
        let n = i + 1;
        let cells = op.insert.clone().unwrap_or_default();
        // The columns this row gives, in a set: each column of the table asks it once (audit M7-54).
        let given: std::collections::HashSet<&str> = cells.0.iter().map(|(c, _)| c.as_str()).collect();
        for (column, value) in &cells.0 {
            let Some(c) = named.get(column.as_str()).map(|i| &full.columns[*i]) else {
                return Err(refuse(format!("Operation {n}: {label} has no column {}.", json_string(column))));
            };
            if c.generated() {
                return Err(refuse(format!("Operation {n}: column \"{column}\" is generated by the database and cannot be set.")));
            }
            let Some(index) = at.get(column.as_str()).copied() else {
                return Err(refuse(format!("Operation {n}: {label} has no column {}.", json_string(column))));
            };
            if let Err(why) = &judged[index].agent_may_give {
                let left = match &judged[index].when_left_out {
                    Ok(_) => "Leave it out, and the database fills it.".to_string(),
                    Err(no) => format!("It cannot be left out either: {no}. So the agent cannot insert into {label}."),
                };
                return Err(refuse(format!("Operation {n}: column \"{column}\" cannot be given: {why}. {left}")));
            }
            if let Some(why) = support.must_be_null(column)
                && value.is_some()
            {
                return Err(refuse(format!("Operation {n}: column \"{column}\" must be null in an inserted row: it is {why}.")));
            }
        }
        let mut filled = OrderedMap::default();
        for (index, c) in info.columns.iter().enumerate() {
            if given.contains(c.name.as_str()) {
                continue;
            }
            let j = &judged[index];
            if let Some(why) = support.must_be_null(&c.name)
                && j.when_left_out != Ok(Filled::Null)
            {
                return Err(refuse(format!("Operation {n}: column \"{}\" must be given as null: it is {why}, and left out it would take its default.", c.name)));
            }
            match &j.when_left_out {
                Ok(f) => {
                    if *f == Filled::Sequence {
                        counted += 1;
                    } else if info.is_primary_key(&c.name) {
                        // Only an AUTO_INCREMENT column's number can be read back (audit M2-5).
                        return Err(refuse(format!("Operation {n}: column \"{}\" is part of the primary key; give it a value.", c.name)));
                    }
                    filled.0.push((c.name.clone(), f.as_str().to_string()));
                }
                Err(why) if c.default.is_none() && !c.nullable && j.agent_may_give.is_ok() => {
                    return Err(refuse(format!("Operation {n}: column \"{}\" must be given: {why}.", c.name)));
                }
                Err(why) => {
                    let given = match &j.agent_may_give {
                        Ok(()) => "Give it a value.".to_string(),
                        Err(no) => format!("It cannot be given either: {no}. So the agent cannot insert into {label}."),
                    };
                    return Err(refuse(format!("Operation {n}: column \"{}\" cannot be left to the database: {why}. {given}", c.name)));
                }
            }
        }
        plans.push((cells, filled));
    }
    // Audit M2-16: a number the server's init_connect set for the next AUTO_INCREMENT value
    // would be taken instead of the counter's next one, and cannot be unset (settings.rs).
    if counted > 0 {
        let set = send::rows(conn, &sql::insert_id()).await?.into_iter().next().and_then(|r| r.into_iter().next().flatten()).unwrap_or_default();
        if set != "0" {
            return Err(refuse(format!(
                "The session variable insert_id is {} on Chopmark's connection (the server's init_connect sets it, most likely), so MySQL would give the new row that number instead of the next number of the table's AUTO_INCREMENT counter. Chopmark refused the preview; an administrator can take insert_id out of init_connect. Nothing was proposed.",
                json_string(&set)
            )));
        }
    }
    // Counted before any of them runs, whether the preview succeeds or not.
    if counted > 0 {
        numbers(counted).map_err(refuse)?;
        *took = true;
    }
    let limit = engine.limits.max_image_bytes;
    let mut rows = Vec::new();
    // The size of the rows so far, kept as each is added (audit M7-54: summed again for every row,
    // it grew with the square of the rows).
    let mut size: usize = 0;
    for (i, (cells, filled)) in plans.into_iter().enumerate() {
        let n = i + 1;
        // Ruling K1, as for an update: an approval waiting for the turn comes first.
        if turn && super::apply::approval_waiting(conn, engine).await? {
            return Err(refuse(format!("{}. Nothing was proposed.", super::apply::approval_first(i > 0))));
        }
        let mut given: Vec<(usize, &str, Option<&str>)> = cells.0.iter().filter_map(|(c, v)| at.get(c.as_str()).map(|i| (*i, c.as_str(), v.as_deref()))).collect();
        given.sort_by_key(|(i, _, _)| *i);
        let parts: Vec<Part> = given.iter().map(|(i, c, v)| (*c, *v, info.columns[*i].collation.as_deref())).collect();
        let ok = match send::query(conn, &sql::insert_row(&info.schema, &info.name, &parts)).await {
            Ok(super::wire::Reply::Done(ok)) => ok,
            Ok(_) => return Err(refuse("MySQL answered an INSERT with rows. Nothing was proposed.".into())),
            Err(e) => return Err(refused_in_preview(e)),
        };
        if ok.affected_rows != 1 {
            return Err(refuse(format!("Operation {n}: MySQL inserted {} rows, not one. Nothing was proposed.", ok.affected_rows)));
        }
        // The key: the given text, or for the AUTO_INCREMENT column only, the number MySQL
        // says it took (audit M2-5: never LAST_INSERT_ID() for any other column, where it is 0).
        let mut key_cells: Vec<(String, String)> = Vec::new();
        for p in pk {
            let v = match cells.get(p).cloned().flatten() {
                Some(v) => v,
                None if info.column(p).is_some_and(|c| c.auto_increment()) && ok.last_insert_id != 0 => ok.last_insert_id.to_string(),
                None => {
                    return Err(refuse(format!(
                        "Operation {n}: Chopmark cannot tell the primary key of the inserted row, since column {} was not given and does not take its number from AUTO_INCREMENT. Nothing was proposed.",
                        super::sql::shown_name(p)
                    )));
                }
            };
            key_cells.push((p.clone(), v));
        }
        let key: Key = OrderedMap(key_cells);
        // Read back by the key as MySQL finds it: the stored key may read differently from
        // the given one (a CHAR loses its trailing spaces), so it is found in the column's
        // collation and its own text is kept.
        let found = send::select(conn, &sql::select_row(&info.schema, &info.name, &column_names(info), &key_parts(info, &key), false)).await.map_err(refused_in_preview)?;
        let found = text_rows(&found)?;
        let [after] = found.as_slice() else {
            return Err(refuse(format!("Operation {n}: the inserted row could not be read back by its key {}. Nothing was proposed.", key_text(pk, &key))));
        };
        let row_key = key_from_row(info, after);
        size += after.iter().map(|c| c.as_ref().map_or(4, |t| t.len() + 2)).sum::<usize>();
        rows.push(RowImages { key: row_key.clone(), after_key: row_key, asked: cells, before: Vec::new(), after: after.clone(), filled });
        if size as u64 > limit {
            return Err(refuse(format!("The before and after images of this change are more than the limit of {limit} bytes. Split the change.")));
        }
    }
    if let Some(why) = settings_hold(conn, engine.limits.lock_timeout_ms).await? {
        return Err(refuse(format!("Chopmark refused the preview: {why}.")));
    }
    Ok(rows)
}
