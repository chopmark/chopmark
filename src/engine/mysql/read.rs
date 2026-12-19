// The read tool on MySQL (plan 6.6; ruling R3-1, fix round 3; rulings R4-1, R4-2, R4-5, R4-7 and
// their addenda B2, B3, C1, D1, fix round 4).
//
// (a) Before anything connects, the agent's text is parsed and checked as a narrow read
//     (narrow.rs) against the tables init chose and the shape Chopmark last read of them; what
//     is outside the shape is refused, saying what the read takes. A refusal that rests on that
//     shape says it is from Chopmark's last look, and Chopmark looks again after it has replied
//     (as the writer, one look at a time), so the next read is judged on the current shape.
//     Chopmark then writes the statement itself from fixed text: the agent's text never reaches
//     the server.
//
// (b) Around the statement: a new connection as the reader for every read, with the settings
//     fixed and checked (the reader's own bound what a read may hold: settings.rs), CURRENT_USER()
//     the account init made, and the run of the server read (wire.rs, ServerRun); START
//     TRANSACTION READ ONLY at REPEATABLE READ; each table's kind read from the catalog, and the
//     read refused there if one is not a base table (ruling R-7, addendum A-R8-2: no statement of
//     a read names a view); each table touched, which takes its metadata lock
//     to the end of the transaction, so that the table cannot change from here on; the tables'
//     columns, indexes and kind read on this connection, and every rule of the narrow read
//     checked against that fresh shape (a read the rules refuse on it is refused here, and no
//     statement is sent); only then `SELECT /*+ MAX_EXECUTION_TIME(<ms left>) */ ... LIMIT <n>`;
//     rows held to readMaxRows and readMaxBytes as they arrive; Chopmark's own deadline, after
//     which the connection is ended with KILL CONNECTION through the reader's control connection
//     (wire.rs, Control: only for a thread it can show to be the read's own) and nothing more
//     is read from it; an answer that comes after the time limit is a failure, whatever it holds
//     (audit M4-9); the read's permit held until MySQL no longer lists the thread, however long
//     that is (M5-41); and the connection closed after every read. What the reader may reach is
//     asked again when the last check is older than privilegeCheckIntervalMs.
//
// A panic anywhere in a read is answered to that request as an internal error and logged; serve
// goes on (ruling R4-2; every other tool call likewise since ruling E6, in mcp.rs).
//
// The stated limits (docs/NOTES.md): one comparison of a very large stored value runs to its end
// before MySQL checks its time limit or a KILL, so a read can end about two seconds past its
// limit; and the temporary disk a read can use is bounded only by its time limit.

use super::conn;
use super::engine::MySqlEngine;
use super::narrow::{self, Chosen, Plan, Refused, Shape};
use super::wire::{Budgets, CancelGuard, Column, Conn, Killed, OverBudget, WireError, column_type};
use crate::engine::{ReadAnswer, Work, answer_text};
use crate::refusal::Refusal;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// How long past the read's time limit Chopmark's own clock waits for the server's own end.
pub const READ_GRACE: Duration = Duration::from_secs(2);

#[derive(Serialize)]
struct ReadColumn {
    name: String,
    #[serde(rename = "type")]
    type_name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ReadResult {
    columns: Vec<ReadColumn>,
    rows: Vec<Vec<Option<String>>>,
    row_count: usize,
    truncated: bool,
    note: String,
}

/// A column's type as the read says it, from what the protocol carries.
pub fn type_name(c: &Column) -> String {
    use column_type as t;
    let unsigned = if c.flags & super::wire::column_flag::UNSIGNED != 0 { " unsigned" } else { "" };
    let binary = c.is_binary();
    let base = match c.column_type {
        t::TINY => format!("tinyint{unsigned}"),
        t::SHORT => format!("smallint{unsigned}"),
        t::INT24 => format!("mediumint{unsigned}"),
        t::LONG => format!("int{unsigned}"),
        t::LONGLONG => format!("bigint{unsigned}"),
        t::DECIMAL | t::NEWDECIMAL => "decimal".into(),
        t::FLOAT => "float".into(),
        t::DOUBLE => "double".into(),
        t::NULL => "null".into(),
        t::TIMESTAMP | t::TIMESTAMP2 => "timestamp".into(),
        t::DATE | t::NEWDATE => "date".into(),
        t::TIME | t::TIME2 => "time".into(),
        t::DATETIME | t::DATETIME2 => "datetime".into(),
        t::YEAR => "year".into(),
        t::BIT => "bit".into(),
        t::JSON => "json".into(),
        t::ENUM => "enum".into(),
        t::SET => "set".into(),
        t::GEOMETRY => "geometry".into(),
        t::VECTOR => "vector".into(),
        t::TINY_BLOB | t::MEDIUM_BLOB | t::LONG_BLOB | t::BLOB => if binary { "blob".into() } else { "text".into() },
        t::VARCHAR | t::VAR_STRING => if binary { "varbinary".into() } else { "varchar".into() },
        t::STRING => {
            if c.flags & super::wire::column_flag::ENUM != 0 {
                "enum".into()
            } else if c.flags & super::wire::column_flag::SET != 0 {
                "set".into()
            } else if binary {
                "binary".into()
            } else {
                "char".into()
            }
        }
        other => format!("type {other}"),
    };
    if binary_shown_as_hex(c) { format!("{base}, shown as hex") } else { base }
}

/// Whether a column's values are given as \x and hex: binary data, whose bytes need not be
/// text (BINARY, VARBINARY, BLOB, BIT, GEOMETRY, and any expression of that kind).
fn binary_shown_as_hex(c: &Column) -> bool {
    use column_type as t;
    let numeric = matches!(
        c.column_type,
        t::TINY | t::SHORT | t::INT24 | t::LONG | t::LONGLONG | t::DECIMAL | t::NEWDECIMAL | t::FLOAT | t::DOUBLE | t::NULL | t::YEAR | t::DATE | t::NEWDATE | t::TIME | t::TIME2 | t::DATETIME | t::DATETIME2 | t::TIMESTAMP | t::TIMESTAMP2
    );
    let text_kind = matches!(c.column_type, t::VARCHAR | t::VAR_STRING | t::STRING | t::TINY_BLOB | t::MEDIUM_BLOB | t::LONG_BLOB | t::BLOB);
    // JSON is sent with the binary collation and is text; numbers and times too.
    !numeric && c.column_type != t::JSON && ((c.is_binary() && text_kind) || matches!(c.column_type, t::BIT | t::GEOMETRY | t::VECTOR))
}

/// One cell as the agent gets it: MySQL's text, or \x and lower-case hex for binary data
/// and for any value that is not UTF-8 (never replaced by U+FFFD).
fn cell_text(column: &Column, cell: &Option<Vec<u8>>) -> Option<String> {
    let bytes = cell.as_ref()?;
    if binary_shown_as_hex(column) {
        return Some(format!("\\x{}", crate::util::hex(bytes)));
    }
    Some(match std::str::from_utf8(bytes) {
        Ok(t) => t.to_string(),
        Err(_) => format!("\\x{}", crate::util::hex(bytes)),
    })
}

/// The shapes Chopmark holds of the chosen tables, by (database, name).
pub type Shapes = HashMap<(String, String), Option<Shape>>;

fn chosen<'a>(engine: &'a MySqlEngine, shapes: &'a Shapes) -> Vec<Chosen<'a>> {
    engine.tables.iter().map(|t| Chosen { schema: &t.schema, name: &t.name, shape: shapes.get(&(t.schema.clone(), t.name.clone())).and_then(|s| s.as_ref()) }).collect()
}

fn database(engine: &MySqlEngine) -> String {
    engine.reader.database.clone().unwrap_or_else(|| engine.database.database.clone())
}

/// The read's plan for the text, checked against `shapes`.
fn planned(engine: &MySqlEngine, text: &str, shapes: &Shapes) -> Result<Plan, Refused> {
    narrow::plan(text, &chosen(engine, shapes), &database(engine), engine.limits.read_max_rows, engine.fold_names.load(std::sync::atomic::Ordering::Relaxed))
}

/// What a refusal of the narrow read rests on (ruling R4-7, addendum B3).
#[derive(Clone, Copy, Debug, PartialEq)]
enum Basis {
    /// The text alone, or the configuration.
    Text,
    /// The shape Chopmark last read of the tables; it looks again after replying.
    LastLook,
    /// The shape read on the read's own connection, under the tables' metadata locks, which is
    /// not the shape of Chopmark's last look.
    NowChanged,
    /// The shape read on the read's own connection, the same as at Chopmark's last look.
    Now,
}

/// "Chopmark refused the read: <why>. <what it rests on> <what the read takes>"
fn refused(engine: &MySqlEngine, shapes: &Shapes, why: &str, basis: Basis) -> String {
    let example = narrow::example(&chosen(engine, shapes), engine.limits.read_max_rows);
    format!("Chopmark refused the read: {why}. {}{}", basis.note(), narrow::accepts(&example))
}

impl Basis {
    /// The sentence that says what the refusal rests on; empty when it rests on the text alone.
    fn note(self) -> &'static str {
        match self {
            Basis::Text | Basis::Now => "",
            Basis::LastLook => "That is how Chopmark found the table at its last look at it. Chopmark looks again now, so if the table has changed since, send the read again. ",
            Basis::NowChanged => {
                "That is how Chopmark's reader finds the table now, on the read's own connection, and it is not how Chopmark found it at its last look: the table, or what the reader may see of it, changed since. Nothing was read. "
            }
        }
    }
}

/// Looks at tables again, after a refusal that rested on the last look (ruling R4-7). One look
/// runs at a time, as the writer (as serve's start and describe look), outside the agent's
/// permits and the reader's connections; a request that comes while one runs makes it run once
/// more, so a look always starts after the refusal that asked for it.
pub struct Looker {
    state: Mutex<Looking>,
}

#[derive(Default)]
struct Looking {
    running: bool,
    /// The tables asked for since the running look took its list.
    wanted: Vec<(String, String)>,
}

impl Looker {
    pub fn new() -> Arc<Looker> {
        Arc::new(Looker { state: Mutex::new(Looking::default()) })
    }

    /// Notes the tables; true when the caller must start the look (none is running).
    fn ask(&self, tables: &[(String, String)]) -> bool {
        let mut state = self.state.lock().expect("looker");
        for t in tables {
            if !state.wanted.contains(t) {
                state.wanted.push(t.clone());
            }
        }
        if state.running || state.wanted.is_empty() {
            return false;
        }
        state.running = true;
        true
    }

    /// The tables to look at next; None, and the look is over, when nothing was asked since.
    fn next(&self) -> Option<Vec<(String, String)>> {
        let mut state = self.state.lock().expect("looker");
        if state.wanted.is_empty() {
            state.running = false;
            return None;
        }
        Some(std::mem::take(&mut state.wanted))
    }
}

/// Starts a look at `tables` in the background, unless one is running (it then runs again).
fn look_again(engine: &MySqlEngine, tables: Vec<(String, String)>) {
    if tables.is_empty() || !engine.looker.ask(&tables) {
        return;
    }
    let looker = engine.looker.clone();
    let shapes = engine.read_shapes.clone();
    let writer = engine.writer.clone();
    let limits = engine.limits.clone();
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        // No runtime to run it on: give the turn back, so a later refusal can start a look.
        while looker.next().is_some() {}
        return;
    };
    runtime.spawn(async move {
        while let Some(tables) = looker.next() {
            let reply = super::preview::reply_deadline(limits.statement_timeout_ms.max(limits.lock_timeout_ms));
            let work = async {
                let mut c = conn::open(&writer, limits.lock_timeout_ms, reply).await.ok()?;
                c.set_budgets(conn::catalog_budgets(limits.catalog_max_bytes));
                let mut read: Vec<((String, String), Option<Shape>)> = Vec::new();
                for (schema, name) in &tables {
                    match super::catalog::read_for_read(&mut c, schema, name).await {
                        Ok(shape) => read.push(((schema.clone(), name.clone()), shape)),
                        Err(_) => break,
                    }
                }
                c.close().await;
                Some(read)
            };
            // A look that fails keeps what Chopmark held; the next refusal asks again.
            if let Ok(Some(read)) = tokio::time::timeout(reply * 2, work).await {
                let mut held = shapes.lock().expect("shapes");
                for (key, shape) in read {
                    held.insert(key, shape);
                }
            }
        }
    });
}

/// A future whose panic is caught where it is polled, so that one request's failure is that
/// request's answer and not the end of serve (ruling R4-2). The value, or what the panic said.
struct CatchPanic<F>(std::pin::Pin<Box<F>>);

impl<F: std::future::Future> std::future::Future for CatchPanic<F> {
    type Output = Result<F::Output, String>;

    fn poll(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<Self::Output> {
        let inner = self.0.as_mut();
        match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| inner.poll(cx))) {
            Ok(std::task::Poll::Ready(v)) => std::task::Poll::Ready(Ok(v)),
            Ok(std::task::Poll::Pending) => std::task::Poll::Pending,
            Err(payload) => {
                let said = payload.downcast_ref::<&str>().map(|s| s.to_string()).or_else(|| payload.downcast_ref::<String>().cloned()).unwrap_or_else(|| "a panic with no message".to_string());
                std::task::Poll::Ready(Err(said))
            }
        }
    }
}

/// What the agent is told when a read panicked: the same three things as every tool's reply
/// (rulings B4 and C2), with "read".
const INTERNAL_ERROR: &str = "This read call stopped on an internal error in Chopmark. The detail is in the log of chopmark serve. If this call was proposing a change, the person's review page shows whether it was recorded.";

pub async fn read(engine: &MySqlEngine, work: Work<'_>, request: &serde_json::Value) -> Result<ReadAnswer, Refusal> {
    match CatchPanic(Box::pin(read_checked(engine, work, request))).await {
        Ok(answer) => answer,
        Err(said) => {
            // What was open is dropped with the read: its connection is ended by the guard, and
            // its permit comes back when MySQL no longer lists its thread.
            // A log line that cannot be written is dropped; it never ends serve (ruling P1A-17).
            // The reply is the MCP layer's own words for a panic, so the call is recorded as an
            // internal error there, as any tool's panic is (ruling P1A-18).
            crate::util::log_line(&format!("chopmark: the read tool stopped on an internal error (a panic): {}", crate::util::for_the_log(&said)));
            Err(Refusal(INTERNAL_ERROR.into()))
        }
    }
}

async fn read_checked(engine: &MySqlEngine, work: Work<'_>, request: &serde_json::Value) -> Result<ReadAnswer, Refusal> {
    let limits = work.limits;
    let sql = match request.get("sql") {
        Some(serde_json::Value::String(s)) if !s.trim().is_empty() => s,
        _ => return Err(Refusal("Give one SELECT statement.".into())),
    };
    // Unit tests only (ruling P2-4, P1A-18; seam S2 of RULINGS-T12.md): a read whose text holds
    // this mark panics here, before anything connects, so that a test can make MySQL's read panic.
    #[cfg(test)]
    assert!(!sql.contains(crate::engine::fake::PANICS_WHEN_READ), "a scripted fault in the read");
    // (a) The check, before anything connects, against Chopmark's last look at the tables.
    let shapes = engine.read_shapes.lock().expect("shapes").clone();
    let plan = match planned(engine, sql, &shapes) {
        Ok(plan) => plan,
        Err(r) if r.from_shape => {
            let said = refused(engine, &shapes, &r.why, Basis::LastLook);
            look_again(engine, narrow::tables_named(sql, &chosen(engine, &shapes), &database(engine), engine.fold_names.load(std::sync::atomic::Ordering::Relaxed)));
            return Err(Refusal(said));
        }
        Err(r) => return Err(Refusal(refused(engine, &shapes, &r.why, Basis::Text))),
    };
    let started = Instant::now();
    let ends = started + Duration::from_millis(limits.read_timeout_ms);
    // Each reply's own deadline is later than the read's, so the read's deadline (below) is
    // what ends a read the server does not answer, with its own sentence.
    let mut c = conn::open(&engine.reader, limits.lock_timeout_ms, Duration::from_millis(limits.read_timeout_ms) + READ_GRACE * 3)
        .await
        .map_err(|e| Refusal(format!("Chopmark could not connect to MySQL: {e}.")))?;
    let guard = CancelGuard::new(Some(c.cancel_key()), work.permit, engine.reader_control.clone());
    let interval = Duration::from_millis(limits.privilege_check_interval_ms);
    let due = engine.last_read_check.lock().expect("last check").is_none_or(|at| at.elapsed() >= interval);
    let deadline = tokio::time::Instant::from_std(ends + READ_GRACE);
    let result = tokio::time::timeout_at(deadline, read_in(&mut c, engine, limits, sql, plan, &shapes, due, ends)).await;
    match result {
        Ok(Ok(answer)) => {
            // Read whole and in time: the transaction is ended by closing the connection.
            c.close().await;
            guard.done();
            if due {
                *engine.last_read_check.lock().expect("last check") = Some(Instant::now());
            }
            Ok(answer)
        }
        Ok(Err(refusal)) => {
            if c.is_open() {
                c.close().await;
                guard.done();
            } else {
                c.destroy();
                guard.cancel().await;
            }
            Err(refusal)
        }
        Err(_) => {
            // Chopmark stopped waiting: the connection is ended (KILL CONNECTION), whatever it
            // answers after that is never read, and the slot is held until MySQL no longer
            // lists the statement's thread.
            c.destroy();
            let killed = guard.cancel().await;
            Err(Refusal(timed_out(limits.read_timeout_ms, &killed)))
        }
    }
}

/// What the agent is told when Chopmark's own deadline passed: only what was done and seen
/// (audit M5-42, review R6b-6). The slot is said to stay in use only where the thread may still
/// be there.
fn timed_out(limit_ms: u64, killed: &Killed) -> String {
    const SLOT: &str = " The read's slot stays in use until MySQL no longer lists the read's thread.";
    let what = match killed {
        Killed::Done => format!("Chopmark ended the read's connection to MySQL (KILL CONNECTION). MySQL can run the statement on until it next checks for a kill.{SLOT}"),
        Killed::Gone => "Its connection had already ended: MySQL no longer lists the read's thread, so Chopmark sent no KILL.".to_string(),
        Killed::Restarted => "Its connection had already ended: the MySQL server was restarted since the read began, so Chopmark sent no KILL.".to_string(),
        Killed::NotSent(e) => format!("Chopmark could not send the KILL that ends the read's connection to MySQL ({e}); it keeps trying.{SLOT}"),
        Killed::NotConfirmed(e) => {
            format!("Chopmark tried to send KILL CONNECTION for the read's connection, but MySQL did not confirm it ({e}); Chopmark sends it again for as long as MySQL lists the read's thread.{SLOT}")
        }
    };
    format!("The read did not finish within its time limit of {limit_ms} ms (readTimeoutMs). {what}")
}

/// What the agent is told when the answer came after the time limit.
fn late(limit_ms: u64, took_ms: u128) -> String {
    format!(
        "The read did not finish within its time limit of {limit_ms} ms (readTimeoutMs): MySQL answered after {took_ms} ms. Chopmark does not use an answer that comes after the limit."
    )
}

#[allow(clippy::too_many_arguments)]
async fn read_in(c: &mut Conn, engine: &MySqlEngine, limits: &crate::config::Limits, text: &str, plan: Plan, last_look: &Shapes, check_reach: bool, ends: Instant) -> Result<ReadAnswer, Refusal> {
    let failed = |e: WireError| Refusal(format!("The read failed: {e}"));
    c.set_budgets(conn::catalog_budgets(limits.catalog_max_bytes));
    if check_reach {
        let reach = super::grants::check(c, &engine.reader_expected).await.map_err(failed)?;
        if !reach.problems.is_empty() {
            return Err(Refusal(format!("{}. Nothing was read.", super::grants::sentence(&engine.roles.reader, &reach.problems))));
        }
    }
    c.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ").await.map_err(failed)?;
    c.start_transaction(super::wire::Access::ReadOnly).await.map_err(|e| Refusal(format!("Chopmark refused the read: its read-only transaction could not be started ({e}).")))?;
    // The touch (addendum B3): each table's metadata lock, taken before its shape is read and
    // held to the end of the transaction, so the statement runs on the shape that is checked. A
    // touch can wait for that lock (LOCK TABLES, an ALTER TABLE under way). MySQL itself ends
    // the wait at the read's time limit, as it ends the read's statement: the session's
    // max_execution_time is the time left while the touches run, and 0 again after them (the
    // touch carries no hint of its own; only the read's statement does).
    // Addendum A-R8-2 (ruling R-7): no statement of a read names a view. Each object's kind is read
    // from the catalog first, and only a base table is touched; its kind is checked again on the
    // shape read after the touch (`planned` refuses one that is not a base table). An object put in
    // a table's place between this look and the touch is touched once (NOTES).
    for (schema, name) in &plan.tables {
        if let Some(kind) = super::catalog::kind_of(c, schema, name).await.map_err(failed)?
            && !super::catalog::is_base_table(&kind)
        {
            if let Some(Some(shape)) = engine.read_shapes.lock().expect("shapes").get_mut(&(schema.clone(), name.clone())) {
                shape.base_table = false;
            }
            let label = super::sql::table_label(schema, name);
            return Err(Refusal(format!(
                "Chopmark refused the read: {}. That is how Chopmark's reader finds it now, on the read's own connection, before it opened it; the read takes only the tables themselves. Nothing was read.",
                super::catalog::not_a_table(&label, &kind)
            )));
        }
    }
    let left = ends.saturating_duration_since(Instant::now()).as_millis().max(1) as u64;
    c.execute(&format!("SET SESSION max_execution_time = {left}")).await.map_err(failed)?;
    let mut missing: Vec<(String, String)> = Vec::new();
    for (schema, name) in &plan.tables {
        match super::sql::send::select(c, &super::sql::touch(schema, name, false)).await {
            Ok(_) => {}
            Err(WireError::Server(e)) if e.code == 1146 => missing.push((schema.clone(), name.clone())),
            Err(WireError::Server(e)) if e.code == 3024 => {
                return Err(Refusal(format!(
                    "The read did not finish within its time limit of {} ms (readTimeoutMs): {}. MySQL stopped it at the limit Chopmark set, while the read was opening {} (most likely another session holds a lock on the table).",
                    limits.read_timeout_ms,
                    e.message,
                    super::sql::table_label(schema, name)
                )));
            }
            Err(WireError::Server(e)) => return Err(Refusal(format!("The database refused the query: {}", e.message))),
            Err(e) => return Err(Refusal(format!("The query failed: {e}"))),
        }
    }
    c.execute("SET SESSION max_execution_time = 0").await.map_err(failed)?;
    // The tables' shape, on this connection, under those locks; kept as Chopmark's last look.
    let mut fresh: Shapes = last_look.clone();
    let mut changed = false;
    for key in &plan.tables {
        let shape = if missing.contains(key) { None } else { super::catalog::read_for_read(c, &key.0, &key.1).await.map_err(failed)? };
        if last_look.get(key) != Some(&shape) {
            changed = true;
        }
        engine.read_shapes.lock().expect("shapes").insert(key.clone(), shape.clone());
        fresh.insert(key.clone(), shape);
    }
    // Every rule again, against the shape the statement will run on. Only a read that passes is
    // sent.
    let plan = match planned(engine, text, &fresh) {
        Ok(plan) => plan,
        Err(r) => {
            let basis = if !r.from_shape {
                Basis::Text
            } else if changed {
                Basis::NowChanged
            } else {
                Basis::Now
            };
            return Err(Refusal(refused(engine, &fresh, &r.why, basis)));
        }
    };
    let left = ends.saturating_duration_since(Instant::now()).as_millis().max(1) as u64;
    let statement = plan.statement(left);
    // Rows past the limits are read past and not kept (Cut); a row larger than one message
    // is refused.
    let max_bytes = limits.read_max_bytes.saturating_add(super::wire::ROW_COST * (limits.read_max_rows + 1));
    c.set_budgets(Budgets {
        max_packet: conn::MAX_MESSAGE,
        max_rows: limits.read_max_rows,
        max_row_bytes: conn::MAX_MESSAGE as u64,
        max_result_bytes: max_bytes,
        over: OverBudget::Cut,
        ..Budgets::default()
    });
    let result = c.select(&statement).await.map_err(|e| match e {
        WireError::Server(s) if s.code == 3024 => Refusal(format!(
            "The read did not finish within its time limit of {} ms (readTimeoutMs): {}. Chopmark ended it.",
            limits.read_timeout_ms, s.message
        )),
        WireError::Server(s) => Refusal(format!("The database refused the query: {}", s.message)),
        WireError::TooLarge(m) => Refusal(format!("The read was refused: {m}")),
        other => Refusal(format!("The query failed: {other}")),
    })?;
    // An answer after the time limit is a failure, whatever it holds: MySQL did not stop the
    // statement at its limit (audit M4-9), so the read ran longer than allowed.
    let took = Instant::now().saturating_duration_since(ends - Duration::from_millis(limits.read_timeout_ms));
    if Instant::now() > ends {
        return Err(Refusal(late(limits.read_timeout_ms, took.as_millis())));
    }
    // The settings must still be Chopmark's after the last row.
    c.set_budgets(conn::catalog_budgets(limits.catalog_max_bytes));
    if let Some(why) = super::preview::settings_hold(c, limits.lock_timeout_ms).await.map_err(failed)? {
        return Err(Refusal(format!("Chopmark refused the read: {why}.")));
    }
    // The tables' metadata locks were held from before their shape was read, so the statement
    // ran on the shape it was checked against: nothing is read a second time.
    let mut rows = Vec::new();
    let mut bytes: u64 = 0;
    let mut truncated = result.cut;
    for row in &result.rows {
        let cells: Vec<Option<String>> = row.iter().enumerate().map(|(i, cell)| result.columns.get(i).and_then(|col| cell_text(col, cell))).collect();
        let size: u64 = cells.iter().map(|c| c.as_ref().map_or(4, |t| t.len() as u64 + 2)).sum::<u64>() + 2;
        if rows.len() as u64 >= limits.read_max_rows || bytes + size > limits.read_max_bytes {
            truncated = true;
            break;
        }
        bytes += size;
        rows.push(cells);
    }
    let row_count = rows.len();
    let columns = result.columns.iter().map(|c| ReadColumn { name: String::from_utf8_lossy(&c.name).into_owned(), type_name: type_name(c) }).collect();
    let answer = ReadResult {
        columns,
        rows,
        row_count,
        truncated,
        note: if result.cut {
            // The client cut the reply as it arrived, counting each row at its size in memory:
            // every value at least CELL_COST bytes, null and empty included (audit M3-10).
            format!(
                "Only the first {row_count} rows are shown (limits: {} rows, {} bytes, counted as the rows take memory: every value at least {} bytes, even null or empty). Narrow the query.",
                limits.read_max_rows,
                limits.read_max_bytes,
                super::wire::CELL_COST
            )
        } else if truncated {
            format!("Only the first {row_count} rows are shown (limits: {} rows, {} bytes). Narrow the query.", limits.read_max_rows, limits.read_max_bytes)
        } else {
            "Cells are MySQL text; null is a missing value, distinct from empty text; binary values are \\x and hex.".into()
        },
    };
    Ok(ReadAnswer { for_agent: answer_text(&answer), rows: row_count })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn m5_42_the_reply_names_a_kill_only_when_it_was_done() {
        let done = timed_out(300, &Killed::Done);
        assert!(done.starts_with("The read did not finish within its time limit of 300 ms (readTimeoutMs). Chopmark ended the read's connection to MySQL (KILL CONNECTION)."), "{done}");
        let not_sent = timed_out(300, &Killed::NotSent("User 'r' has exceeded the 'max_user_connections' resource".into()));
        assert!(!not_sent.contains("(KILL CONNECTION)") && !not_sent.contains("it ended the read's connection"), "{not_sent}");
        assert!(not_sent.contains("Chopmark could not send the KILL"), "{not_sent}");
        for k in [Killed::Done, Killed::Gone, Killed::Restarted, Killed::NotSent("e".into()), Killed::NotConfirmed("e".into())] {
            let said = timed_out(1000, &k);
            // The slot is said to stay in use exactly where the thread may still be listed.
            assert_eq!(said.ends_with("The read's slot stays in use until MySQL no longer lists the read's thread."), !k.gone(), "{said}");
            if k != Killed::Done {
                for verb in ["ended", "killed", "closed", "stopped", "cancelled"] {
                    assert!(!said.contains(&format!("Chopmark {verb}")), "{said}");
                }
            }
        }
        // Review R6b-6: a KILL that got no OK is not called sent, and the reply says it is sent again.
        let unconfirmed = timed_out(300, &Killed::NotConfirmed("The connection to MySQL was lost".into()));
        assert!(unconfirmed.contains("Chopmark tried to send KILL CONNECTION") && unconfirmed.contains("sends it again"), "{unconfirmed}");
        assert!(!unconfirmed.contains("Chopmark sent KILL"), "{unconfirmed}");
        // Audit M6-33: after a restart no KILL is claimed and no slot is said to be held.
        let restarted = timed_out(300, &Killed::Restarted);
        assert!(restarted.contains("was restarted since the read began") && restarted.contains("sent no KILL"), "{restarted}");
    }

    #[test]
    fn r4_7_b3_a_refusal_says_what_it_rests_on() {
        // The words the conformance cases look for (A-R7-17): "last look", and "chang" for B3.
        assert_eq!(Basis::Text.note(), "");
        assert_eq!(Basis::Now.note(), "");
        let last = Basis::LastLook.note();
        assert!(last.contains("last look") && last.contains("looks again now") && !last.contains("changed since Chopmark"), "{last}");
        let now = Basis::NowChanged.note();
        assert!(now.contains("last look") && now.contains("changed since") && now.contains("Nothing was read"), "{now}");
        // Each ends with a space, so the sentence that says what the read takes follows it.
        assert!(last.ends_with(". ") && now.ends_with(". "));
    }

    #[test]
    fn r4_7_one_look_runs_at_a_time_and_a_request_during_it_makes_it_run_again() {
        let looker = Looker::new();
        let t = |n: &str| ("app".to_string(), n.to_string());
        assert!(!looker.ask(&[]), "nothing to look at");
        assert!(looker.ask(&[t("a")]), "the first request starts the look");
        assert_eq!(looker.next(), Some(vec![t("a")]));
        // While it runs: no second look is started, and what is asked is kept, once.
        assert!(!looker.ask(&[t("a"), t("b")]));
        assert!(!looker.ask(&[t("b")]));
        assert_eq!(looker.next(), Some(vec![t("a"), t("b")]), "the look runs once more, for what was asked since");
        assert_eq!(looker.next(), None, "then it ends");
        assert!(looker.ask(&[t("c")]), "and the next request starts a new one");
    }

    #[tokio::test]
    async fn r4_2_a_panic_in_a_request_is_that_requests_answer() {
        // One test at a time changes the process's panic hook (B7's test does too).
        let _hook_turn = crate::engine::fake::PANIC_HOOK_TURN.lock().unwrap_or_else(|e| e.into_inner());
        let hook = std::panic::take_hook();
        std::panic::set_hook(Box::new(|_| {}));
        let panicked = CatchPanic(Box::pin(async {
            tokio::task::yield_now().await;
            if std::hint::black_box(true) {
                panic!("a fault in the parser");
            }
            7
        }))
        .await;
        std::panic::set_hook(hook);
        assert_eq!(panicked, Err("a fault in the parser".to_string()));
        // The next request is served as if nothing had happened.
        assert_eq!(CatchPanic(Box::pin(async { 7 })).await, Ok(7));
        // The read's reply after a panic is C2's (P1 rulings, Addenda 3 and 4).
        assert_eq!(
            INTERNAL_ERROR,
            "This read call stopped on an internal error in Chopmark. The detail is in the log of chopmark serve. If this call was proposing a change, the person's review page shows whether it was recorded."
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn p1a_18_a_panic_in_mysqls_read_is_recorded_as_an_internal_error_and_the_agent_page_shows_failed() {
        // Ruling P2-4 (P1A-18): a panic in MySQL's read is that call's internal error for the Agent
        // page too: the ring records InternalError (shown "Failed · an internal error in Chopmark"),
        // not a refusal (shown "Refused"). The reply is C2's, with "read". The read is made to panic
        // by seam S2 (cfg(test) only), before anything connects; the MySQL engine is the real one.
        let _hook_turn = crate::engine::fake::PANIC_HOOK_TURN.lock().unwrap_or_else(|e| e.into_inner());
        let hook = std::panic::take_hook();
        std::panic::set_hook(Box::new(|_| {}));
        let dir = std::env::temp_dir().join(format!("chopmark-unit-p1a18-{}", crate::util::hex(&crate::util::random_bytes::<6>())));
        std::fs::create_dir_all(&dir).unwrap();
        let mut config = crate::engine::tests::sample_config("postgresql://r:p@127.0.0.1:1/app?sslmode=disable");
        config.version = 2;
        config.engine = Some(crate::engine::MYSQL.into());
        config.reader_url = "mysql://chopmark_reader:p@/app?socket=/nonexistent/mysqld.sock&socket-peer-uid=74".into();
        config.writer_url = "mysql://chopmark_writer:p@/app?socket=/nonexistent/mysqld.sock&socket-peer-uid=74".into();
        config.roles.host = Some("localhost".into());
        let limits = crate::config::Limits::default();
        let engine = crate::engine::AnyEngine::open(&config, &limits).expect("the MySQL engine opens without connecting");
        let service = std::sync::Arc::new(crate::service::ChangeService::new(config, limits, &dir, "http://localhost:7420".into(), engine).unwrap());
        let headers = crate::mcp::Headers { accept: Some("application/json, text/event-stream".into()), content_type: Some("application/json".into()), ..Default::default() };
        let body = serde_json::to_vec(&serde_json::json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": "read", "arguments": { "sql": format!("SELECT a FROM t WHERE b = '{}'", crate::engine::fake::PANICS_WHEN_READ) } } })).unwrap();
        let s = service.clone();
        let answered = tokio::spawn(async move { crate::mcp::handle_post(&s, &headers, &body).await }).await;
        std::panic::set_hook(hook);
        let answered = answered.expect("the call's task ends with an answer, not a panic");
        let result = answered.body.expect("a body")["result"].clone();
        assert_eq!(result["isError"], serde_json::json!(true), "{result}");
        assert_eq!(result["content"][0]["text"], serde_json::json!(INTERNAL_ERROR), "the reply is C2's, with read");
        let snapshot = service.agent.snapshot();
        let read = snapshot.calls.iter().find(|c| c.tool == crate::agent::Tool::Read).expect("the read is in the ring");
        assert!(!read.ok);
        assert!(matches!(read.target, crate::agent::Target::InternalError), "the ring records the read that panicked as {:?}, which the Agent page shows as a refusal", read.target);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn b4_the_reads_internal_error_claims_only_what_is_known() {
        // Rulings B4 and C2 (P1A-4), MySQL's own reply for a read that panicked: the same three
        // things as every tool's reply, in the same words (RULINGS-T11.md, Fix round, C2), and no
        // claim about other reads or calls.
        let lower = INTERNAL_ERROR.to_lowercase();
        for said in ["not affected", "other reads", "other calls", "unaffected", "not disturbed", "status"] {
            assert!(!lower.contains(said), "the read's reply says {said:?}: {INTERNAL_ERROR}");
        }
        assert_eq!(
            INTERNAL_ERROR,
            "This read call stopped on an internal error in Chopmark. The detail is in the log of chopmark serve. If this call was proposing a change, the person's review page shows whether it was recorded."
        );
    }
}
