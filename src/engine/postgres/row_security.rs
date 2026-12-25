// What the agent is told about tables with row-level security (design section 33).
//
// Chopmark's reader does not bypass row-level security, so a read of such a table
// returns only the rows its policies show, which can be none. describe says it of the
// table, and read says it of the tables its statement used.
//
// The tables are found from the locks the read's own transaction holds: Postgres locks
// every table a statement names, also one the plan leaves out, one under a view and one
// a function reads, and keeps the lock until the transaction ends. The question follows
// the last FETCH, because a function takes its locks only when it runs.

use crate::pg::{Conn, PgError, QueryResult};
use crate::rows::set_local_timeouts;
use std::time::Duration;
use tokio::time::Instant;

/// The note of a table's entry in describe.
pub const DESCRIBE_NOTE: &str = "Row-level security is enabled on this table, so reads of it are filtered: read may return only the rows the table's policies show, which can be none. A result with no rows does not mean the table is empty, and a count is a count of the rows shown.";

/// How long past the read's time limit Chopmark's own clock waits for these questions. It is
/// shorter than READ_GRACE, so that a server that does not answer them costs the read its
/// names and not its rows.
const GRACE: Duration = Duration::from_millis(2500);

/// The time limit of the second question, asked only when the first one failed. The first can
/// have failed because the read's own time was used up, so this one has a time of its own.
const SECOND_QUESTION_MS: u64 = 1000;

/// The secured tables this transaction holds a lock on: whether the reader may select from
/// each directly, its schema and its name. A backend locks only tables of its own database,
/// so the process id is enough. row_security_active reads what holds now, not what the
/// transaction's snapshot shows, so a table secured between the snapshot and the statement
/// is found; the reader owns no table and does not bypass row-level security, so for it
/// active means enabled. The question is asked on a new connection, whose catalog caches are
/// empty, so most of its cost is planning: it is kept free of joins with the catalogs.
const USED_QUERY: &str = "SELECT pg_catalog.has_any_column_privilege(l.relation, 'SELECT') AND pg_catalog.has_schema_privilege(a.object_names[1], 'USAGE'), a.object_names[1], a.object_names[2]
 FROM pg_catalog.pg_locks l, LATERAL pg_catalog.pg_identify_object_as_address('pg_catalog.pg_class'::pg_catalog.regclass, l.relation, 0) a
 WHERE l.locktype = 'relation' AND l.pid = pg_catalog.pg_backend_pid() AND pg_catalog.row_security_active(l.relation)";

/// Every secured table of the database, in the same form.
const EVERY_QUERY: &str = "SELECT pg_catalog.has_any_column_privilege(c.oid, 'SELECT') AND pg_catalog.has_schema_privilege(n.oid, 'USAGE'), n.nspname, c.relname
 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE c.relrowsecurity";

/// Tables with row-level security enabled.
#[derive(Debug, Default, PartialEq)]
pub struct Secured {
    /// Those the reader was given, by name as a sentence shows it.
    given: Vec<String>,
    /// Whether there are others. They are never named.
    others: bool,
}

impl Secured {
    fn from(result: &QueryResult) -> Secured {
        let mut secured = Secured::default();
        for row in &result.rows {
            match (row[0].as_deref(), &row[1], &row[2]) {
                (Some("t"), Some(schema), Some(name)) => {
                    secured.given.push(format!("{}.{}", crate::sql::shown_name_unseen(schema), crate::sql::shown_name_unseen(name)));
                }
                _ => secured.others = true,
            }
        }
        // A table can be locked in more than one mode.
        secured.given.sort();
        secured.given.dedup();
        secured
    }

    fn is_empty(&self) -> bool {
        self.given.is_empty() && !self.others
    }

    /// The tables as a list in a sentence; `other` is said for those that are not named.
    fn list(&self, other: &str) -> String {
        let mut parts = self.given.clone();
        if self.others {
            parts.push(other.to_string());
        }
        match parts.split_last() {
            Some((last, rest)) if !rest.is_empty() => format!("{} and {last}", rest.join(", ")),
            Some((last, _)) => last.clone(),
            None => String::new(),
        }
    }
}

/// What a read's note adds for the secured tables its statement reached.
fn used_note(used: &Secured) -> Option<String> {
    if used.is_empty() {
        return None;
    }
    let (its, tables) = if used.given.len() + usize::from(used.others) == 1 { ("its", "the table is") } else { ("their", "the tables are") };
    let list = used.list(if used.given.is_empty() { "a table you were not given" } else { "another table you were not given" });
    Some(format!(
        "Row-level security is enabled on {list}, which this statement reaches: {its} policies may hide rows from this read. So a result with no rows does not mean {tables} empty, and a count may leave rows out."
    ))
}

/// What it adds when Chopmark could not tell which tables the statement used: `every` holds the
/// secured tables of the database, or None when that could not be read either.
fn broad_note(every: Option<&Secured>) -> Option<String> {
    let which = match every {
        // No table has row-level security, so nothing can be hidden by it.
        Some(every) if every.is_empty() => return None,
        Some(every) => {
            let list = every.list(if every.given.is_empty() { "a table you were not given" } else { "another table you were not given" });
            format!("Chopmark could not tell which tables this statement used. Row-level security is enabled on {list}")
        }
        None => "Chopmark could not tell which tables this statement used, or which tables have row-level security enabled".to_string(),
    };
    Some(format!(
        "{which}. If the statement used such a table, policies may hide rows from this read. So a result with no rows does not mean a table is empty, and a count may leave rows out."
    ))
}

async fn ask_used(conn: &mut Conn, lock_timeout_ms: u64, ends: Instant) -> Result<Secured, PgError> {
    let left = (ends.saturating_duration_since(Instant::now()).as_millis() as u64).max(1);
    set_local_timeouts(conn, lock_timeout_ms.min(left), left).await?;
    Ok(Secured::from(&conn.catalog_query(USED_QUERY, &[]).await?))
}

/// Asked in a transaction of its own: the failed question ended the read's.
async fn ask_every(conn: &mut Conn, lock_timeout_ms: u64) -> Result<Secured, PgError> {
    conn.execute("ROLLBACK").await?;
    conn.execute("BEGIN READ ONLY").await?;
    set_local_timeouts(conn, lock_timeout_ms.min(SECOND_QUESTION_MS), SECOND_QUESTION_MS).await?;
    let every = Secured::from(&conn.catalog_query(EVERY_QUERY, &[]).await?);
    conn.execute("ROLLBACK").await?;
    Ok(every)
}

/// What the read's note adds, or None when the statement used no table with row-level
/// security. Called in the read's transaction, after its rows are fetched and after
/// Chopmark's closing checks, so a failure here can undo neither: it changes only what the
/// note says. The caller ends the transaction; after a failure it is already ended, or the
/// connection is not to be used again (`Conn::is_open`).
pub async fn read_note(conn: &mut Conn, lock_timeout_ms: u64, ends: Instant) -> Option<String> {
    let until = ends + GRACE;
    if let Ok(Ok(used)) = tokio::time::timeout_at(until, ask_used(conn, lock_timeout_ms, ends)).await {
        return used_note(&used);
    }
    let every = if conn.is_open() { tokio::time::timeout_at(until, ask_every(conn, lock_timeout_ms)).await.ok().and_then(Result::ok) } else { None };
    broad_note(every.as_ref())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn secured(given: &[&str], others: bool) -> Secured {
        Secured { given: given.iter().map(|s| s.to_string()).collect(), others }
    }

    #[test]
    fn the_note_names_the_tables_the_reader_was_given_and_no_other() {
        assert_eq!(used_note(&secured(&[], false)), None);
        assert_eq!(
            used_note(&secured(&["public.notes"], false)).unwrap(),
            "Row-level security is enabled on public.notes, which this statement reaches: its policies may hide rows from this read. So a result with no rows does not mean the table is empty, and a count may leave rows out."
        );
        assert_eq!(
            used_note(&secured(&["public.a", "public.b", "public.c"], false)).unwrap(),
            "Row-level security is enabled on public.a, public.b and public.c, which this statement reaches: their policies may hide rows from this read. So a result with no rows does not mean the tables are empty, and a count may leave rows out."
        );
        assert_eq!(
            used_note(&secured(&[], true)).unwrap(),
            "Row-level security is enabled on a table you were not given, which this statement reaches: its policies may hide rows from this read. So a result with no rows does not mean the table is empty, and a count may leave rows out."
        );
        assert!(used_note(&secured(&["public.a"], true)).unwrap().contains("on public.a and another table you were not given, which this statement reaches: their policies"));
    }

    #[test]
    fn the_broader_note_says_that_chopmark_could_not_tell() {
        assert_eq!(broad_note(Some(&secured(&[], false))), None, "no table has row-level security");
        assert_eq!(
            broad_note(Some(&secured(&["public.a", "public.b"], false))).unwrap(),
            "Chopmark could not tell which tables this statement used. Row-level security is enabled on public.a and public.b. If the statement used such a table, policies may hide rows from this read. So a result with no rows does not mean a table is empty, and a count may leave rows out."
        );
        assert!(broad_note(None).unwrap().starts_with("Chopmark could not tell which tables this statement used, or which tables have row-level security enabled. If"));
    }

    #[test]
    fn a_table_that_was_not_given_comes_without_its_name() {
        let cell = |s: &str| Some(s.to_string());
        let result = QueryResult { rows: vec![vec![cell("t"), cell("public"), cell("Mixed Case")], vec![cell("f"), cell("public"), cell("secret")], vec![cell("t"), cell("public"), cell("Mixed Case")]], ..Default::default() };
        assert_eq!(Secured::from(&result), secured(&["public.\"Mixed Case\""], true));
    }
}
