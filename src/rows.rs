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

/// Sets the transaction's lock and statement time limits.
pub async fn set_local_timeouts(conn: &mut Conn, lock_timeout_ms: u64, statement_timeout_ms: u64) -> Result<(), PgError> {
    let lock = format!("{}ms", lock_timeout_ms.max(1));
    let statement = format!("{}ms", statement_timeout_ms.max(1));
    conn.query(
        "SELECT pg_catalog.set_config('lock_timeout', $1, true), pg_catalog.set_config('statement_timeout', $2, true)",
        &[Some(&lock), Some(&statement)],
    )
    .await?;
    Ok(())
}
