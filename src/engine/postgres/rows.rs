// SQL for reading and updating target rows.
//
// Identifiers come only from the catalog (`Ident`) and are quoted by sql.rs.
// Every value, including primary key texts, travels as a parameter. Rows are
// found with typed equality on the primary key (so the index is used) and
// then matched to a key by the exact text of the primary key, so a key given
// as '01' never matches the row whose key is 1. Whole rows are read in the
// one text form: each column as Postgres sends it, never cast to text.

use crate::catalog::TableInfo;
use crate::model::{Key, OrderedMap};
use crate::pg::{Cell, Conn, PgError};
use crate::sql::{qualified, quote_ident};

pub fn key_from_row(info: &TableInfo, row: &[Cell]) -> Key {
    OrderedMap(
        info.primary_key
            .iter()
            .map(|pk| {
                let i = info.column_index(pk.as_str()).unwrap_or(usize::MAX);
                (pk.to_string(), row.get(i).cloned().flatten().unwrap_or_default())
            })
            .collect(),
    )
}

/// Reads whole rows by primary key, in primary-key order; with `for_update`,
/// locks them in that order.
pub async fn select_rows(conn: &mut Conn, info: &TableInfo, keys: &[Key], for_update: bool) -> Result<Vec<Vec<Cell>>, PgError> {
    if keys.is_empty() {
        return Ok(Vec::new());
    }
    let mut values: Vec<Option<&str>> = Vec::new();
    let mut disjuncts = Vec::new();
    for key in keys {
        let mut parts = Vec::new();
        for pk in &info.primary_key {
            values.push(key.get(pk.as_str()).map(|s| s.as_str()));
            parts.push(format!("{} = ${}", quote_ident(pk), values.len()));
        }
        disjuncts.push(format!("({})", parts.join(" AND ")));
    }
    let columns: Vec<String> = info.columns.iter().map(|c| quote_ident(&c.name)).collect();
    let order: Vec<String> = info.primary_key.iter().map(quote_ident).collect();
    let sql = format!(
        "SELECT {} FROM ONLY {} WHERE {} ORDER BY {}{}",
        columns.join(", "),
        qualified(&info.schema, &info.name),
        disjuncts.join(" OR "),
        order.join(", "),
        if for_update { " FOR UPDATE" } else { "" }
    );
    Ok(conn.query(&sql, &values).await?.rows)
}

/// Updates one row: only the asked columns, where the primary key matches.
/// Returns the primary key texts of the updated row, or None when not exactly
/// one row was affected.
pub async fn update_row(conn: &mut Conn, info: &TableInfo, key: &Key, set: &OrderedMap<Cell>) -> Result<Option<Key>, PgError> {
    let mut values: Vec<Option<&str>> = Vec::new();
    let mut assignments = Vec::new();
    for column in &info.columns {
        if let Some(value) = set.get(column.name.as_str()) {
            values.push(value.as_deref());
            assignments.push(format!("{} = ${}", quote_ident(&column.name), values.len()));
        }
    }
    if assignments.is_empty() {
        return Err(PgError::Refused("An update with no asked columns reached the database layer.".into()));
    }
    let mut conditions = Vec::new();
    for pk in &info.primary_key {
        values.push(key.get(pk.as_str()).map(|s| s.as_str()));
        conditions.push(format!("{} = ${}", quote_ident(pk), values.len()));
    }
    let returning: Vec<String> = info.primary_key.iter().map(quote_ident).collect();
    let sql = format!(
        "UPDATE ONLY {} SET {} WHERE {} RETURNING {}",
        qualified(&info.schema, &info.name),
        assignments.join(", "),
        conditions.join(" AND "),
        returning.join(", ")
    );
    let result = conn.query(&sql, &values).await?;
    if result.affected() != 1 || result.rows.len() != 1 {
        return Ok(None);
    }
    Ok(Some(OrderedMap(info.primary_key.iter().zip(&result.rows[0]).map(|(pk, v)| (pk.to_string(), v.clone().unwrap_or_default())).collect())))
}

/// Inserts one row (design section 23, D3): the given columns, by index into the table's
/// columns, each a parameter; every other column is left to the database. With
/// `overriding`, OVERRIDING SYSTEM VALUE, so that a given identity column keeps the given
/// value (only when an identity column is given; A8). Returns the new row's primary key
/// texts, or None when not exactly one row came back.
pub async fn insert_row(conn: &mut Conn, info: &TableInfo, given: &[(usize, Cell)], overriding: bool) -> Result<Option<Key>, PgError> {
    let returning: Vec<String> = info.primary_key.iter().map(quote_ident).collect();
    let table = qualified(&info.schema, &info.name);
    let values: Vec<Option<&str>> = given.iter().map(|(_, v)| v.as_deref()).collect();
    let sql = if given.is_empty() {
        format!("INSERT INTO {table} DEFAULT VALUES RETURNING {}", returning.join(", "))
    } else {
        let names: Vec<String> = given.iter().map(|(i, _)| quote_ident(&info.columns[*i].name)).collect();
        let places: Vec<String> = (1..=given.len()).map(|n| format!("${n}")).collect();
        format!(
            "INSERT INTO {table} ({}){} VALUES ({}) RETURNING {}",
            names.join(", "),
            if overriding { " OVERRIDING SYSTEM VALUE" } else { "" },
            places.join(", "),
            returning.join(", ")
        )
    };
    let result = conn.query(&sql, &values).await?;
    if result.affected() != 1 || result.rows.len() != 1 {
        return Ok(None);
    }
    Ok(Some(OrderedMap(info.primary_key.iter().zip(&result.rows[0]).map(|(pk, v)| (pk.to_string(), v.clone().unwrap_or_default())).collect())))
}

/// The most parameters one statement may carry in Postgres's protocol.
pub const MAX_PARAMETERS: usize = 65535;

/// Inserts whole rows in one statement (design section 23.15, R4), so that a key of the
/// table onto itself is checked once every row is there: `columns` are indexes into the
/// table's columns, the same for every row, and `rows` the texts in that order. Returns
/// the new rows' primary keys, or None when not exactly one row came back per row given.
/// The caller keeps rows times columns within MAX_PARAMETERS.
pub async fn insert_rows(conn: &mut Conn, info: &TableInfo, columns: &[usize], rows: &[Vec<Cell>], overriding: bool) -> Result<Option<Vec<Key>>, PgError> {
    let returning: Vec<String> = info.primary_key.iter().map(quote_ident).collect();
    let names: Vec<String> = columns.iter().map(|i| quote_ident(&info.columns[*i].name)).collect();
    let mut values: Vec<Option<&str>> = Vec::new();
    let mut tuples = Vec::new();
    for row in rows {
        let mut places = Vec::new();
        for cell in row {
            values.push(cell.as_deref());
            places.push(format!("${}", values.len()));
        }
        tuples.push(format!("({})", places.join(", ")));
    }
    let sql = format!(
        "INSERT INTO {} ({}){} VALUES {} RETURNING {}",
        qualified(&info.schema, &info.name),
        names.join(", "),
        if overriding { " OVERRIDING SYSTEM VALUE" } else { "" },
        tuples.join(", "),
        returning.join(", ")
    );
    let result = conn.query(&sql, &values).await?;
    if result.affected() != rows.len() as u64 || result.rows.len() != rows.len() {
        return Ok(None);
    }
    Ok(Some(
        result
            .rows
            .iter()
            .map(|r| OrderedMap(info.primary_key.iter().zip(r).map(|(pk, v)| (pk.to_string(), v.clone().unwrap_or_default())).collect()))
            .collect(),
    ))
}

/// Deletes the rows with these keys in one statement (design section 23, A5), and
/// returns each deleted row whole, in the one text form, to be compared with the review.
pub async fn delete_rows(conn: &mut Conn, info: &TableInfo, keys: &[Key]) -> Result<Vec<Vec<Cell>>, PgError> {
    if keys.is_empty() {
        return Ok(Vec::new());
    }
    let mut values: Vec<Option<&str>> = Vec::new();
    let mut disjuncts = Vec::new();
    for key in keys {
        let mut parts = Vec::new();
        for pk in &info.primary_key {
            values.push(key.get(pk.as_str()).map(|s| s.as_str()));
            parts.push(format!("{} = ${}", quote_ident(pk), values.len()));
        }
        disjuncts.push(format!("({})", parts.join(" AND ")));
    }
    let columns: Vec<String> = info.columns.iter().map(|c| quote_ident(&c.name)).collect();
    let sql = format!("DELETE FROM ONLY {} WHERE {} RETURNING {}", qualified(&info.schema, &info.name), disjuncts.join(" OR "), columns.join(", "));
    Ok(conn.query(&sql, &values).await?.rows)
}

/// Whether the sequence already stands at or past `value` (design section 23, A3): every
/// number it hands out from now on is past it, so a row given that value cannot collide
/// with a later one. False when the sequence has handed out nothing since it was made or
/// reset (pg_sequence_last_value is null then), and when it is not found. Read with the
/// writer's SELECT or USAGE on the sequence, which init grants. Chopmark never calls setval.
pub async fn sequence_stands_past(conn: &mut Conn, sequence_oid: &str, value: &str) -> Result<bool, PgError> {
    let result = conn
        .query(
            "SELECT CASE WHEN v.last IS NULL THEN false WHEN s.seqincrement > 0 THEN v.last >= $2::pg_catalog.int8 ELSE v.last <= $2::pg_catalog.int8 END
               FROM pg_catalog.pg_sequence s
              CROSS JOIN LATERAL (SELECT pg_catalog.pg_sequence_last_value(s.seqrelid) AS last) v
              WHERE s.seqrelid = $1::pg_catalog.oid",
            &[Some(sequence_oid), Some(value)],
        )
        .await?;
    Ok(result.rows.first().and_then(|r| r[0].as_deref()) == Some("t"))
}

/// Sets the transaction's lock and statement time limits. With SET LOCAL, which takes no
/// snapshot, so that a transaction can set them and then lock a table before its
/// snapshot is taken (design section 22.11). The values are Chopmark's own numbers.
pub async fn set_local_timeouts(conn: &mut Conn, lock_timeout_ms: u64, statement_timeout_ms: u64) -> Result<(), PgError> {
    conn.execute(&format!("SET LOCAL lock_timeout = '{}ms'; SET LOCAL statement_timeout = '{}ms'", lock_timeout_ms.max(1), statement_timeout_ms.max(1)))
        .await?;
    Ok(())
}

/// Locks each table in ROW EXCLUSIVE MODE, the lock an UPDATE takes, so that no change
/// to its definition (a trigger, a rule, a constraint, an index, row security) can be
/// committed while this transaction runs, and any such change already under way is
/// waited for. LOCK takes no snapshot. A table the role may not lock (or that is gone)
/// is skipped, through a savepoint, and returned in the second list; a lock that is not
/// granted within lock_timeout is an error (55P03). Design section 22.11.
pub async fn lock_tables(conn: &mut Conn, tables: &[(String, String)]) -> Result<(Vec<(String, String)>, Vec<(String, String)>), PgError> {
    let (mut locked, mut skipped) = (Vec::new(), Vec::new());
    for (schema, name) in tables {
        let target = crate::sql::qualified(&crate::sql::Ident::from_catalog(schema.clone()), &crate::sql::Ident::from_catalog(name.clone()));
        conn.execute("SAVEPOINT chopmark_lock").await?;
        match conn.execute(&format!("LOCK TABLE ONLY {target} IN ROW EXCLUSIVE MODE")).await {
            Ok(_) => {
                conn.execute("RELEASE SAVEPOINT chopmark_lock").await?;
                locked.push((schema.clone(), name.clone()));
            }
            Err(e) if e.code() == Some("55P03") || e.conversation_lost() => return Err(e),
            Err(_) => {
                conn.execute("ROLLBACK TO SAVEPOINT chopmark_lock").await?;
                conn.execute("RELEASE SAVEPOINT chopmark_lock").await?;
                skipped.push((schema.clone(), name.clone()));
            }
        }
    }
    Ok((locked, skipped))
}
