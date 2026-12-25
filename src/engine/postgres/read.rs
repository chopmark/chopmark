// The read tool: one SELECT, in a read-only transaction, as the reader role,
// with a time limit and a size limit. Cells come back as Postgres's own text.
//
// The query runs through a cursor (DECLARE ... CURSOR FOR <query>) on a fresh
// connection that is closed afterwards. The extended protocol refuses more
// than one statement; DECLARE refuses anything but a query and refuses
// data-modifying WITH clauses; the transaction is READ ONLY; the role can only
// SELECT the chosen tables.

use crate::config::Limits;
use crate::pg::{CancelGuard, Cell, Conn, ConnInfo, Field, OverBudget, PgError, RowBudget, reply_deadline, row_size};
use crate::preview::Refusal;
use crate::privileges::{Access, Expected, problems_sentence};
use crate::rows::set_local_timeouts;
use serde::Serialize;
use std::collections::HashMap;
use std::time::Duration;

pub const MAX_SQL_LENGTH: usize = 100_000;

/// How long past a read's time limit Chopmark's own clock waits (design section 22.4).
/// The server's own timeout, set again before every FETCH, should fire first and say
/// why; this clock is for when it does not.
pub const READ_GRACE: Duration = Duration::from_secs(5);

#[derive(Serialize)]
pub struct ReadColumn {
    pub name: String,
    #[serde(rename = "type")]
    pub type_name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadResult {
    pub columns: Vec<ReadColumn>,
    pub rows: Vec<Vec<Cell>>,
    pub row_count: usize,
    pub truncated: bool,
    pub note: String,
}

/// The agent's SQL without surrounding space and without one trailing semicolon.
pub fn trim_query(sql: &str) -> &str {
    let t = sql.trim();
    match t.strip_suffix(';') {
        Some(rest) => rest.trim_end(),
        None => t,
    }
}

/// The functions read refuses by name, beside the advisory locks: Postgres takes none of what they
/// do back with a rollback (rulings R-EMIT-1 and R6-NAME-CHECK-3).
const REFUSED: [&str; 3] = [crate::privileges::EMIT_MESSAGE, "pg_terminate_backend", "pg_cancel_backend"];

/// How the names of Postgres's advisory lock functions begin.
const ADVISORY: [&str; 2] = ["pg_advisory_", "pg_try_advisory_"];

/// Whether `sql` holds `name` anywhere in its text, in any letter case, or as a `U&"..."`
/// identifier with escapes that begins with it. Nothing is left out of the look (ruling
/// R6-NAME-CHECK-1): a rule for where a string or a comment ends would have to be Postgres's own,
/// in every form, or the rest of a statement counts as a string. So a statement that only mentions
/// the name is refused too.
///
/// A first check, not a complete one: a name put together while the statement runs is not in its
/// text. For pg_logical_emit_message what holds is the right itself, taken from everyone in the
/// database; init, serve and describe report it while the reader has it (`Access::messages`).
fn names(sql: &str, name: &str) -> bool {
    let b = sql.as_bytes();
    b.windows(name.len()).any(|w| w.eq_ignore_ascii_case(name.as_bytes()))
        || b.windows(3).enumerate().any(|(i, w)| w.eq_ignore_ascii_case(b"u&\"") && escaped_name(&sql[i + 3..], name))
}

/// Whether the text after `U&"` begins with `name` once its Unicode escapes are read. The escape
/// character is a backslash, or the one UESCAPE names after the identifier. Each character that
/// stands in the text where the name would be is tried, whatever follows, but for those Postgres
/// never takes (a hexadecimal digit, a plus sign, a quote mark, white space), so nothing between the
/// two can hide it. Control characters are among them, U+000B too, which Postgres 15 takes (ruling
/// R7-UESCAPE-1), and so are letters beyond ASCII, which are one byte in some encodings of a database.
fn escaped_name(body: &str, name: &str) -> bool {
    // The longest form of a character is \+XXXXXX, eight characters.
    let body: Vec<char> = body.chars().take(8 * name.len()).collect();
    let mut tried: Vec<char> = body.iter().take(name.len()).copied().filter(|c| !c.is_ascii_hexdigit() && !"+'\" \t\n\r\x0c".contains(*c)).collect();
    tried.sort_unstable();
    tried.dedup();
    tried.into_iter().any(|escape| {
        let mut at = 0;
        name.bytes().all(|wanted| {
            let Some(&c) = body.get(at) else { return false };
            let (found, taken) = if c != escape {
                (u32::from(c), 1)
            } else {
                let (from, digits) = if body.get(at + 1) == Some(&'+') { (at + 2, 6) } else { (at + 1, 4) };
                let code = body.get(from..from + digits).and_then(|d| d.iter().try_fold(0, |n, c| Some(n * 16 + c.to_digit(16)?)));
                let Some(code) = code else { return false };
                (code, from + digits - at)
            };
            at += taken;
            u8::try_from(found).is_ok_and(|f| f.eq_ignore_ascii_case(&wanted))
        })
    })
}

/// Whether the statement names one of Postgres's advisory lock functions (pg_advisory_lock,
/// pg_try_advisory_xact_lock, ...). A courtesy, not a boundary (design section 17): what keeps the
/// agent from delaying an apply is that apply's lock key is derived with a secret from the
/// configuration, which the agent never sees when Chopmark runs as another operating-system user or
/// on another machine (an agent running as the same user can read it; ruling P1-3).
pub fn calls_advisory_lock(sql: &str) -> bool {
    ADVISORY.iter().any(|name| names(sql, name))
}

/// Whether the statement names pg_logical_emit_message (ruling R-EMIT-1).
#[cfg(test)]
fn calls_emit_message(sql: &str) -> bool {
    names(sql, crate::privileges::EMIT_MESSAGE)
}

/// Why read refuses the statement for a name in it, or None.
fn refused_name(sql: &str) -> Option<String> {
    if calls_advisory_lock(sql) {
        return Some(
            "Chopmark refused the read: it names an advisory lock function (pg_advisory_... or pg_try_advisory_...). Chopmark takes advisory locks to apply changes; read does not take them.".into(),
        );
    }
    let name = REFUSED.into_iter().find(|name| names(sql, name))?;
    let why = match name {
        "pg_terminate_backend" => "which ends another session of the same role. Chopmark rolls every read back, but a rollback does not bring that session back",
        "pg_cancel_backend" => "which stops the statement another session of the same role is running. Chopmark rolls every read back, but a rollback does not undo that",
        _ => "which sends a message to the programs that read the database's change stream. Chopmark rolls every read back, but a rollback does not take such a message back",
    };
    Some(format!("Chopmark refused the read: it names {name}, {why}. Chopmark looks for the name in the whole statement, strings and comments too."))
}

/// Said after a refusal for a name that was not found.
const SEARCH_PATH_HINT: &str = " read runs with search_path set to pg_catalog, pg_temp: name tables with their schema, as describe lists them (for example public.customers).";

/// Runs the agent's query. With `privileges`, first asks again what the roles
/// can reach, in the same transaction, and refuses on anything Chopmark did not
/// grant; what it found is returned for the caller to keep.
///
/// One deadline on Chopmark's own clock covers the whole read (design section
/// 22.4). When Chopmark stops waiting, because the deadline passed, the
/// conversation was lost, or the request was dropped, it sends Postgres a cancel
/// request for the read's backend and closes the connection; `permit`, the read's
/// slot of maxConcurrentDatabaseWork, is given back only after that.
pub async fn run_read(
    reader: &ConnInfo,
    limits: &Limits,
    sql: Option<&serde_json::Value>,
    privileges: Option<&Expected>,
    permit: Option<tokio::sync::OwnedSemaphorePermit>,
) -> Result<(ReadResult, Option<Access>), Refusal> {
    let sql = match sql {
        Some(serde_json::Value::String(s)) if !s.trim().is_empty() => s,
        _ => return Err(Refusal("Give one SELECT statement.".into())),
    };
    if sql.encode_utf16().count() > MAX_SQL_LENGTH {
        return Err(Refusal(format!("The query is longer than {MAX_SQL_LENGTH} characters.")));
    }
    if sql.contains('\0') {
        return Err(Refusal("The query holds a NUL character, which Postgres cannot take.".into()));
    }
    if let Some(why) = refused_name(sql) {
        return Err(Refusal(why));
    }
    let query = trim_query(sql);
    let mut conn =
        Conn::connect(reader, "read", Duration::from_secs(10)).await.map_err(|e| Refusal(format!("Chopmark could not connect to the database: {e}")))?;
    conn.set_reply_timeout(Some(reply_deadline(limits.read_timeout_ms.max(limits.lock_timeout_ms))));
    conn.set_catalog_budget(limits.catalog_max_bytes);
    let guard = CancelGuard::new(conn.cancel_key(), permit);
    let ends = tokio::time::Instant::now() + Duration::from_millis(limits.read_timeout_ms);
    let (result, timed_out) = match tokio::time::timeout_at(ends + READ_GRACE, read_in(&mut conn, limits, query, privileges, ends)).await {
        Ok(result) => (result, false),
        Err(_) => (
            Err(Refusal(format!(
                "The read did not finish within its time limit of {} ms (readTimeoutMs). Chopmark cancelled it and closed the connection.",
                limits.read_timeout_ms
            ))),
            true,
        ),
    };
    if timed_out || !conn.is_open() {
        // The statement may still be running: cancel it, then give the slot back.
        conn.destroy();
        guard.cancel().await;
        return result;
    }
    if conn.transaction_status() != b'I' {
        let _ = conn.execute("ROLLBACK").await;
    }
    if conn.is_open() {
        conn.close().await;
        guard.done();
    } else {
        conn.destroy();
        guard.cancel().await;
    }
    result
}

/// Sets the read's time limits to what is left of it, so that SQL in the read cannot
/// lift them for the statements that follow (design section 22.4).
async fn limit_to_what_is_left(conn: &mut Conn, limits: &Limits, ends: tokio::time::Instant) -> Result<(), PgError> {
    let left = (ends.saturating_duration_since(tokio::time::Instant::now()).as_millis() as u64).max(1);
    set_local_timeouts(conn, limits.lock_timeout_ms.min(left), left).await
}

async fn read_in(
    conn: &mut Conn,
    limits: &Limits,
    query: &str,
    privileges: Option<&Expected>,
    ends: tokio::time::Instant,
) -> Result<(ReadResult, Option<Access>), Refusal> {
    let failed = |e: PgError| Refusal(format!("The read failed: {e}"));
    conn.execute("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY").await.map_err(failed)?;
    set_local_timeouts(conn, limits.lock_timeout_ms, limits.read_timeout_ms).await.map_err(failed)?;
    // The same fixed settings as preview and apply, set and checked (design section 16.1).
    if let Some(why) = conn.fix_settings_for_transaction().await.map_err(failed)? {
        return Err(Refusal(format!("Chopmark refused the read: {why}.")));
    }
    let access = match privileges {
        Some(expected) => {
            let access = expected.check(conn).await.map_err(failed)?;
            if !access.problems.is_empty() {
                return Err(Refusal(problems_sentence(&access.problems)));
            }
            Some(access)
        }
        None => None,
    };
    // The extended protocol: Parse refuses a second statement.
    conn.query(&format!("DECLARE chopmark_read NO SCROLL CURSOR FOR {query}"), &[]).await.map_err(|e| {
        let hint = if matches!(e.code(), Some("42P01" | "42883" | "42704" | "3F000")) { SEARCH_PATH_HINT } else { "" };
        Refusal(format!("The database refused the query: {e}.{hint}"))
    })?;

    let mut rows: Vec<Vec<Cell>> = Vec::new();
    let mut fields: Option<Vec<Field>> = None;
    let mut bytes: u64 = 0;
    let mut truncated = false;
    'fetch: loop {
        // At most one row more than can be shown (to know whether there are more), and
        // only as many bytes as are left: larger rows are read past, never held in memory.
        let wanted = (limits.read_max_rows - rows.len() as u64 + 1).min(200);
        limit_to_what_is_left(conn, limits, ends).await.map_err(failed)?;
        conn.set_row_budget(Some(RowBudget { bytes: limits.read_max_bytes - bytes, over: OverBudget::Drop }));
        let fetched = conn.query(&format!("FETCH FORWARD {wanted} FROM chopmark_read"), &[]).await;
        conn.set_row_budget(None);
        let batch = fetched.map_err(|e| Refusal(format!("The query failed: {e}")))?;
        if fields.is_none() {
            fields = Some(batch.fields.clone());
        }
        let cut = batch.cut;
        if batch.rows.is_empty() && !cut {
            break;
        }
        for row in batch.rows {
            let size = row_size(&row);
            if rows.len() as u64 >= limits.read_max_rows || bytes + size > limits.read_max_bytes {
                truncated = true;
                break 'fetch;
            }
            bytes += size;
            rows.push(row);
        }
        if cut {
            truncated = true;
            break;
        }
    }
    let fields = fields.unwrap_or_default();
    // The columns' type names, in one query (design section 20, item 6).
    limit_to_what_is_left(conn, limits, ends).await.map_err(failed)?;
    let (pairs, oids, typmods) = type_arrays(fields.iter().map(|f| (f.type_oid, f.type_modifier)));
    let mut type_names: HashMap<(u32, i32), String> = HashMap::new();
    if !pairs.is_empty() {
        let named = conn
            .catalog_query(
                "SELECT pg_catalog.format_type(t.o, t.m) FROM ROWS FROM (pg_catalog.unnest($1::pg_catalog.oid[]), pg_catalog.unnest($2::pg_catalog.int4[])) WITH ORDINALITY AS t(o, m, n) ORDER BY t.n",
                &[Some(&oids), Some(&typmods)],
            )
            .await
            .map_err(failed)?;
        for (i, pair) in pairs.iter().enumerate() {
            let name = named.rows.get(i).and_then(|r| r[0].clone()).unwrap_or_else(|| pair.0.to_string());
            type_names.insert(*pair, name);
        }
    }
    // The check follows the last read: a function in the query may have changed a setting,
    // and then the texts above could be in another form than the one Chopmark promises.
    if let Some(why) = conn.settings_changed().await.map_err(failed)? {
        return Err(Refusal(format!("Chopmark refused the read: {why}.")));
    }
    // Which tables with row-level security the statement used (design section 33). It comes
    // after the closing checks: the rows are good by now, whatever becomes of this question.
    let hidden = crate::engine::postgres::row_security::read_note(conn, limits.lock_timeout_ms, ends).await;
    if conn.is_open() && conn.transaction_status() != b'I' {
        conn.execute("ROLLBACK").await.map_err(failed)?;
    }
    let row_count = rows.len();
    let mut note = if truncated {
        format!("Only the first {row_count} rows are shown (limits: {} rows, {} bytes). Narrow the query.", limits.read_max_rows, limits.read_max_bytes)
    } else {
        "Cells are Postgres text; null is a missing value, distinct from empty text.".to_string()
    };
    if let Some(hidden) = hidden {
        note.push(' ');
        note.push_str(&hidden);
    }
    let result = ReadResult {
        columns: fields
            .iter()
            .map(|f| ReadColumn { name: f.name.clone(), type_name: type_names.get(&(f.type_oid, f.type_modifier)).cloned().unwrap_or_default() })
            .collect(),
        rows,
        row_count,
        truncated,
        note,
    };
    Ok((result, access))
}

/// The distinct (type oid, type modifier) pairs, in the order first seen, and the two
/// array texts that carry them to one query.
fn type_arrays(pairs: impl Iterator<Item = (u32, i32)>) -> (Vec<(u32, i32)>, String, String) {
    let mut distinct: Vec<(u32, i32)> = Vec::new();
    for pair in pairs {
        if !distinct.contains(&pair) {
            distinct.push(pair);
        }
    }
    let oids = distinct.iter().map(|p| p.0.to_string()).collect::<Vec<_>>().join(",");
    let typmods = distinct.iter().map(|p| p.1.to_string()).collect::<Vec<_>>().join(",");
    (distinct, format!("{{{oids}}}"), format!("{{{typmods}}}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notices_the_advisory_lock_functions_however_they_are_written() {
        for sql in [
            "SELECT pg_catalog.pg_advisory_xact_lock(1)",
            "select PG_TRY_ADVISORY_LOCK(1, 2)",
            "SELECT pg_catalog.\"pg_advisory_lock_shared\"(7)",
            "SELECT pg_advisory_unlock_all()",
            "SELECT x FROM t WHERE pg_try_advisory_xact_lock_shared(x)",
        ] {
            assert!(calls_advisory_lock(sql), "{sql}");
        }
        // Named in a string or a comment only: refused too (ruling R6-NAME-CHECK-1).
        for sql in ["SELECT 'pg_advisory_lock(1)'", "SELECT 1 -- pg_advisory_lock(1)"] {
            assert!(calls_advisory_lock(sql), "{sql}");
        }
        for sql in ["SELECT advisory_note FROM public.notes", "SELECT 'pg_advisory notes'"] {
            assert!(!calls_advisory_lock(sql), "{sql}");
        }
    }

    #[test]
    fn r_emit_1_notices_the_message_function_however_it_is_written() {
        for sql in [
            "SELECT pg_logical_emit_message(false, 'p', 'm')",
            "select PG_LOGICAL_EMIT_MESSAGE(false, 'p', 'm', true)",
            "SELECT pg_catalog.\"pg_logical_emit_message\"(true, 'p', 'm')",
            "SELECT pg_catalog . /* a note */ pg_logical_emit_message (false, 'p', x) FROM public.t",
        ] {
            assert!(calls_emit_message(sql), "{sql}");
        }
        // Named in a string or a comment only: refused too (ruling R6-NAME-CHECK-1).
        for sql in [
            "SELECT 'pg_logical_emit_message(false)'",
            "SELECT 1 -- pg_logical_emit_message",
            "SELECT U&\"pg_logical_emit_messag\\0065\"(false, 'p', 'm')",
            "SELECT query_to_xml('SELECT pg_logical_emit_message(false, ''p'', ''m'')', true, false, '')",
        ] {
            assert!(calls_emit_message(sql), "{sql}");
        }
        assert!(!calls_emit_message("SELECT message FROM public.notes"));
        // A first check, not a complete one: a name put together while the statement runs passes it.
        assert!(!calls_emit_message("SELECT query_to_xml('SELECT pg_logical_emit_' || 'message(false, ''p'', ''m'')', true, false, '')"));
    }

    #[test]
    fn r6_name_check_a_name_in_unicode_escapes_is_seen_whatever_the_escape_character() {
        for sql in [
            r#"SELECT U&"pg_cancel\005Fbackend"(0)"#,
            r#"SELECT pg_catalog.u&"\+000070g_cancel_backen\0064"(0)"#,
            r#"SELECT U&"pg!005Fcancel_backend" /* a note */ UESCAPE '!'(0)"#,
            r#"SELECT U&"pgz005Fcancel_backend" UESCAPE 'z'(0)"#,
            "SELECT U&\"pg\u{1}005Fcancel_backend\" UESCAPE '\u{1}'(0)",
            "SELECT U&\"pg\u{b}005Fcancel_backend\" UESCAPE '\u{b}'(0)",
            "SELECT U&\"pg\u{7f}+00005Fcancel_backend\" UESCAPE '\u{7f}'(0)",
            "SELECT U&\"pgé005Fcancel_backend\" UESCAPE 'é'(0)",
        ] {
            assert!(refused_name(sql).is_some_and(|why| why.contains("it names pg_cancel_backend")), "{sql}");
        }
        for sql in [r#"SELECT U&"own\0065r" FROM t"#, r#"SELECT U&"pg_cancel\00"#, r#"SELECT U&"pg_cancel\+00005"#, r#"SELECT U&""#, "SELECT U&\"größe\\0065\""] {
            assert_eq!(refused_name(sql), None, "{sql}");
        }
    }

    #[test]
    fn trims_one_trailing_semicolon_and_space() {
        assert_eq!(trim_query("  SELECT 1 ;  "), "SELECT 1");
        assert_eq!(trim_query("SELECT 1;;"), "SELECT 1;");
        assert_eq!(trim_query("SELECT ';'"), "SELECT ';'");
    }
}

#[cfg(test)]
mod type_name_tests {
    use super::type_arrays;

    #[test]
    fn type_names_are_asked_for_once_per_distinct_type() {
        // Design section 20, item 6: one query for every column's type name.
        let (pairs, oids, typmods) = type_arrays([(23, -1), (1043, 14), (23, -1), (1043, 24)].into_iter());
        assert_eq!(pairs, vec![(23, -1), (1043, 14), (1043, 24)]);
        assert_eq!(oids, "{23,1043,1043}");
        assert_eq!(typmods, "{-1,14,24}");
        assert_eq!(type_arrays(std::iter::empty()).0, vec![]);
    }
}
