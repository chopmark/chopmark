// describe on MySQL: what the agent is told about each chosen table, read from
// information_schema as the writer (plan 6.3, decision 2: the reader cannot see triggers).
// The answer has Postgres's form, without what MySQL has no use for: no extensions, and
// nothing granted to everyone (MySQL has no PUBLIC, A-D4).

use super::catalog::{insert_note, read_table, support, type_refusal};
use super::conn;
use super::engine::MySqlEngine;
use super::sql::{shown_name, table_label};
use super::wire::CancelGuard;
use crate::engine::{ActionState, Described, FieldSummary, ObjectSummary, Work, answer_text};
use crate::model::Action;
use crate::refusal::Refusal;
use serde::Serialize;

#[derive(Serialize)]
struct DescribeColumn {
    name: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    unseen: Vec<String>,
    #[serde(rename = "type")]
    type_name: String,
    nullable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    primary_key: Option<bool>,
    changeable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    note: Option<String>,
    #[serde(rename = "insert", skip_serializing_if = "Option::is_none")]
    on_insert: Option<String>,
    /// For a column the read does not take (ruling G1: a virtual generated column), why.
    #[serde(skip_serializing_if = "Option::is_none")]
    read: Option<&'static str>,
}

/// What describe says of a virtual generated column (rulings G1, H1), so the agent knows before it
/// asks: the read does not take it, and a change's rows do not show it.
const NOT_READ: &str = "not taken by the read: a virtual generated column, which MySQL computes on every read, at a cost Chopmark cannot bound; Chopmark never reads it, so a change's rows do not show it";

#[derive(Serialize)]
struct DescribeAction {
    possible: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    reasons: Vec<String>,
}

#[derive(Serialize)]
struct DescribeActions {
    update: DescribeAction,
    insert: DescribeAction,
    delete: DescribeAction,
}

#[derive(Serialize)]
struct DescribeTable {
    table: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    unseen: Vec<String>,
    supported: bool,
    reasons: Vec<String>,
    actions: DescribeActions,
    primary_key: Vec<String>,
    columns: Vec<DescribeColumn>,
    /// The expressions of the table's owner that MySQL computes when it writes the table's rows
    /// (rulings H3, H4), named; only for a table that has any.
    #[serde(skip_serializing_if = "Option::is_none")]
    computed_on_write: Option<String>,
}

#[derive(Serialize)]
struct DescribeLimits {
    rows_per_change: u64,
    read_rows: u64,
    read_bytes: u64,
    read_timeout_ms: u64,
}

#[derive(Serialize)]
struct Describe {
    database: String,
    engine: &'static str,
    tables: Vec<DescribeTable>,
    limits: DescribeLimits,
    how_to_change: &'static str,
}

pub async fn describe(engine: &MySqlEngine, work: Work<'_>, cancel_when_dropped: bool) -> Result<Described, Refusal> {
    let _permit = work.permit;
    let limits = work.limits;
    let mut c = conn::open(&engine.writer, limits.lock_timeout_ms, super::preview::reply_deadline(limits.statement_timeout_ms))
        .await
        .map_err(|e| Refusal(format!("Could not read the catalogs: {e}")))?;
    c.set_budgets(conn::catalog_budgets(limits.catalog_max_bytes));
    let guard = cancel_when_dropped.then(|| CancelGuard::new(Some(c.cancel_key()), None, engine.writer_control.clone()));
    let mut read = Vec::new();
    // What the narrow read checks of each table (narrow.rs), read at the same look.
    let mut for_read = Vec::new();
    let mut failed = None;
    for settings in &engine.tables {
        let both = async {
            let info = read_table(&mut c, &settings.schema, &settings.name).await?;
            let shape = super::catalog::read_for_read(&mut c, &settings.schema, &settings.name).await?;
            Ok::<_, super::wire::WireError>((info, shape))
        };
        match both.await {
            Ok((info, shape)) => {
                read.push((settings, info));
                for_read.push(((settings.schema.clone(), settings.name.clone()), shape));
            }
            Err(e) => {
                failed = Some(e);
                break;
            }
        }
    }
    c.close().await;
    if let Some(guard) = guard {
        guard.done();
    }
    if let Some(e) = failed {
        return Err(Refusal(format!("Could not read the catalogs: {}", super::conn::catalog_said(&e, limits.catalog_max_bytes))));
    }
    engine.remember_shapes(for_read.into_iter());
    let own = engine.own_definers();
    let mut tables = Vec::new();
    let mut objects = Vec::new();
    for (settings, info) in &read {
        let s = support(info.as_ref(), &engine.chosen, &own);
        let state = |action: Action| {
            let mut reasons = s.reasons_for(action);
            if reasons.is_empty()
                && let Some(why) = super::preview::not_granted(settings, action)
            {
                reasons.push(why);
            }
            reasons
        };
        let mut actions_page: Vec<ActionState> = Vec::new();
        for action in Action::ALL {
            let reasons = state(action);
            actions_page.push(ActionState {
                possible: reasons.is_empty(),
                reasons: reasons.iter().map(|text| crate::engine::Reason { text: text.clone(), trigger: s.triggers.iter().find(|(t, _)| t == text).map(|(_, p)| p.clone()) }).collect(),
            });
        }
        let actions = DescribeActions {
            update: DescribeAction { possible: state(Action::Update).is_empty(), reasons: state(Action::Update) },
            insert: DescribeAction { possible: state(Action::Insert).is_empty(), reasons: state(Action::Insert) },
            delete: DescribeAction { possible: state(Action::Delete).is_empty(), reasons: state(Action::Delete) },
        };
        let insert_possible = actions.insert.possible;
        let columns: Vec<DescribeColumn> = info
            .as_ref()
            .map(|info| {
                info.columns
                    .iter()
                    .map(|c| {
                        let (changeable, note) = if c.generated() {
                            (false, Some("generated by the database".to_string()))
                        } else if let Some(locked) = s.locked(&c.name) {
                            (false, Some(format!("not changeable: {locked}")))
                        } else if let Some(why) = type_refusal(c) {
                            (false, Some(format!("unsupported: {why}")))
                        } else if !s.possible(Action::Update) {
                            // Audit M4-18: no column of a table that takes no updates is changeable.
                            (false, Some("not changeable: this table takes no updates (see its reasons)".to_string()))
                        } else {
                            (true, None)
                        };
                        DescribeColumn {
                            name: shown_name(&c.name),
                            unseen: crate::page::name_unseen_codes(&c.name),
                            type_name: c.column_type.clone(),
                            nullable: c.nullable,
                            primary_key: info.is_primary_key(&c.name).then_some(true),
                            changeable,
                            note,
                            on_insert: insert_possible.then(|| insert_note(c, &s)).flatten(),
                            read: c.virtual_generated().then_some(NOT_READ),
                        }
                    })
                    .collect()
            })
            .unwrap_or_default();
        let label = table_label(&settings.schema, &settings.name);
        objects.push(ObjectSummary {
            shown: label.clone(),
            // What the Setup page counts as "it can read": only a base table is read (ruling R4-7).
            found: info.as_ref().is_some_and(|i| i.kind.eq_ignore_ascii_case("BASE TABLE")),
            actions: [actions_page.remove(0), actions_page.remove(0), actions_page.remove(0)],
            fields: columns.iter().map(|c| FieldSummary { shown: c.name.clone(), changeable: c.changeable, note: c.note.clone() }).collect(),
        });
        let mut unseen = crate::page::name_unseen_codes(&settings.schema);
        unseen.extend(crate::page::name_unseen_codes(&settings.name).into_iter().filter(|x| !unseen.contains(x)).collect::<Vec<_>>());
        tables.push(DescribeTable {
            table: label,
            unseen,
            supported: s.reasons_for(Action::Update).is_empty() && info.is_some(),
            reasons: s.reasons_for(Action::Update),
            actions,
            primary_key: info.as_ref().map(|i| i.primary_key.iter().map(|p| shown_name(p)).collect()).unwrap_or_default(),
            columns,
            computed_on_write: info.as_ref().and_then(|i| serde_json::to_string(&serde_json::json!({ "table": i })).ok()).and_then(|shape| crate::engine::words::mysql_computed_in_describe(&shape)),
        });
    }
    let describe = Describe {
        database: engine.database.label.clone(),
        engine: crate::engine::MYSQL,
        tables,
        limits: DescribeLimits { rows_per_change: limits.max_rows, read_rows: limits.read_max_rows, read_bytes: limits.read_max_bytes, read_timeout_ms: limits.read_timeout_ms },
        how_to_change: crate::engine::words::MYSQL.how_to_change,
    };
    Ok(Described { for_agent: answer_text(&describe), objects })
}
