// describe for Postgres: what the agent is told about each chosen table, read from the
// catalogs as the reader role (moved from service.rs; plan step R3). The agent's JSON is
// what release 0.3.0 answered, with the fields added since that are named below.

use super::PostgresEngine;
use crate::catalog::{compatibility, read_table, table_label};
use crate::config::Limits;
use crate::model::Action;
use crate::pg::{CancelGuard, Conn};
use crate::privileges::Access;
use crate::refusal::Refusal;
use serde::Serialize;
use std::time::Duration;

#[derive(Serialize, Clone, Debug, Default)]
pub struct GrantedToEveryone {
    note: &'static str,
    tables: Vec<crate::privileges::PublicTable>,
    functions_with_owner_rights: Vec<String>,
    functions_in_unsandboxed_languages: Vec<String>,
    extensions_with_functions: Vec<crate::privileges::ExtensionFunctions>,
    catalog_functions_beyond_defaults: Vec<String>,
    large_objects: Option<crate::privileges::LargeObjects>,
    settings_anyone_may_change: Vec<String>,
    /// Schemas in which everyone may create objects, and so Chopmark's roles too (ruling P3-A3);
    /// absent when there is none, so that describe answers as release 0.3.0 did.
    #[serde(skip_serializing_if = "Option::is_none")]
    schemas_anyone_may_create_in: Option<CreateInSchemas>,
    /// What a read can send to the database's change stream, and the statements that take that away
    /// (ruling R-EMIT-2); absent when the reader may not.
    #[serde(skip_serializing_if = "Option::is_none")]
    messages_a_read_can_send: Option<MessagesARead>,
}

/// What pg_logical_emit_message lets a read do, and one statement for each function of that name.
#[derive(Serialize, Clone, Debug)]
struct MessagesARead {
    note: String,
    statements: Vec<String>,
}

fn messages_a_read(messages: &crate::privileges::Messages, reader: &str) -> Option<MessagesARead> {
    (!messages.rights.is_empty()).then(|| MessagesARead { note: messages.note(reader), statements: messages.statements() })
}

/// The schemas everyone may create objects in: what that means, and each with its statement.
#[derive(Serialize, Clone, Debug)]
struct CreateInSchemas {
    note: String,
    schemas: Vec<crate::privileges::CreateSchema>,
}

impl GrantedToEveryone {
    pub fn from_access(access: &Access) -> GrantedToEveryone {
        GrantedToEveryone {
            note: crate::privileges::PUBLIC_NOTE,
            tables: access.public_tables.clone(),
            functions_with_owner_rights: access.definer_functions.clone(),
            functions_in_unsandboxed_languages: access.unsandboxed_functions.clone(),
            extensions_with_functions: access.extension_functions.clone(),
            catalog_functions_beyond_defaults: access.catalog_functions.clone(),
            large_objects: access.large_objects.clone(),
            settings_anyone_may_change: access.settings.clone(),
            schemas_anyone_may_create_in: (!access.create_schemas.is_empty()).then(|| CreateInSchemas {
                note: crate::privileges::create_note(&access.reader, &access.writer),
                schemas: access.create_schemas.clone(),
            }),
            messages_a_read_can_send: messages_a_read(&access.messages, &access.reader),
        }
    }
}

#[derive(Serialize)]
pub(crate) struct DescribeColumn {
    /// As Chopmark shows it, quoted unless it is a plain lower-case identifier; propose
    /// takes it as shown (design section 23.16, S5).
    pub(crate) name: String,
    /// The characters of the name that do not show, as U+XXXX.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    unseen: Vec<String>,
    #[serde(rename = "type")]
    type_name: String,
    nullable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    primary_key: Option<bool>,
    pub(crate) changeable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) note: Option<String>,
    /// What an insert does with the column, when there is something to say (design section 23).
    #[serde(rename = "insert", skip_serializing_if = "Option::is_none")]
    on_insert: Option<String>,
}

/// Whether the writer can take one action on a table, and why not (design section 23, D2).
#[derive(Serialize)]
pub(crate) struct DescribeAction {
    pub(crate) possible: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) reasons: Vec<String>,
}

#[derive(Serialize)]
pub(crate) struct DescribeActions {
    pub(crate) update: DescribeAction,
    pub(crate) insert: DescribeAction,
    pub(crate) delete: DescribeAction,
}

impl DescribeActions {
    pub(crate) fn of(&self, action: Action) -> &DescribeAction {
        match action {
            Action::Update => &self.update,
            Action::Insert => &self.insert,
            Action::Delete => &self.delete,
        }
    }
}

#[derive(Serialize)]
pub(crate) struct DescribeTable {
    pub(crate) table: String,
    /// The characters of the schema or table name that do not show, as U+XXXX.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    unseen: Vec<String>,
    /// Whether the table can be updated, and why not, as release 0.2 said it; `actions`
    /// says it for each action.
    supported: bool,
    reasons: Vec<String>,
    /// That reads of the table are filtered, when row-level security is enabled on it (design
    /// section 33); absent otherwise. It is no reason: refusals and init's report do not say it.
    #[serde(skip_serializing_if = "Option::is_none")]
    note: Option<&'static str>,
    pub(crate) actions: DescribeActions,
    primary_key: Vec<String>,
    pub(crate) columns: Vec<DescribeColumn>,
    /// The extensions whose code runs when a row is updated, treated as built in (design section 19).
    extensions: Vec<String>,
    /// Whether the table was found; for the Database page, never sent to the agent.
    #[serde(skip)]
    pub(crate) found: bool,
    /// Each trigger reason this table can give, with its parts; for the Database page,
    /// never sent to the agent (plan step R6).
    #[serde(skip)]
    pub(crate) triggers: Vec<(String, crate::engine::TriggerReason)>,
}

#[derive(Serialize)]
struct DescribeLimits {
    rows_per_change: u64,
    read_rows: u64,
    read_bytes: u64,
    read_timeout_ms: u64,
}

#[derive(Serialize)]
pub struct Describe {
    database: String,
    pub(crate) tables: Vec<DescribeTable>,
    limits: DescribeLimits,
    how_to_change: &'static str,
    granted_to_everyone: GrantedToEveryone,
}


/// What an insert does with a column, for describe, or None when there is nothing to
/// say (a plain column, or a constant default).
fn insert_note(column: &crate::catalog::ColumnInfo, compat: &crate::catalog::Compatibility, zone: Option<&(String, bool)>) -> Option<String> {
    use crate::defaults::Filled;
    let judged = crate::defaults::judge(column);
    if let Some(why) = compat.must_be_null(column.name.as_str()) {
        return Some(match (judged.proven_null, &judged.agent_may_give) {
            (true, _) => format!("must be null in an inserted row (leave it out, or give null): it is {why}"),
            (false, Ok(())) => format!("must be given as null in an inserted row: it is {why}"),
            // Neither given null nor left out (design section 23.15, R7).
            (false, Err(no)) => format!("rows cannot be inserted into this table: the column must be null in an inserted row (it is {why}), but {no}"),
        });
    }
    match (&judged.when_left_out, &judged.agent_may_give) {
        (Ok(Filled::Generated), _) => Some("computed by the database; cannot be given".into()),
        (Ok(Filled::Sequence), Err(_)) => Some("leave it out: the database takes the next number from its own sequence; it cannot be given".into()),
        (Err(why), Err(no)) => Some(format!("rows cannot be inserted by the agent: {why}, and the column cannot be given ({no})")),
        (Err(why), Ok(())) => Some(format!("must be given: {why}")),
        // A date or time without a zone is filled in UTC (design section 23.16, S7).
        (Ok(Filled::Time), _) if crate::defaults::time_without_zone(column) => {
            let mut note = "left out, the database sets the time when the change is proposed, in UTC: the column has no time zone".to_string();
            if let Some((zone, false)) = zone {
                note.push_str(&format!(
                    ". Warning: sessions of this database start in the time zone {zone}, so the application's own rows may hold local time there; give the column a value instead"
                ));
            }
            Some(note)
        }
        (Ok(Filled::Time), _) => Some("left out, the database sets the time when the change is proposed".into()),
        (Ok(Filled::Uuid), _) => Some("left out, the database sets a random uuid when the change is proposed".into()),
        _ => None,
    }
}

impl PostgresEngine {
    /// The catalog reads of describe. A read that is dropped while a statement runs sends
    /// Postgres a cancel request for it, as a dropped agent read does (design section 22.4),
    /// and `permit` (the agent's slot of maxConcurrentDatabaseWork, which the Database page's
    /// read does not take) is given back only once that is done (audit R1-4); every way out of
    /// the reads closes the connection first, so a read that ends has nothing left to cancel.
    pub(super) async fn describe_tables(&self, limits: &Limits, permit: Option<tokio::sync::OwnedSemaphorePermit>) -> Result<Describe, Refusal> {
        let mut conn =
            Conn::connect(&self.reader, "describe", Duration::from_secs(10)).await.map_err(|e| Refusal(format!("Could not read the catalogs: {e}")))?;
        conn.set_catalog_budget(limits.catalog_max_bytes);
        let guard = CancelGuard::new(conn.cancel_key(), permit);
        let tables = self.describe_in(&mut conn).await;
        // What a read can send is asked now, last: the other facts are the last check's, but an
        // administrator who has just run the statements looks here (ruling R6-DESCRIBE-1).
        let messages = match &tables {
            Ok(_) => crate::privileges::messages_now(&mut conn, &self.expected.reader).await.map_err(|e| Refusal(format!("Could not read the catalogs: {e}"))),
            Err(_) => Ok(crate::privileges::Messages::default()),
        };
        conn.close().await;
        guard.done();
        let tables = tables?;
        let mut granted_to_everyone = self.granted.lock().expect("granted").clone();
        granted_to_everyone.messages_a_read_can_send = messages_a_read(&messages?, &self.expected.reader);
        Ok(Describe {
            database: self.database.label.clone(),
            tables,
            limits: DescribeLimits {
                rows_per_change: limits.max_rows,
                read_rows: limits.read_max_rows,
                read_bytes: limits.read_max_bytes,
                read_timeout_ms: limits.read_timeout_ms,
            },
            how_to_change: crate::engine::words::POSTGRES.how_to_change,
            granted_to_everyone,
        })
    }

    /// Each chosen table as describe gives it, read on `conn`.
    async fn describe_in(&self, conn: &mut Conn) -> Result<Vec<DescribeTable>, Refusal> {
        let mut tables = Vec::new();
        let mut zone: Option<(String, bool)> = None;
        for settings in &self.tables {
            let info = match read_table(conn, &settings.schema, &settings.name).await {
                Ok(i) => i,
                Err(e) => {
                    return Err(Refusal(format!("Could not read the catalogs: {e}")));
                }
            };
            let compat = compatibility(info.as_ref(), &self.expected.chosen);
            let state = |action: crate::model::Action| match crate::catalog::action_state(&compat, settings, action) {
                Ok(()) => DescribeAction { possible: true, reasons: Vec::new() },
                Err(reasons) => DescribeAction { possible: false, reasons },
            };
            let actions = DescribeActions {
                update: state(crate::model::Action::Update),
                insert: state(crate::model::Action::Insert),
                delete: state(crate::model::Action::Delete),
            };
            let insert_possible = actions.insert.possible;
            // The time zone an ordinary session starts with, read once, when a column that
            // an insert would fill with a date or time without a zone needs it (design
            // section 23.16, S7).
            if zone.is_none()
                && insert_possible
                && info.as_ref().is_some_and(|i| i.columns.iter().any(crate::defaults::time_without_zone))
            {
                match crate::catalog::ordinary_time_zone(conn).await {
                    Ok(z) => zone = Some(z),
                    Err(e) => {
                        return Err(Refusal(format!("Could not read the catalogs: {e}")));
                    }
                }
            }
            let columns = info
                .as_ref()
                .map(|info| {
                    info.columns
                        .iter()
                        .map(|c| {
                            let (changeable, note) = if c.generated {
                                (false, Some("generated by the database".to_string()))
                            } else if let Some(locked) = compat.locked(c.name.as_str()) {
                                (false, Some(format!("not changeable: {locked}")))
                            } else if !c.support.supported {
                                (false, Some(format!("unsupported: {}", c.support.reason.clone().unwrap_or_default())))
                            } else {
                                (true, None)
                            };
                            DescribeColumn {
                                name: crate::sql::shown_name(c.name.as_str()),
                                unseen: crate::page::name_unseen_codes(c.name.as_str()),
                                type_name: c.type_name.clone(),
                                nullable: !c.not_null,
                                primary_key: info.is_primary_key(c.name.as_str()).then_some(true),
                                changeable,
                                note,
                                // Only when the agent can insert at all (design section 23.15, R7).
                                on_insert: insert_possible.then(|| insert_note(c, &compat, zone.as_ref())).flatten(),
                            }
                        })
                        .collect()
                })
                .unwrap_or_default();
            tables.push(DescribeTable {
                table: table_label(&settings.schema, &settings.name),
                unseen: {
                    let mut u = crate::page::name_unseen_codes(&settings.schema);
                    u.extend(crate::page::name_unseen_codes(&settings.name).into_iter().filter(|x| !u.contains(x)).collect::<Vec<_>>());
                    u
                },
                supported: compat.supported,
                reasons: compat.reasons.clone(),
                note: info.as_ref().is_some_and(|i| i.row_security).then_some(super::row_security::DESCRIBE_NOTE),
                actions,
                primary_key: info.as_ref().map(|i| i.primary_key.iter().map(|p| crate::sql::shown_name(p.as_str())).collect()).unwrap_or_default(),
                columns,
                extensions: info.as_ref().map(crate::catalog::extension_places).unwrap_or_default(),
                found: info.is_some(),
                triggers: info.as_ref().map(crate::catalog::trigger_reasons).unwrap_or_default(),
            });
        }
        Ok(tables)
    }

}
