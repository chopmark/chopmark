// Propose: the preview (design sections 5 and 23).
//
// One REPEATABLE READ transaction with short time limits, locked before it looks:
// the table and the chosen tables at the other end of its keys are locked, then the
// settings, the database, what the roles can reach and the table's support for the
// action are checked. Then, per action:
//   - update: read the target rows by primary key, whole rows in the one text form,
//     locking them; apply the updates; SET CONSTRAINTS ALL IMMEDIATE; read them again;
//   - insert (design section 23, D3 to D5, A1 to A5): check every column the agent
//     gave or left out (defaults that may run, sequences, keys that must be null);
//     count the sequence numbers the preview takes; insert each row (or, for an undo of
//     a delete, the whole deleted row, after checking that each sequence stands at or
//     past its value); SET CONSTRAINTS ALL IMMEDIATE; read the rows back whole;
//   - delete (D6, A5): read the rows whole by key; one DELETE for the whole key set,
//     returning every column; SET CONSTRAINTS ALL IMMEDIATE; confirm they are gone.
// Then the shape is read again, the transaction rolled back, and the shape read once
// more on a fresh snapshot. Nothing is committed here and no transaction is held open
// while waiting for a person.
//
// Section 15.1: the fixed session settings are set again for the transaction
// and checked before each image read and each write (code in the database
// could change them); the images are held to the size limit while they arrive; and a
// column another table references with an ON UPDATE action must come out of
// the preview unchanged, whoever changed it.

use crate::catalog::{
    Compatibility, DatabaseIdentity, TableInfo, TableSettings, compatibility, identity_difference, read_identity, read_installation_id, read_table,
    shape_difference, table_label, table_shape,
};
use crate::config::Limits;
use crate::defaults::{Filled, Judged, judge};
use crate::model::{Action, Change, ChangeColumn, Key, Operation, OrderedMap, RowImages, Status, TableName, key_text};
use crate::pg::{Cell, Conn, ConnInfo, OverBudget, PgError, RowBudget, row_size};
use crate::privileges::{Access, Expected, problems_sentence};
use crate::rows::{delete_rows, insert_row, insert_rows, key_from_row, select_rows, sequence_stands_past, set_local_timeouts, update_row};
use crate::util::{now_iso, uuid_v4};
use serde_json::Value;
use std::collections::HashMap;
use std::time::Duration;

pub use crate::refusal::{Refusal, json_string};
// The rows family's input and the neutral preview options keep their old paths (step R3).
pub use crate::engine::PreviewOptions;
pub use crate::engine::rows::PreviewInput;
#[cfg(test)]
use crate::engine::rows::parse_input;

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
    /// Counts the rows of an insert preview that leave a column fed by a sequence to the
    /// database, before any of them runs (design section 23, A3: maxSequenceValuesPerHour).
    /// Err is the refusal, a sentence that says when to try again.
    pub take_sequence_values: &'a (dyn Fn(u64) -> Result<(), String> + Sync),
}

/// Finds the table among those Chopmark was given. Agent text is only compared, never placed in SQL.
pub fn resolve_table<'a>(tables: &'a [TableSettings], requested: &Value) -> Result<&'a TableSettings, Refusal> {
    let Value::String(requested) = requested else { return Err(Refusal("Name the table as \"schema.table\".".into())) };
    if requested.is_empty() {
        return Err(Refusal("Name the table as \"schema.table\".".into()));
    }
    // Every reading of the text (design section 23.17, T5): as describe shows the table
    // (section 23.16, S5), and the schema and name joined as they are, as release 0.2 took
    // them. Two different tables never show the same, but one table's shown name can be
    // another's joined name ("A" and "\"A\"" in one schema), and "a.b".c and a."b.c" read
    // the same joined (design section 22.11): when the readings find more than one table,
    // Chopmark refuses and names them, never picks one.
    let mut found: Vec<&TableSettings> = Vec::new();
    for t in tables {
        let shown = table_label(&t.schema, &t.name) == *requested;
        let joined = format!("{}.{}", t.schema, t.name) == *requested;
        if (shown || joined) && !found.iter().any(|f| f.schema == t.schema && f.name == t.name) {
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
    let by_name: Vec<&TableSettings> = tables.iter().filter(|t| t.name == *requested || crate::sql::shown_name(&t.name) == *requested).collect();
    match by_name.len() {
        1 => Ok(by_name[0]),
        0 => Err(Refusal(format!("Table {} was not given to Chopmark. Use describe to see the tables it was given.", json_string(requested)))),
        _ => Err(Refusal(format!("More than one table given to Chopmark is named {}; name it as \"schema.table\".", json_string(requested)))),
    }
}

/// The operations with every column named by its exact name (design section 23.16, S5),
/// so that the record, the page and the apply all use the column's own name.
fn normalise_names(info: &TableInfo, operations: &[Operation]) -> Result<Vec<Operation>, Step> {
    // Each name is looked up in maps made once per table, and the duplicate check uses a set, so
    // the work grows with the names given, not with their square or with names times columns
    // (audit M7-54, ruling G2). Each map keeps the first column with a name, as `resolve_column`'s
    // search in the table's order finds it, so every answer is the same, byte for byte.
    let mut exact: std::collections::HashMap<&str, &str> = std::collections::HashMap::with_capacity(info.columns.len());
    let mut shown: std::collections::HashMap<String, &str> = std::collections::HashMap::with_capacity(info.columns.len());
    for c in &info.columns {
        exact.entry(c.name.as_str()).or_insert(c.name.as_str());
        shown.entry(crate::sql::shown_name(c.name.as_str())).or_insert(c.name.as_str());
    }
    let resolve = |text: &str| -> Result<Option<&str>, String> {
        match (exact.get(text).copied(), shown.get(text).copied()) {
            (Some(e), Some(s)) if e != s => Err(format!(
                "{} is the name of the column {} and how Chopmark shows the column {}; Chopmark will not guess which one is meant",
                json_string(text),
                crate::sql::shown_name(e),
                crate::sql::shown_name(s)
            )),
            (Some(e), _) => Ok(Some(e)),
            (None, Some(s)) => Ok(Some(s)),
            (None, None) => Ok(None),
        }
    };
    let rename = |n: usize, map: &OrderedMap<Cell>| -> Result<OrderedMap<Cell>, Step> {
        let mut out: Vec<(String, Cell)> = Vec::with_capacity(map.0.len());
        let mut taken: std::collections::HashSet<String> = std::collections::HashSet::with_capacity(map.0.len());
        for (k, v) in &map.0 {
            let name = resolve(k).map_err(|why| refuse(format!("Operation {n}: {why}.")))?.map(str::to_string).unwrap_or_else(|| k.clone());
            if !taken.insert(name.clone()) {
                return Err(refuse(format!("Operation {n} names the column {} twice.", crate::sql::shown_name(&name))));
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

/// What a refusal of an insert preview that took sequence numbers adds (design section
/// 23, A3): the numbers are not given back, as after any rolled-back insert.
pub const SEQUENCE_NOTE: &str = "Numbers may have been taken from the table's own sequence for this preview, as any rolled-back insert in Postgres takes them; nothing was written to a table.";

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
    // Ruling F3 of round P3: Postgres cancelling a statement before the preview's own time limits
    // are set is most likely a setting on the writer; said with the statements that list and
    // remove the role's settings.
    let role_hint = || crate::privileges::cancelled_check_sentence(&ctx.writer.user, &ctx.writer.database);
    let mut conn = Conn::connect(ctx.writer, "preview", Duration::from_secs(10)).await.map_err(|e| {
        let hint = if crate::privileges::cancelled(&e) { format!(". {}", role_hint()) } else { String::new() };
        Refusal(format!("Chopmark could not connect to the database to preview the change: {e}{hint}"))
    })?;
    conn.set_reply_timeout(Some(crate::pg::reply_deadline(ctx.limits.statement_timeout_ms.max(ctx.limits.lock_timeout_ms))));
    conn.set_catalog_budget(ctx.limits.catalog_max_bytes);
    let guard = crate::pg::CancelGuard::new(conn.cancel_key(), permit);
    let mut took = false;
    let mut own_limits = false;
    let result = preview_in(&mut conn, ctx, settings, input, &options, &mut took, &mut own_limits).await;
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
    result.map_err(|e| {
        let Refusal(said) = match e {
            Step::Refused(r) => r,
            Step::Db(e) if e.code() == Some("55P03") => Refusal("The target rows are locked by another session. Try again shortly.".into()),
            Step::Db(e) if e.code() == Some("40001") => Refusal("The target rows changed while the preview ran. Try again.".into()),
            Step::Db(e) if crate::privileges::cancelled(&e) && !own_limits => Refusal(format!("The preview failed: {e}. {}", role_hint())),
            Step::Db(PgError::Refused(why)) => Refusal(format!("The preview failed: {why}.")),
            Step::Db(e) => Refusal(format!("The preview failed: {e}")),
        };
        // A failed preview that took sequence numbers says so too (A3).
        Refusal(if took { format!("{said} {SEQUENCE_NOTE}") } else { said })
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

/// Why the table does not take the action, as a refusal. An update keeps release 0.2's words.
fn unsupported(label: &str, action: Action, reasons: &[String]) -> String {
    match action {
        Action::Update => format!("Table {label} is not supported: {}.", reasons.join("; ")),
        Action::Insert => format!("Rows cannot be inserted into {label}: {}. Nothing was proposed.", reasons.join("; ")),
        Action::Delete => format!("Rows cannot be deleted from {label}: {}. Nothing was proposed.", reasons.join("; ")),
    }
}

async fn preview_in(
    conn: &mut Conn,
    ctx: &PreviewContext<'_>,
    settings: &TableSettings,
    input: PreviewInput,
    options: &PreviewOptions,
    took: &mut bool,
    own_limits: &mut bool,
) -> Result<Change, Step> {
    let label = table_label(&settings.schema, &settings.name);
    // Lock before looking (design section 22.11). The transaction's snapshot is taken by
    // its first statement that needs one, and everything the preview decides is read
    // under that snapshot. So the table, and the chosen tables at the other end of its
    // foreign keys, are locked first, as a write would lock them: a change to their
    // definitions (a trigger, a rule, a constraint, an index, row security) is then
    // either committed and seen, or kept out until the preview ends. Neither SET LOCAL
    // nor LOCK takes the snapshot; the settings check after them does. The partners are
    // read first, outside the transaction; one added in between is refused below.
    let target = (settings.schema.clone(), settings.name.clone());
    let partners = key_partners(conn, &target, &ctx.expected.chosen).await?;
    conn.execute("BEGIN ISOLATION LEVEL REPEATABLE READ").await?;
    set_local_timeouts(conn, ctx.limits.lock_timeout_ms, ctx.limits.statement_timeout_ms).await?;
    // From here a statement timeout is Chopmark's own (ruling F3 of round P3).
    *own_limits = true;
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
    // The marker tables are checked from the catalogs before chopmark.installation is read
    // (design section 23.17, T4).
    let marker = crate::marker::lock_and_check(conn, "ACCESS SHARE").await?.differences;
    if !marker.is_empty() {
        return Err(refuse(format!("Chopmark will not read its marker tables: {}. Nothing was proposed.", crate::marker::sentence(&marker))));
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

    let action = input.action;
    let info = read_table(conn, &settings.schema, &settings.name).await?;
    let compat = compatibility(info.as_ref(), &ctx.expected.chosen);
    let support = compat.action(action);
    let info = match info {
        Some(info) if support.supported => info,
        _ => return Err(refuse(unsupported(&label, action, &support.reasons))),
    };
    // What init granted (design section 23, D2): a table set up by release 0.2 takes updates only.
    if let Some(why) = crate::catalog::not_granted(settings, action) {
        return Err(refuse(format!("{why}. Nothing was proposed.")));
    }
    if crate::catalog::chosen_partners(&info, &ctx.expected.chosen).iter().any(|p| !partners.contains(p)) {
        return Err(refuse(format!("A foreign key of {label} changed as the preview began. Nothing was proposed; try again.")));
    }
    if let Some(expected) = &options.expected_shape {
        let expected = crate::catalog::TableShape::from_record(expected).map_err(|e| refuse(format!("The applied change's record holds a table shape Chopmark cannot read ({e}). Nothing was proposed.")))?;
        if let Some(difference) = shape_difference(&expected, &table_shape(&info)) {
            return Err(refuse(format!("Stale: the table changed since the change was applied: {difference}.")));
        }
    }
    let pk_names: Vec<String> = info.primary_key.iter().map(|p| p.to_string()).collect();
    let mut input = input;
    if !options.exact_names {
        input.operations = normalise_names(&info, &input.operations)?;
    }

    let rows = match action {
        Action::Update => preview_update(conn, ctx, &info, &compat, &input, options).await?,
        Action::Insert => preview_insert(conn, ctx, settings, &info, &compat, &input, options, took).await?,
        Action::Delete => preview_delete(conn, ctx, &info, &input, options).await?,
    };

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
    // The defaults judged before the first insert must be the ones Postgres used: a domain's
    // default can change while the preview runs, with no lock on the table, and Postgres
    // builds each INSERT's defaults from the catalogs as they are then (design section
    // 23.16, S3).
    if action == Action::Insert
        && let Some(ran) = &ran
        && let Some(column) = defaults_difference(&info, ran)
    {
        return Err(refuse(format!(
            "The table's defaults changed while the preview ran: column \"{column}\" takes another default now than the one Chopmark judged. Nothing was proposed; try again."
        )));
    }

    // Whether the change could be undone, by the rules known now (design section 23.15, R10; the
    // value limit: section 34.2). The undo of an update names the values the update named, so the
    // limit that let the update through lets its undo through.
    let blocker = match action {
        Action::Update => None,
        Action::Insert => crate::engine::rows::undo_over_value_limit(&crate::engine::rows::undo_of_insert(&rows)),
        Action::Delete => undo_blocker(settings, &compat, &info, &rows),
    };
    let (undo_note, undo_summary) = match blocker {
        Some((full, short)) => (Some(full), Some(short)),
        None => (None, None),
    };

    // Dates and times without a zone that the clock filled are in UTC, the zone of
    // Chopmark's session; said with the zone an ordinary session gets (design section
    // 23.16, S7).
    let utc_columns: Vec<String> = info
        .columns
        .iter()
        .filter(|c| crate::defaults::time_without_zone(c) && rows.iter().any(|r| r.filled.get(c.name.as_str()).is_some_and(|how| how == "time")))
        .map(|c| c.name.to_string())
        .collect();
    let utc_times = if utc_columns.is_empty() {
        None
    } else {
        let (zone, zone_is_utc) = crate::catalog::ordinary_time_zone(conn).await?;
        Some(crate::model::UtcTimes { columns: utc_columns, zone, zone_is_utc })
    };

    let images: Vec<[&Vec<Cell>; 2]> = rows.iter().map(|r| [&r.before, &r.after]).collect();
    let image_bytes = crate::canonical::canonical_json(&serde_json::to_value(&images).expect("cells serialise")).len() as u64;
    if image_bytes > ctx.limits.max_image_bytes {
        return Err(refuse(format!(
            "The before and after images of this change are {image_bytes} bytes, more than the limit of {}. Split the change.",
            ctx.limits.max_image_bytes
        )));
    }

    let now = now_iso();
    let shape = crate::model::Shape::of(&table_shape(&info)).map_err(|e| refuse(format!("Chopmark could not record the table's shape: {e}.")))?;
    Ok(Change {
        format: 1,
        engine: None,
        id: uuid_v4(),
        kind: options.kind.to_string(),
        undo_of: options.undo_of.clone(),
        created_at: now.clone(),
        updated_at: now,
        database: identity,
        table: TableName { schema: info.schema.to_string(), name: info.name.to_string() },
        reason: input.reason.trim().to_string(),
        shape,
        columns: info.columns.iter().map(|c| ChangeColumn { name: c.name.to_string(), type_name: c.type_name.clone() }).collect(),
        primary_key: pk_names,
        action: Some(action),
        undo_note,
        undo_summary,
        utc_times,
        earlier_automatic_columns: Vec::new(),
        earlier_acknowledged_triggers: Vec::new(),
        earlier_accept_unseen_effects: false,
        operations: input.operations,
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
        closed: None,
    })
}

/// The first column whose effective default (its source, its stored tree, identity and
/// sequences) differs between two reads of the table, or None.
pub fn defaults_difference(before: &TableInfo, after: &TableInfo) -> Option<String> {
    for b in &before.columns {
        let Some(a) = after.columns.iter().find(|a| a.name == b.name) else { return Some(b.name.to_string()) };
        let same = a.identity == b.identity
            && a.default.source == b.default.source
            && a.default.tree == b.default.tree
            && a.default.text_only == b.default.text_only
            && a.default.sequences == b.default.sequences
            // Changed and changed back while the preview ran (design section 23.17, T9).
            && a.default.versions == b.default.versions;
        if !same {
            return Some(b.name.to_string());
        }
    }
    None
}

/// Checks that each key names every primary key column and nothing else, and that no
/// two operations name the same row (design section 23, A5).
fn check_keys(info: &TableInfo, keys: &[&Key]) -> Result<(), Step> {
    let label = table_label(info.schema.as_str(), info.name.as_str());
    let pk_names: Vec<String> = info.primary_key.iter().map(|p| p.to_string()).collect();
    let mut seen = std::collections::HashSet::new();
    for (i, key) in keys.iter().enumerate() {
        let n = i + 1;
        for column in key.keys() {
            if !pk_names.contains(column) {
                return Err(refuse(format!(
                    "Operation {n}: {} is not a primary key column of {label}. The primary key is ({}).",
                    json_string(column),
                    pk_names.join(", ")
                )));
            }
        }
        for pk in &pk_names {
            if !key.contains_key(pk) {
                return Err(refuse(format!("Operation {n}: the key must give every primary key column of {label}: ({}).", pk_names.join(", "))));
            }
        }
        let k = key_text(&pk_names, key);
        if !seen.insert(k.clone()) {
            return Err(refuse(format!("Two operations name the same row (primary key {k}). Give one operation per row.")));
        }
    }
    Ok(())
}

/// The rows by key, whole, read within the image limit; `limit` is what is left of it.
async fn read_images(conn: &mut Conn, info: &TableInfo, keys: &[Key], lock: bool, limit: u64, full_limit: u64) -> Result<Vec<Vec<Cell>>, Step> {
    settings_hold(conn).await?;
    conn.set_row_budget(Some(RowBudget { bytes: limit, over: OverBudget::Stop }));
    let read = select_rows(conn, info, keys, lock).await;
    conn.set_row_budget(None);
    let rows = match read {
        Ok(rows) => rows,
        Err(PgError::TooLarge(_)) => return Err(too_large(full_limit)),
        Err(e) if matches!(e.code(), Some("55P03") | Some("40001")) => return Err(Step::Db(e)),
        Err(e) => return Err(refuse(format!("The database refused to read the target rows: {e}"))),
    };
    // The check follows the read too: nothing in it may have changed a setting unseen.
    settings_hold(conn).await?;
    Ok(rows)
}

/// For an undo: the rows must still be exactly as the change left them (design section 6, promise 6).
fn check_expected_before(info: &TableInfo, by_key: &HashMap<String, Vec<Cell>>, expected_before: &HashMap<String, Vec<Cell>>) -> Result<(), Step> {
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
    Ok(())
}

async fn preview_update(
    conn: &mut Conn,
    ctx: &PreviewContext<'_>,
    info: &TableInfo,
    compat: &Compatibility,
    input: &PreviewInput,
    options: &PreviewOptions,
) -> Result<Vec<RowImages>, Step> {
    let label = table_label(info.schema.as_str(), info.name.as_str());
    let pk_names: Vec<String> = info.primary_key.iter().map(|p| p.to_string()).collect();
    // Check every operation against the catalog before any row is touched.
    check_keys(info, &input.operations.iter().map(|op| &op.key).collect::<Vec<_>>())?;
    for (i, op) in input.operations.iter().enumerate() {
        let n = i + 1;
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
    }

    // Before-images, locking the rows in primary-key order, no larger than the limit.
    let keys: Vec<_> = input.operations.iter().map(|op| op.key.clone()).collect();
    let limit = ctx.limits.max_image_bytes;
    let before_rows = read_images(conn, info, &keys, true, limit, limit).await?;
    let before_bytes: u64 = before_rows.iter().map(|r| row_size(r)).sum();
    let mut by_key: HashMap<String, Vec<Cell>> = HashMap::new();
    for row in &before_rows {
        by_key.insert(key_text(&pk_names, &key_from_row(info, row)), row.clone());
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
        check_expected_before(info, &by_key, expected_before)?;
    }

    // Apply the updates in primary-key order, then check deferred constraints.
    let ordered: Vec<(Vec<Cell>, Key)> =
        before_rows.iter().map(|row| (row.clone(), key_from_row(info, row))).filter(|(_, key)| op_by_key.contains_key(&key_text(&pk_names, key))).collect();
    let mut after_keys = Vec::new();
    for (_, key) in &ordered {
        let op = op_by_key[&key_text(&pk_names, key)];
        // Checked before every update, as before every read: code that ran for an earlier
        // row must not have changed how this row's texts are read (design section 15.1).
        settings_hold(conn).await?;
        match update_row(conn, info, key, &op.set).await {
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
    let after_rows = read_images(conn, info, &after_keys, false, limit.saturating_sub(before_bytes), limit).await?;
    let mut after_by_key: HashMap<String, Vec<Cell>> = HashMap::new();
    for row in after_rows {
        after_by_key.insert(key_text(&pk_names, &key_from_row(info, &row)), row);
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
        rows.push(RowImages { key, after_key, asked: op.set.clone(), before, after: after.clone(), filled: OrderedMap::default() });
    }
    Ok(rows)
}

/// Why Chopmark could not undo a delete of these rows, by the rules that would judge the
/// undo's insert of each whole row, or None (design section 23.15, R10): inserts not
/// possible on the table; more values than one change names (ruling R-UNDO-1); a value in a column that must be null in an inserted row (a key
/// out of reach); a number from a sequence that an undo may not give back, or whose
/// sequence the writer was not granted. Where a sequence stands is not judged here: it can
/// move on before the undo.
fn undo_blocker(settings: &TableSettings, compat: &Compatibility, info: &TableInfo, rows: &[RowImages]) -> Option<(String, String)> {
    let label = table_label(info.schema.as_str(), info.name.as_str());
    if let Err(reasons) = crate::catalog::action_state(compat, settings, Action::Insert) {
        return Some((format!("rows cannot be inserted into {label}: {}", reasons.join("; ")), format!("{label} does not take new rows through Chopmark")));
    }
    let columns: Vec<&str> = info.columns.iter().map(|c| c.name.as_str()).collect();
    let generated: Vec<bool> = info.columns.iter().map(|c| c.generated).collect();
    let deleted: Vec<&[Cell]> = rows.iter().map(|r| r.before.as_slice()).collect();
    if let Some(over) = crate::engine::rows::undo_over_value_limit(&crate::engine::rows::undo_of_delete(&columns, &generated, &deleted)) {
        return Some(over);
    }
    let pk_names: Vec<String> = info.primary_key.iter().map(|p| p.to_string()).collect();
    let judged: Vec<Judged> = info.columns.iter().map(judge).collect();
    for row in rows {
        let k = key_text(&pk_names, &row.key);
        for (i, c) in info.columns.iter().enumerate() {
            if c.generated || row.before.get(i).cloned().flatten().is_none() {
                continue;
            }
            let name = c.name.as_str();
            let shown = crate::sql::shown_name(name);
            if let Some(why) = compat.must_be_null(name) {
                return Some((
                    format!("column \"{name}\" of the row with primary key {k} holds a value, and an inserted row must hold null there: it is {why}"),
                    format!("column {shown} of {label} holds a value that a new row cannot hold"),
                ));
            }
            let j = &judged[i];
            if j.agent_may_give.is_err() {
                if let Err(why) = &j.undo_may_give {
                    return Some((
                        format!("column \"{name}\" of the row with primary key {k} holds a number from a sequence, which an undo cannot give back: {why}"),
                        format!("column {shown} of {label} takes numbers from a sequence that cannot give them back"),
                    ));
                }
                if let Some(seq) = &j.sequence
                    && let Some(why) = sequence_not_granted(settings, seq, false)
                {
                    return Some((format!("column \"{name}\" {why}"), format!("column {shown} of {label} takes numbers from a sequence Chopmark was not given")));
                }
            }
        }
    }
    None
}

/// Why the writer may not take from or read the sequence, as init granted it, or None
/// (design section 23.15, R11). `usage`: the preview calls nextval of it.
pub fn sequence_not_granted(settings: &TableSettings, seq: &crate::catalog::SequenceInfo, usage: bool) -> Option<String> {
    let held = settings.sequences.iter().find(|g| g.schema == seq.schema && g.name == seq.name);
    let enough = match held {
        Some(g) => !usage || g.privilege == "USAGE",
        None => false,
    };
    (!enough).then(|| {
        format!(
            "takes numbers from the sequence {}.{}, and init did not grant Chopmark's writer role what it needs on it (the column took its numbers from it after init ran, most likely). To grant it, run chopmark init --replace (with the same --dir)",
            crate::sql::quote_shown(&seq.schema),
            crate::sql::quote_shown(&seq.name)
        )
    })
}

/// One row an insert preview will write: the columns given, in column order, and how the
/// database fills each one left out.
struct InsertPlan {
    given: Vec<(usize, Cell)>,
    asked: OrderedMap<Cell>,
    filled: OrderedMap<String>,
}

#[allow(clippy::too_many_arguments)]
async fn preview_insert(
    conn: &mut Conn,
    ctx: &PreviewContext<'_>,
    settings: &TableSettings,
    info: &TableInfo,
    compat: &Compatibility,
    input: &PreviewInput,
    options: &PreviewOptions,
    took: &mut bool,
) -> Result<Vec<RowImages>, Step> {
    let label = table_label(info.schema.as_str(), info.name.as_str());
    let pk_names: Vec<String> = info.primary_key.iter().map(|p| p.to_string()).collect();
    let judged: Vec<Judged> = info.columns.iter().map(judge).collect();
    let whole = options.whole_row_keys.as_ref();
    let mut plans: Vec<InsertPlan> = Vec::new();
    let mut sequence_rows = 0u64;
    // Every column, given or left out, is judged before anything runs (design section 23,
    // D4, D5, A1 to A4).
    for (i, op) in input.operations.iter().enumerate() {
        let n = i + 1;
        let cells = op.insert.clone().unwrap_or_default();
        let mut given: Vec<(usize, Cell)> = Vec::new();
        for (column, value) in &cells.0 {
            let Some(index) = info.column_index(column) else {
                return Err(refuse(format!("Operation {n}: {label} has no column {}.", json_string(column))));
            };
            let c = &info.columns[index];
            if c.generated {
                return Err(refuse(format!("Operation {n}: column \"{column}\" is generated by the database and cannot be set.")));
            }
            if whole.is_none()
                && let Err(why) = &judged[index].agent_may_give
            {
                let left = match &judged[index].when_left_out {
                    Ok(_) => "Leave it out, and the database fills it.".to_string(),
                    Err(no) => format!("It cannot be left out either: {no}. So the agent cannot insert into {label}."),
                };
                return Err(refuse(format!("Operation {n}: column \"{column}\" cannot be given: {why}. {left}")));
            }
            if let Some(why) = compat.must_be_null(column)
                && value.is_some()
            {
                return Err(refuse(format!("Operation {n}: column \"{column}\" must be null in an inserted row: it is {why}.")));
            }
            given.push((index, value.clone()));
        }
        given.sort_by_key(|(i, _)| *i);
        let mut filled = OrderedMap::default();
        let mut takes = false;
        for (index, c) in info.columns.iter().enumerate() {
            let name = c.name.as_str();
            if cells.contains_key(name) {
                continue;
            }
            let j = &judged[index];
            if let Some(why) = compat.must_be_null(name)
                && !j.proven_null
            {
                return Err(refuse(format!("Operation {n}: column \"{name}\" must be given as null: it is {why}, and left out it would take its default.")));
            }
            match &j.when_left_out {
                Ok(f) => {
                    takes |= *f == Filled::Sequence;
                    filled.0.push((name.to_string(), f.as_str().to_string()));
                }
                Err(why) => {
                    let given = match &j.agent_may_give {
                        Ok(()) => "Give it a value.".to_string(),
                        Err(no) => format!("It cannot be given either: {no}. So the agent cannot insert into {label}."),
                    };
                    return Err(refuse(format!("Operation {n}: column \"{name}\" cannot be left to the database: {why}. {given}")));
                }
            }
        }
        if takes {
            sequence_rows += 1;
        }
        // The writer must hold what it needs on each sequence a column takes or gives a
        // number from, as init granted it (design section 23.15, R11).
        for (index, c) in info.columns.iter().enumerate() {
            let left = filled.get(c.name.as_str()).is_some_and(|f| f == "sequence");
            let given_number = given.iter().any(|(i, v)| *i == index && v.is_some()) && judged[index].agent_may_give.is_err();
            if !(left || given_number) {
                continue;
            }
            let Some(seq) = &judged[index].sequence else { continue };
            let usage = left && c.default.source == "column";
            if let Some(why) = sequence_not_granted(settings, seq, usage) {
                return Err(refuse(format!("Operation {n}: column \"{}\" {why}. Nothing was proposed.", c.name)));
            }
        }
        plans.push(InsertPlan { given, asked: cells, filled });
    }
    // Counted when the preview starts, whether it succeeds or not (A3).
    if sequence_rows > 0 {
        (ctx.take_sequence_values)(sequence_rows).map_err(refuse)?;
        *took = true;
    }
    // An undo of a delete gives each row back whole: its key must be free, and every value
    // in a column fed by a sequence must be one the sequence has handed out already (A3).
    // The keys are the deleted rows' own (design section 23.15, R5).
    if let Some(deleted_keys) = whole {
        settings_hold(conn).await?;
        let there = select_rows(conn, info, deleted_keys, false).await.map_err(Step::Db)?;
        if let Some(row) = there.first() {
            return Err(refuse(format!("Stale: a row with primary key {} is in {label} again.", key_text(&pk_names, &key_from_row(info, row)))));
        }
        for (i, plan) in plans.iter().enumerate() {
            let n = i + 1;
            for (index, value) in &plan.given {
                let (c, j) = (&info.columns[*index], &judged[*index]);
                let Some(value) = value else { continue };
                if j.agent_may_give.is_ok() {
                    continue;
                }
                if let Err(why) = &j.undo_may_give {
                    return Err(refuse(format!("Operation {n}: column \"{}\" cannot be given back: {why}. Nothing was proposed.", c.name)));
                }
                let Some(seq) = &j.sequence else { continue };
                settings_hold(conn).await?;
                if !sequence_stands_past(conn, &seq.oid, value).await.map_err(Step::Db)? {
                    return Err(refuse(format!(
                        "Stale: the sequence {}.{} of column \"{}\" does not stand at or past {}, the number the deleted row held, so it could hand that number out again (a crash, a reset or a number given by hand can leave a sequence behind). Chopmark never calls setval. Nothing was proposed.",
                        crate::sql::quote_shown(&seq.schema),
                        crate::sql::quote_shown(&seq.name),
                        c.name,
                        json_string(value)
                    )));
                }
            }
        }
    }

    let refused = |e: PgError| -> Step {
        if matches!(e.code(), Some("55P03") | Some("40001")) || e.conversation_lost() {
            Step::Db(e)
        } else {
            refuse(format!("The database refused the change in the preview: {e}"))
        }
    };
    let mut keys: Vec<Key> = Vec::new();
    let columns: Vec<usize> = plans.first().map(|p| p.given.iter().map(|(i, _)| *i).collect()).unwrap_or_default();
    let uniform = plans.iter().all(|p| p.given.iter().map(|(i, _)| *i).eq(columns.iter().copied()));
    if let Some(deleted_keys) = whole
        && uniform
        && !columns.is_empty()
        && plans.len() * columns.len() <= crate::rows::MAX_PARAMETERS
    {
        // An undo of a delete: the rows in one statement, so that a parent and its child
        // come back together whatever the order of their keys (design section 23.15, R4).
        let overriding = columns.iter().any(|i| !info.columns[*i].identity.is_empty());
        let values: Vec<Vec<Cell>> = plans.iter().map(|p| p.given.iter().map(|(_, v)| v.clone()).collect()).collect();
        settings_hold(conn).await?;
        let returned = insert_rows(conn, info, &columns, &values, overriding)
            .await
            .map_err(refused)?
            .ok_or_else(|| refuse("The insert did not return exactly one row per row in the preview.".into()))?;
        // Matched as a set: each deleted key exactly once.
        let mut wanted: Vec<String> = deleted_keys.iter().map(|k| key_text(&pk_names, k)).collect();
        for key in &returned {
            let k = key_text(&pk_names, key);
            let Some(at) = wanted.iter().position(|w| *w == k) else {
                return Err(refuse(format!("The insert returned the primary key {k}, which is not one of the deleted rows'.")));
            };
            wanted.remove(at);
        }
        keys = deleted_keys.clone();
    } else {
        // Each row in the order given: a later row may point at an earlier one.
        for (i, plan) in plans.iter().enumerate() {
            let n = i + 1;
            // OVERRIDING SYSTEM VALUE only when an identity column is given (A8).
            let overriding = plan.given.iter().any(|(index, _)| !info.columns[*index].identity.is_empty());
            settings_hold(conn).await?;
            match insert_row(conn, info, &plan.given, overriding).await.map_err(refused)? {
                Some(key) => {
                    if keys.iter().any(|k| key_text(&pk_names, k) == key_text(&pk_names, &key)) {
                        return Err(refuse(format!("Operation {n}: the insert returned the primary key {} twice.", key_text(&pk_names, &key))));
                    }
                    if let Some(deleted_keys) = whole
                        && deleted_keys.get(i).map(|k| key_text(&pk_names, k)) != Some(key_text(&pk_names, &key))
                    {
                        return Err(refuse(format!("Operation {n}: the insert returned the primary key {}, not the deleted row's.", key_text(&pk_names, &key))));
                    }
                    keys.push(key);
                }
                None => return Err(refuse(format!("Operation {n}: the insert did not return exactly one row in the preview."))),
            }
        }
    }
    if let Err(e) = conn.execute("SET CONSTRAINTS ALL IMMEDIATE").await {
        return Err(refuse(format!("The database refused the change in the preview: {e}")));
    }
    // That was the last statement that can run code in the database.
    settings_hold(conn).await?;
    let limit = ctx.limits.max_image_bytes;
    let after_rows = read_images(conn, info, &keys, false, limit, limit).await?;
    let mut after_by_key: HashMap<String, Vec<Cell>> = HashMap::new();
    for row in after_rows {
        after_by_key.insert(key_text(&pk_names, &key_from_row(info, &row)), row);
    }
    let mut rows = Vec::new();
    for (plan, key) in plans.into_iter().zip(keys) {
        let Some(after) = after_by_key.remove(&key_text(&pk_names, &key)) else {
            return Err(refuse(format!("The new row with primary key {} could not be read back after the insert.", key_text(&pk_names, &key))));
        };
        rows.push(RowImages { key: key.clone(), after_key: key, asked: plan.asked, before: Vec::new(), after, filled: plan.filled });
    }
    Ok(rows)
}

async fn preview_delete(conn: &mut Conn, ctx: &PreviewContext<'_>, info: &TableInfo, input: &PreviewInput, options: &PreviewOptions) -> Result<Vec<RowImages>, Step> {
    let label = table_label(info.schema.as_str(), info.name.as_str());
    let pk_names: Vec<String> = info.primary_key.iter().map(|p| p.to_string()).collect();
    // The same key twice is refused before anything runs (A5).
    check_keys(info, &input.operations.iter().map(|op| op.target()).collect::<Vec<_>>())?;
    let keys: Vec<Key> = input.operations.iter().map(|op| op.target().clone()).collect();
    let limit = ctx.limits.max_image_bytes;
    // The before-images, in primary-key order. Not locked with FOR UPDATE, which needs
    // UPDATE: the delete below locks them, and returns them whole to be compared.
    let before_rows = read_images(conn, info, &keys, false, limit, limit).await?;
    let mut by_key: HashMap<String, Vec<Cell>> = HashMap::new();
    for row in &before_rows {
        by_key.insert(key_text(&pk_names, &key_from_row(info, row)), row.clone());
    }
    for key in &keys {
        let k = key_text(&pk_names, key);
        if !by_key.contains_key(&k) {
            // An undo of an insert names rows the change inserted (design section 23.16, S8).
            if options.undo_of.is_some() {
                return Err(refuse(format!(
                    "Stale: the row with primary key {k} that the change inserted is no longer in {label}; it was deleted since, perhaps by an undo already. Nothing was proposed."
                )));
            }
            return Err(refuse(format!("No row of {label} has exactly the primary key text {k}. Give keys as the text Postgres shows for them.")));
        }
    }
    if let Some(expected_before) = &options.expected_before {
        check_expected_before(info, &by_key, expected_before)?;
    }
    // One DELETE for the whole key set (A5): a parent and its child in one change go
    // together, whatever the order of a key of the table onto itself.
    settings_hold(conn).await?;
    // The rows the delete returns are held to the limit while they arrive, as at apply
    // (design section 23.15, R8).
    conn.set_row_budget(Some(RowBudget { bytes: limit, over: OverBudget::Stop }));
    let deleted = delete_rows(conn, info, &keys).await;
    conn.set_row_budget(None);
    let deleted = match deleted {
        Ok(rows) => rows,
        Err(PgError::TooLarge(_)) => return Err(too_large(limit)),
        Err(e) if matches!(e.code(), Some("55P03") | Some("40001")) || e.conversation_lost() => return Err(Step::Db(e)),
        Err(e) => return Err(refuse(format!("The database refused the change in the preview: {e}"))),
    };
    check_deleted(&pk_names, info, &by_key, &deleted).map_err(|why| refuse(format!("The target rows changed while the preview ran ({why}). Try again.")))?;
    if let Err(e) = conn.execute("SET CONSTRAINTS ALL IMMEDIATE").await {
        return Err(refuse(format!("The database refused the change in the preview: {e}")));
    }
    // That was the last statement that can run code in the database.
    settings_hold(conn).await?;
    let left = read_images(conn, info, &keys, false, limit, limit).await?;
    if let Some(row) = left.first() {
        return Err(refuse(format!(
            "The row with primary key {} was still there after the delete in the preview.",
            key_text(&pk_names, &key_from_row(info, row))
        )));
    }
    Ok(before_rows
        .into_iter()
        .map(|before| {
            let key = key_from_row(info, &before);
            RowImages { key: key.clone(), after_key: key, asked: OrderedMap::default(), before, after: Vec::new(), filled: OrderedMap::default() }
        })
        .collect())
}

/// The rows a DELETE returned must be exactly the reviewed key set, each byte for byte
/// its before-image (A5). Err says what differs.
pub fn check_deleted(pk_names: &[String], info: &TableInfo, before: &HashMap<String, Vec<Cell>>, deleted: &[Vec<Cell>]) -> Result<(), String> {
    let mut seen = std::collections::HashSet::new();
    for row in deleted {
        let k = key_text(pk_names, &key_from_row(info, row));
        let Some(expected) = before.get(&k) else { return Err(format!("the delete removed a row with primary key {k}, which was not reviewed")) };
        if !seen.insert(k.clone()) {
            return Err(format!("the delete returned the row with primary key {k} twice"));
        }
        if let Some(i) = (0..expected.len().max(row.len())).find(|i| expected.get(*i) != row.get(*i)) {
            let column = info.columns.get(i).map(|c| c.name.to_string()).unwrap_or_default();
            return Err(format!("the row with primary key {k} differs in column \"{column}\""));
        }
    }
    if let Some(k) = before.keys().find(|k| !seen.contains(*k)) {
        return Err(format!("the row with primary key {k} was not deleted"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn settings(schema: &str, name: &str) -> TableSettings {
        TableSettings { schema: schema.into(), name: name.into(), actions: None, sequences: vec![] }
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
        assert_eq!(resolve_table(&dotted, &json!("\"a.b\".c")).unwrap().schema, "a.b");
        // Design section 23.17, T5: public."A" is the shown name of A and the joined name
        // of "A"; refused, naming both as describe shows them.
        let quoted = vec![settings("public", "A"), settings("public", "\"A\"")];
        let said = resolve_table(&quoted, &json!("public.\"A\"")).unwrap_err().0;
        assert!(said.contains("public.\"A\" and public.\"\"\"A\"\"\""), "{said}");
        assert_eq!(resolve_table(&quoted, &json!("public.\"\"\"A\"\"\"")).unwrap().name, "\"A\"");
        assert_eq!(resolve_table(&quoted, &json!("public.A")).unwrap().name, "A");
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

    #[test]
    fn takes_three_shapes_and_one_action_per_change() {
        // Design section 23, D1.
        let limits = Limits::default();
        let parse = |ops: Value| parse_input(Some(&json!("t")), Some(&json!("Ok.")), Some(&ops), &limits);
        let insert = parse(json!([{ "insert": { "id": "1", "note": null } }, { "insert": {} }])).unwrap();
        assert_eq!(insert.action, Action::Insert);
        assert_eq!(insert.operations[0].insert.as_ref().unwrap().0, vec![("id".to_string(), Some("1".to_string())), ("note".to_string(), None)]);
        assert_eq!(serde_json::to_string(&insert.operations[1]).unwrap(), r#"{"insert":{}}"#);
        let delete = parse(json!([{ "delete": { "id": "1" } }])).unwrap();
        assert_eq!(delete.action, Action::Delete);
        assert_eq!(serde_json::to_string(&delete.operations[0]).unwrap(), r#"{"delete":{"id":"1"}}"#);
        // An update keeps release 0.2's form in the record.
        let update = parse(json!([{ "key": { "id": "1" }, "set": { "v": "x" } }])).unwrap();
        assert_eq!(serde_json::to_string(&update.operations[0]).unwrap(), r#"{"key":{"id":"1"},"set":{"v":"x"}}"#);
        let err = |ops: Value| parse(ops).unwrap_err().0;
        assert_eq!(
            err(json!([{ "delete": { "id": "1" } }, { "key": { "id": "2" }, "set": { "v": "x" } }])),
            "Every operation of one change must be the same action: operation 1 is a delete and operation 2 is an update. Propose them as separate changes."
        );
        assert!(err(json!([{ "insert": { "id": "1" }, "set": { "v": "x" } }])).starts_with("Operation 1 mixes the forms"));
        assert!(err(json!([{ "delete": { "id": "1" }, "key": { "id": "1" } }])).starts_with("Operation 1 mixes the forms"));
        assert_eq!(err(json!([{ "delete": { "id": 1 } }])), "Operation 1: primary key values must be text.");
        assert_eq!(err(json!([{ "insert": { "v": 1 } }])), "Operation 1: values must be text or null.");
        assert_eq!(err(json!([{ "insert": "x" }])), "Operation 1: \"insert\" must map each column to text or null.");
        assert_eq!(err(json!([{ "insert": { "v": "a\u{0}" } }])), "Operation 1: Postgres text cannot hold the NUL character.");
    }

    #[test]
    fn a_delete_returns_exactly_the_reviewed_rows_or_says_what_differs() {
        // Design section 23, A5.
        use crate::catalog::{ColumnInfo, DefaultInfo, TableInfo, TypeSupport};
        let column = |name: &str| ColumnInfo {
            name: crate::sql::Ident::from_catalog(name.into()),
            type_oid: "25".into(),
            type_name: "text".into(),
            not_null: false,
            generated: false,
            support: TypeSupport { supported: true, reason: None },
            identity: String::new(),
            default: DefaultInfo::default(),
        };
        let info = TableInfo {
            schema: crate::sql::Ident::from_catalog("public".into()),
            name: crate::sql::Ident::from_catalog("t".into()),
            oid: "1".into(),
            relkind: "r".into(),
            is_partition: false,
            persistence: "p".into(),
            row_security: false,
            force_row_security: false,
            rules: vec![],
            columns: vec![column("id"), column("v")],
            primary_key: vec![crate::sql::Ident::from_catalog("id".into())],
            triggers: vec![],
            referenced_by: vec![],
            foreign_keys: vec![],
            key_reach: vec![],
            generated_from: vec![],
            code: vec![],
            extension_code: vec![],
            relatives: vec![],
            code_search_stopped: vec![],
            code_events: vec![],
            code_search_stopped_events: vec![],
            statistics: vec![],
            partition_key_types: vec![],
        };
        let pk = vec!["id".to_string()];
        let row = |id: &str, v: &str| vec![Some(id.to_string()), Some(v.to_string())];
        let before: HashMap<String, Vec<Cell>> = [(r#"["1"]"#.to_string(), row("1", "a")), (r#"["2"]"#.to_string(), row("2", "b"))].into_iter().collect();
        assert_eq!(check_deleted(&pk, &info, &before, &[row("2", "b"), row("1", "a")]), Ok(()));
        assert_eq!(check_deleted(&pk, &info, &before, &[row("1", "a")]), Err(r#"the row with primary key ["2"] was not deleted"#.to_string()));
        assert_eq!(check_deleted(&pk, &info, &before, &[row("1", "a"), row("2", "c")]), Err(r#"the row with primary key ["2"] differs in column "v""#.to_string()));
        assert!(check_deleted(&pk, &info, &before, &[row("1", "a"), row("2", "b"), row("3", "x")]).unwrap_err().contains("which was not reviewed"));
        assert!(check_deleted(&pk, &info, &before, &[row("1", "a"), row("1", "a")]).unwrap_err().contains("twice"));
    }
}
