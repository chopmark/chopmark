// Propose: the preview (design section 5).
//
// One REPEATABLE READ transaction with short time limits: read the target rows
// by primary key, whole rows in the one text form, locking them; apply the
// updates; SET CONSTRAINTS ALL IMMEDIATE; read the rows again; roll back; read
// the table's shape again on a fresh snapshot.
// Nothing is committed here and no transaction is held open while waiting for
// a person.
//
// Section 15.1: the fixed session settings are set again for the transaction
// and checked before each image read and each update (code in the database
// could change them); the images are held to the size limit while they arrive; and a
// column another table references with an ON UPDATE action must come out of
// the preview unchanged, whoever changed it.

use crate::catalog::{
    DatabaseIdentity, TableSettings, TableShape, compatibility, identity_difference, read_identity, read_installation_id, read_table, shape_difference,
    table_label, table_shape,
};
use crate::config::Limits;
use crate::privileges::{Access, Expected, problems_sentence};
use crate::model::{Change, ChangeColumn, Operation, OrderedMap, RowImages, Status, TableName, key_text};
use crate::pg::{Cell, Conn, ConnInfo, OverBudget, PgError, RowBudget, row_size};
use crate::rows::{key_from_row, select_rows, set_local_timeouts, update_row};
use crate::util::{now_iso, uuid_v4};
use serde_json::Value;
use std::collections::HashMap;
use std::time::Duration;

/// A proposal Chopmark refuses, with a reason meant for the agent and the person.
#[derive(Debug)]
pub struct Refusal(pub String);

impl From<String> for Refusal {
    fn from(s: String) -> Refusal {
        Refusal(s)
    }
}

pub const MAX_REASON_LENGTH: usize = 500;

pub struct PreviewContext<'a> {
    pub writer: &'a ConnInfo,
    pub tables: &'a [TableSettings],
    pub limits: &'a Limits,
    /// The database Chopmark was set up for; the preview's own connection must reach it.
    pub database: &'a DatabaseIdentity,
    /// What the roles may reach, checked again in the preview's transaction (design section 16.1).
    pub expected: &'a Expected,
    /// Told what the roles can reach, each time it is checked.
    pub on_access: &'a (dyn Fn(&Access) + Sync),
}

#[derive(Debug)]
pub struct PreviewInput {
    pub table: Value,
    pub reason: String,
    pub operations: Vec<Operation>,
}

pub struct PreviewOptions {
    pub kind: &'static str,
    pub undo_of: Option<String>,
    /// For undo: the rows must still be exactly these (keyed by primary key text), or the proposal is stale.
    pub expected_before: Option<HashMap<String, Vec<Cell>>>,
    /// For undo: the table must still have this shape.
    pub expected_shape: Option<TableShape>,
    /// For undo: the table, as (schema, name), found by the pair and never by a joined
    /// "schema.table" text, which two tables can share (design section 22.11).
    pub table: Option<(String, String)>,
}

fn js_length(s: &str) -> usize {
    s.encode_utf16().count()
}

/// Checks the shape of the agent's input (interface section 7).
/// The reason for a change, as propose and propose_undo take it: text, not
/// empty, at most MAX_REASON_LENGTH characters (design section 17, finding 4).
pub fn parse_reason(reason: Option<&Value>) -> Result<String, Refusal> {
    let reason = match reason {
        Some(Value::String(r)) if !r.trim().is_empty() => r.clone(),
        _ => return Err(Refusal("Give one sentence of reason for the change.".into())),
    };
    if js_length(&reason) > MAX_REASON_LENGTH {
        return Err(Refusal(format!("The reason is longer than {MAX_REASON_LENGTH} characters; give one sentence.")));
    }
    Ok(reason)
}

pub fn parse_input(table: Option<&Value>, reason: Option<&Value>, operations: Option<&Value>, limits: &Limits) -> Result<PreviewInput, Refusal> {
    let reason = parse_reason(reason)?;
    let ops = match operations {
        Some(Value::Array(ops)) if !ops.is_empty() => ops,
        _ => return Err(Refusal("Give at least one operation.".into())),
    };
    if ops.len() as u64 > limits.max_rows {
        return Err(Refusal(format!(
            "A change may touch at most {} rows; this one has {} operations. Split it into smaller changes.",
            limits.max_rows,
            ops.len()
        )));
    }
    let mut parsed = Vec::new();
    for (i, op) in ops.iter().enumerate() {
        let n = i + 1;
        let (Some(Value::Object(key)), Some(Value::Object(set))) = (op.get("key"), op.get("set")) else {
            return Err(Refusal(format!("Operation {n} must have \"key\" (primary key column to text) and \"set\" (column to text or null).")));
        };
        let mut k = Vec::new();
        for (column, value) in key {
            let Value::String(text) = value else { return Err(Refusal(format!("Operation {n}: primary key values must be text."))) };
            k.push((column.clone(), text.clone()));
        }
        let mut s = Vec::new();
        for (column, value) in set {
            match value {
                Value::String(text) => s.push((column.clone(), Some(text.clone()))),
                Value::Null => s.push((column.clone(), None)),
                _ => return Err(Refusal(format!("Operation {n}: values must be text or null."))),
            }
        }
        if k.iter().any(|(_, v)| v.contains('\0')) || s.iter().any(|(_, v)| v.as_deref().is_some_and(|t| t.contains('\0'))) {
            return Err(Refusal(format!("Operation {n}: Postgres text cannot hold the NUL character.")));
        }
        parsed.push(Operation { key: OrderedMap(k), set: OrderedMap(s) });
    }
    Ok(PreviewInput { table: table.cloned().unwrap_or(Value::Null), reason, operations: parsed })
}

/// Finds the table among those Chopmark was given. Agent text is only compared, never placed in SQL.
pub fn resolve_table<'a>(tables: &'a [TableSettings], requested: &Value) -> Result<&'a TableSettings, Refusal> {
    let Value::String(requested) = requested else { return Err(Refusal("Name the table as \"schema.table\".".into())) };
    if requested.is_empty() {
        return Err(Refusal("Name the table as \"schema.table\".".into()));
    }
    let exact: Vec<&TableSettings> = tables.iter().filter(|t| table_label(&t.schema, &t.name) == *requested).collect();
    match exact.len() {
        1 => return Ok(exact[0]),
        0 => {}
        // "a.b".c and a."b.c" read the same (design section 22.11): never pick one.
        _ => {
            return Err(Refusal(format!(
                "More than one table given to Chopmark reads as {} (a schema or table name holds a dot). Chopmark will not guess which one is meant.",
                json_string(requested)
            )));
        }
    }
    let by_name: Vec<&TableSettings> = tables.iter().filter(|t| t.name == *requested).collect();
    match by_name.len() {
        1 => Ok(by_name[0]),
        0 => Err(Refusal(format!("Table {} was not given to Chopmark. Use describe to see the tables it was given.", json_string(requested)))),
        _ => Err(Refusal(format!("More than one table given to Chopmark is named {}; name it as \"schema.table\".", json_string(requested)))),
    }
}

/// A string as JSON shows it, for quoting agent text in messages.
pub fn json_string(s: &str) -> String {
    let mut out = String::new();
    crate::canonical::write_string(s, &mut out);
    out
}

/// `permit` is the preview's slot of maxConcurrentDatabaseWork. When Chopmark stops
/// waiting (the conversation was lost, or the request was dropped), it cancels the
/// preview's statement before the slot is given back, as for a read (design section 22.4).
pub async fn preview_change(
    ctx: &PreviewContext<'_>,
    input: PreviewInput,
    options: PreviewOptions,
    permit: Option<tokio::sync::OwnedSemaphorePermit>,
) -> Result<Change, Refusal> {
    let settings = match &options.table {
        Some((schema, name)) => ctx
            .tables
            .iter()
            .find(|t| t.schema == *schema && t.name == *name)
            .ok_or_else(|| Refusal(format!("Table {} is no longer given to Chopmark.", json_string(&table_label(schema, name)))))?,
        None => resolve_table(ctx.tables, &input.table)?,
    };
    let mut conn = Conn::connect(ctx.writer, "preview", Duration::from_secs(10))
        .await
        .map_err(|e| Refusal(format!("Chopmark could not connect to the database to preview the change: {e}")))?;
    conn.set_reply_timeout(Some(crate::pg::reply_deadline(ctx.limits.statement_timeout_ms.max(ctx.limits.lock_timeout_ms))));
    conn.set_catalog_budget(ctx.limits.catalog_max_bytes);
    let guard = crate::pg::CancelGuard::new(conn.cancel_key(), permit);
    let result = preview_in(&mut conn, ctx, settings, input, &options).await;
    if conn.is_open() && conn.transaction_status() != b'I' {
        let _ = conn.execute("ROLLBACK").await;
    }
    if conn.is_open() {
        conn.close().await;
        guard.done();
    } else {
        // A lost conversation may leave the statement running: cancel it first.
        conn.destroy();
        guard.cancel().await;
    }
    result.map_err(|e| match e {
        Step::Refused(r) => r,
        Step::Db(e) if e.code() == Some("55P03") => Refusal("The target rows are locked by another session. Try again shortly.".into()),
        Step::Db(e) if e.code() == Some("40001") => Refusal("The target rows changed while the preview ran. Try again.".into()),
        Step::Db(PgError::Refused(why)) => Refusal(format!("The preview failed: {why}.")),
        Step::Db(e) => Refusal(format!("The preview failed: {e}")),
    })
}

/// The chosen tables at the other end of the table's foreign keys, read outside any
/// transaction (a catalog query), so that they can be locked before the preview's
/// snapshot is taken (design section 22.11).
async fn key_partners(conn: &mut Conn, target: &(String, String), chosen: &[(String, String)]) -> Result<Vec<(String, String)>, PgError> {
    let name = crate::sql::qualified(&crate::sql::Ident::from_catalog(target.0.clone()), &crate::sql::Ident::from_catalog(target.1.clone()));
    let rows = conn
        .catalog_query(
            "SELECT DISTINCT n.nspname::pg_catalog.text, c.relname::pg_catalog.text
               FROM (SELECT pg_catalog.to_regclass($1)::pg_catalog.oid AS oid) r
               JOIN pg_catalog.pg_constraint con ON con.contype = 'f' AND (con.conrelid = r.oid OR con.confrelid = r.oid)
               JOIN pg_catalog.pg_class c ON c.oid = CASE WHEN con.conrelid = r.oid THEN con.confrelid ELSE con.conrelid END
               JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
              ORDER BY 1, 2",
            &[Some(&name)],
        )
        .await?
        .rows;
    Ok(rows
        .iter()
        .map(|r| (r[0].clone().unwrap_or_default(), r[1].clone().unwrap_or_default()))
        .filter(|p| p != target && chosen.contains(p))
        .collect())
}

enum Step {
    Refused(Refusal),
    Db(PgError),
}

impl From<Refusal> for Step {
    fn from(r: Refusal) -> Step {
        Step::Refused(r)
    }
}

impl From<PgError> for Step {
    fn from(e: PgError) -> Step {
        Step::Db(e)
    }
}

fn refuse(message: String) -> Step {
    Step::Refused(Refusal(message))
}

/// The fixed settings must still hold before an image is read or an update sent.
async fn settings_hold(conn: &mut Conn) -> Result<(), Step> {
    match conn.settings_changed().await? {
        Some(why) => Err(refuse(format!("Chopmark refused the preview: {why}."))),
        None => Ok(()),
    }
}

fn too_large(limit: u64) -> Step {
    refuse(format!("The before and after images of this change are more than the limit of {limit} bytes. Split the change."))
}

async fn preview_in(
    conn: &mut Conn,
    ctx: &PreviewContext<'_>,
    settings: &TableSettings,
    input: PreviewInput,
    options: &PreviewOptions,
) -> Result<Change, Step> {
    let label = table_label(&settings.schema, &settings.name);
    // Lock before looking (design section 22.11). The transaction's snapshot is taken by
    // its first statement that needs one, and everything the preview decides is read
    // under that snapshot. So the table, and the chosen tables at the other end of its
    // foreign keys, are locked first, as an UPDATE would lock them: a change to their
    // definitions (a trigger, a rule, a constraint, an index, row security) is then
    // either committed and seen, or kept out until the preview ends. Neither SET LOCAL
    // nor LOCK takes the snapshot; the settings check after them does. The partners are
    // read first, outside the transaction; one added in between is refused below.
    let target = (settings.schema.clone(), settings.name.clone());
    let partners = key_partners(conn, &target, &ctx.expected.chosen).await?;
    conn.execute("BEGIN ISOLATION LEVEL REPEATABLE READ").await?;
    set_local_timeouts(conn, ctx.limits.lock_timeout_ms, ctx.limits.statement_timeout_ms).await?;
    let mut to_lock = vec![target.clone()];
    to_lock.extend(partners.iter().cloned());
    crate::rows::lock_tables(conn, &to_lock).await?;
    if let Some(why) = conn.fix_settings_for_transaction().await? {
        return Err(refuse(format!("Chopmark refused the preview: {why}.")));
    }

    // The database this connection reaches, read here, not taken on trust (design section 16.1).
    let (mut identity, _, standby) = read_identity(conn, ctx.writer).await?;
    if standby {
        return Err(refuse(format!("{}. Nothing was proposed.", crate::catalog::standby_sentence(&identity.label))));
    }
    identity.installation_id = read_installation_id(conn).await?;
    if let Some(difference) = identity_difference(ctx.database, &identity) {
        return Err(refuse(format!(
            "The preview reached {}, which is not the database Chopmark was set up for ({}): {difference}. Nothing was proposed.",
            identity.label, ctx.database.label
        )));
    }

    // What the roles can reach, again (a grant made since serve started counts here).
    let access = ctx.expected.check(conn).await?;
    (ctx.on_access)(&access);
    if !access.problems.is_empty() {
        return Err(refuse(problems_sentence(&access.problems)));
    }

    let info = read_table(conn, &settings.schema, &settings.name).await?;
    let compat = compatibility(info.as_ref(), &ctx.expected.chosen);
    let info = match info {
        Some(info) if compat.supported => info,
        _ => return Err(refuse(format!("Table {label} is not supported: {}.", compat.reasons.join("; ")))),
    };
    if crate::catalog::chosen_partners(&info, &ctx.expected.chosen).iter().any(|p| !partners.contains(p)) {
        return Err(refuse(format!("A foreign key of {label} changed as the preview began. Nothing was proposed; try again.")));
    }
    if let Some(expected) = &options.expected_shape
        && let Some(difference) = shape_difference(expected, &table_shape(&info))
    {
        return Err(refuse(format!("Stale: the table changed since the change was applied: {difference}.")));
    }
    let pk_names: Vec<String> = info.primary_key.iter().map(|p| p.to_string()).collect();

    // Check every operation against the catalog before any row is touched.
    let mut seen = std::collections::HashSet::new();
    for (i, op) in input.operations.iter().enumerate() {
        let n = i + 1;
        for column in op.key.keys() {
            if !pk_names.contains(column) {
                return Err(refuse(format!(
                    "Operation {n}: {} is not a primary key column of {label}. The primary key is ({}).",
                    json_string(column),
                    pk_names.join(", ")
                )));
            }
        }
        for pk in &pk_names {
            if !op.key.contains_key(pk) {
                return Err(refuse(format!("Operation {n}: the key must give every primary key column of {label}: ({}).", pk_names.join(", "))));
            }
        }
        if op.set.is_empty() {
            return Err(refuse(format!("Operation {n}: \"set\" names no column.")));
        }
        for column in op.set.keys() {
            let Some(index) = info.column_index(column) else {
                return Err(refuse(format!("Operation {n}: {label} has no column {}.", json_string(column))));
            };
            if info.columns[index].generated {
                return Err(refuse(format!("Operation {n}: column \"{column}\" is generated by the database and cannot be set.")));
            }
            if let Some(locked) = compat.locked(column) {
                return Err(refuse(format!("Operation {n}: column \"{column}\" cannot be changed: it is {locked}.")));
            }
        }
        let k = key_text(&pk_names, &op.key);
        if !seen.insert(k.clone()) {
            return Err(refuse(format!("Two operations name the same row (primary key {k}). Give one operation per row.")));
        }
    }

    // Before-images, locking the rows in primary-key order, no larger than the limit.
    let keys: Vec<_> = input.operations.iter().map(|op| op.key.clone()).collect();
    let limit = ctx.limits.max_image_bytes;
    settings_hold(conn).await?;
    conn.set_row_budget(Some(RowBudget { bytes: limit, over: OverBudget::Stop }));
    let before_read = select_rows(conn, &info, &keys, true).await;
    conn.set_row_budget(None);
    let before_rows = match before_read {
        Ok(rows) => rows,
        Err(PgError::TooLarge(_)) => return Err(too_large(limit)),
        Err(e) if matches!(e.code(), Some("55P03") | Some("40001")) => return Err(Step::Db(e)),
        Err(e) => return Err(refuse(format!("The database refused to read the target rows: {e}"))),
    };
    let before_bytes: u64 = before_rows.iter().map(|r| row_size(r)).sum();
    let mut by_key: HashMap<String, Vec<Cell>> = HashMap::new();
    for row in &before_rows {
        by_key.insert(key_text(&pk_names, &key_from_row(&info, row)), row.clone());
    }
    let mut op_by_key: HashMap<String, &Operation> = HashMap::new();
    for op in &input.operations {
        let k = key_text(&pk_names, &op.key);
        if !by_key.contains_key(&k) {
            return Err(refuse(format!("No row of {label} has exactly the primary key text {k}. Give keys as the text Postgres shows for them.")));
        }
        op_by_key.insert(k, op);
    }
    if let Some(expected_before) = &options.expected_before {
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
                let column = info.columns.get(i).map(|c| c.name.to_string()).unwrap_or_default();
                return Err(refuse(format!(
                    "Stale: the row with primary key {k} changed since the change was applied: column \"{column}\" was {} and is now {}.",
                    show(cells.get(i)),
                    show(actual.get(i))
                )));
            }
        }
    }

    // Apply the updates in primary-key order, then check deferred constraints.
    let ordered: Vec<(Vec<Cell>, crate::model::Key)> =
        before_rows.iter().map(|row| (row.clone(), key_from_row(&info, row))).filter(|(_, key)| op_by_key.contains_key(&key_text(&pk_names, key))).collect();
    let mut after_keys = Vec::new();
    for (_, key) in &ordered {
        let op = op_by_key[&key_text(&pk_names, key)];
        // Checked before every update, as before every read: code that ran for an earlier
        // row must not have changed how this row's texts are read (design section 15.1).
        settings_hold(conn).await?;
        match update_row(conn, &info, key, &op.set).await {
            Ok(Some(after_key)) => after_keys.push(after_key),
            Ok(None) => return Err(refuse(format!("The row with primary key {} could not be updated in the preview.", key_text(&pk_names, key)))),
            Err(e) => return Err(refuse(format!("The database refused the change in the preview: {e}"))),
        }
    }
    if let Err(e) = conn.execute("SET CONSTRAINTS ALL IMMEDIATE").await {
        return Err(refuse(format!("The database refused the change in the preview: {e}")));
    }
    // That was the last statement that can run code in the database.
    settings_hold(conn).await?;

    // After-images, as Postgres produced them, within what is left of the limit.
    conn.set_row_budget(Some(RowBudget { bytes: limit.saturating_sub(before_bytes), over: OverBudget::Stop }));
    let after_read = select_rows(conn, &info, &after_keys, false).await;
    conn.set_row_budget(None);
    let after_rows = match after_read {
        Ok(rows) => rows,
        Err(PgError::TooLarge(_)) => return Err(too_large(limit)),
        Err(e) => return Err(refuse(format!("The database refused to read the rows after the update: {e}"))),
    };
    // The check follows the last read too: nothing in that read may have changed a setting unseen.
    settings_hold(conn).await?;
    let mut after_by_key: HashMap<String, Vec<Cell>> = HashMap::new();
    for row in after_rows {
        after_by_key.insert(key_text(&pk_names, &key_from_row(&info, &row)), row);
    }
    let mut rows = Vec::new();
    for ((before, key), after_key) in ordered.into_iter().zip(after_keys) {
        let Some(after) = after_by_key.get(&key_text(&pk_names, &after_key)) else {
            return Err(refuse(format!("The row with primary key {} could not be read back after the update.", key_text(&pk_names, &key))));
        };
        // A column another table references with an ON UPDATE action must not change,
        // whatever changes it (a generated column, here): the cascade would write rows
        // nobody reviews.
        for (column, why) in &compat.locked_columns {
            if let Some(i) = info.column_index(column)
                && before.get(i) != after.get(i)
            {
                return Err(refuse(format!(
                    "The database changed column \"{column}\" in the preview (it is generated, most likely), and it is {why}. Chopmark refuses the change."
                )));
            }
        }
        let op = op_by_key[&key_text(&pk_names, &key)];
        rows.push(RowImages { key, after_key, asked: op.set.clone(), before, after: after.clone() });
    }
    // The shape again, after the last statement that can run code (design section 19,
    // item 3): the code that ran in the preview must be the code stored for the review.
    // A change to it seen in this transaction refuses the preview rather than leaving it
    // to go stale.
    let ran = read_table(conn, &settings.schema, &settings.name).await?;
    if let Some(difference) = ran.as_ref().map_or(Some("the table was dropped".to_string()), |ran| shape_difference(&table_shape(&info), &table_shape(ran))) {
        return Err(refuse(format!("The table changed while the preview ran: {difference}. Nothing was proposed; try again.")));
    }
    conn.execute("ROLLBACK").await?;
    // And once more on a fresh snapshot, taken after the preview's transaction ended:
    // the preview's own snapshot predates what other sessions committed while it ran,
    // such as a function given another owner (design section 20, item 4).
    conn.execute("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY").await?;
    set_local_timeouts(conn, ctx.limits.lock_timeout_ms, ctx.limits.statement_timeout_ms).await?;
    let ran = read_table(conn, &settings.schema, &settings.name).await?;
    conn.execute("COMMIT").await?;
    if let Some(difference) = ran.as_ref().map_or(Some("the table was dropped".to_string()), |ran| shape_difference(&table_shape(&info), &table_shape(ran))) {
        return Err(refuse(format!("The table changed while the preview ran: {difference}. Nothing was proposed; try again.")));
    }

    let images: Vec<[&Vec<Cell>; 2]> = rows.iter().map(|r| [&r.before, &r.after]).collect();
    let image_bytes = crate::canonical::canonical_json(&serde_json::to_value(&images).expect("cells serialise")).len() as u64;
    if image_bytes > ctx.limits.max_image_bytes {
        return Err(refuse(format!(
            "The before and after images of this change are {image_bytes} bytes, more than the limit of {}. Split the change.",
            ctx.limits.max_image_bytes
        )));
    }

    let now = now_iso();
    Ok(Change {
        format: 1,
        id: uuid_v4(),
        kind: options.kind.to_string(),
        undo_of: options.undo_of.clone(),
        created_at: now.clone(),
        updated_at: now,
        database: identity,
        table: TableName { schema: info.schema.to_string(), name: info.name.to_string() },
        reason: input.reason.trim().to_string(),
        shape: table_shape(&info),
        columns: info.columns.iter().map(|c| ChangeColumn { name: c.name.to_string(), type_name: c.type_name.clone() }).collect(),
        primary_key: pk_names,
        earlier_automatic_columns: Vec::new(),
        earlier_acknowledged_triggers: Vec::new(),
        earlier_accept_unseen_effects: false,
        operations: input.operations,
        rows,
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
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn settings(schema: &str, name: &str) -> TableSettings {
        TableSettings { schema: schema.into(), name: name.into() }
    }

    #[test]
    fn resolves_tables_by_full_or_unique_name_only() {
        let tables = vec![settings("public", "items"), settings("public", "orders"), settings("audit", "orders")];
        assert_eq!(resolve_table(&tables, &json!("items")).unwrap().name, "items");
        assert_eq!(resolve_table(&tables, &json!("audit.orders")).unwrap().schema, "audit");
        assert!(resolve_table(&tables, &json!("orders")).unwrap_err().0.contains("More than one table"));
        assert_eq!(
            resolve_table(&tables, &json!("public.items\"; DROP TABLE items; --")).unwrap_err().0,
            "Table \"public.items\\\"; DROP TABLE items; --\" was not given to Chopmark. Use describe to see the tables it was given."
        );
        assert!(resolve_table(&tables, &json!(42)).is_err());
        // Design section 22.11: two tables whose names, joined, read the same are never guessed between.
        let dotted = vec![settings("a.b", "c"), settings("a", "b.c")];
        assert!(resolve_table(&dotted, &json!("a.b.c")).unwrap_err().0.contains("Chopmark will not guess"));
    }

    #[test]
    fn checks_the_shape_of_the_input() {
        let limits = Limits { max_rows: 2, ..Limits::default() };
        let op = json!([{ "key": { "id": "1" }, "set": { "v": "x", "n": null } }]);
        let ok = parse_input(Some(&json!("t")), Some(&json!("Fix it.")), Some(&op), &limits).unwrap();
        assert_eq!(ok.operations[0].set.0, vec![("n".to_string(), None), ("v".to_string(), Some("x".to_string()))]);
        let err = |reason: Value, ops: Value| parse_input(Some(&json!("t")), Some(&reason), Some(&ops), &limits).unwrap_err().0;
        assert_eq!(err(json!("  "), op.clone()), "Give one sentence of reason for the change.");
        assert_eq!(err(json!("x".repeat(501)), op.clone()), "The reason is longer than 500 characters; give one sentence.");
        assert_eq!(err(json!("Ok."), json!([])), "Give at least one operation.");
        assert!(err(json!("Ok."), json!([op[0], op[0], op[0]])).starts_with("A change may touch at most 2 rows; this one has 3 operations."));
        assert_eq!(err(json!("Ok."), json!([{ "key": { "id": 1 }, "set": {} }])), "Operation 1: primary key values must be text.");
        assert_eq!(err(json!("Ok."), json!([{ "key": { "id": "1" }, "set": { "v": true } }])), "Operation 1: values must be text or null.");
        assert_eq!(
            err(json!("Ok."), json!([{ "key": { "id": "1" }, "set": { "v": "a\u{0}b" } }])),
            "Operation 1: Postgres text cannot hold the NUL character."
        );
        assert!(err(json!("Ok."), json!([{ "key": { "id": "1" } }])).starts_with("Operation 1 must have \"key\""));
    }
}
