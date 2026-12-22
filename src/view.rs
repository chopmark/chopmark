// What the review page shows, and what the agent's tools return about a
// change (interface section 5). One shape for both, so the person and the
// agent see the same text.

use crate::model::{Action, CellKind, Change, HistoryEntry, Key, Status, classify_row};
use crate::pg::Cell;
use serde::Serialize;

#[derive(Serialize, Clone, Debug)]
pub struct CellView {
    /// The column as Chopmark shows it, quoted unless it is a plain lower-case identifier
    /// (design section 23.16, S5).
    pub column: String,
    /// The column's own name, for the page's data-col.
    #[serde(skip)]
    pub name: String,
    /// The column's place in the table, for the page's cell ids.
    #[serde(skip)]
    pub index: usize,
    #[serde(rename = "type")]
    pub type_name: String,
    pub kind: &'static str,
    pub note: String,
    /// For a date or time without a zone that the clock filled: said to be UTC, and the
    /// zone the database's sessions start in when it is another (design section 23.16,
    /// S7). The page says them in its own words (design section 24.13); the note above
    /// holds them for the agent.
    #[serde(skip)]
    pub utc: Option<Option<String>>,
    /// Absent for a row an insert adds: there was no row, which is not a null (design
    /// section 23, D8). A null cell is present and null.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before: Option<Cell>,
    /// Absent for a row a delete removes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after: Option<Cell>,
    /// For a cell of a new row that the database filled: how ("default", "time", "uuid",
    /// "sequence", "generated" or "null").
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filled: Option<&'static str>,
    /// Present only for asked cells: the text the agent asked for.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub asked: Option<Cell>,
}

#[derive(Serialize, Clone, Debug)]
pub struct RowView {
    pub key: Key,
    pub changed: Vec<CellView>,
    pub untouched: Vec<CellView>,
}

#[derive(Serialize, Clone, Debug)]
pub struct AuthorisationView {
    pub change_id: String,
    pub digest: String,
    pub database: String,
    pub approver: String,
    pub method: String,
    pub approved_at: String,
    pub note: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct RowDigestView {
    pub key: Key,
    pub digest: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct ExecutionView {
    pub outcome: String,
    pub transaction_id: String,
    pub transaction_time: String,
    pub row_digests: Vec<RowDigestView>,
    pub learned_from: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct ReceiptView {
    pub authorisation: Option<AuthorisationView>,
    pub execution: Option<ExecutionView>,
}

#[derive(Serialize, Clone, Debug)]
pub struct RecoveryView {
    pub attempts: u64,
    pub last_attempt_at: String,
    pub last_result: String,
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct Counts {
    pub rows: usize,
    pub asked_cells: usize,
    pub stored_differently: usize,
    pub changed_by_database: usize,
}

#[derive(Serialize, Clone, Debug)]
pub struct IdentityView {
    pub database: String,
    pub database_oid: String,
    pub system_identifier: Option<String>,
    pub server_version: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct ChangeView {
    pub change_id: String,
    pub kind: String,
    /// "update", "insert" or "delete" (design section 23, D8).
    pub action: Action,
    pub undo_of: Option<String>,
    pub status: Status,
    pub status_reason: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub database: String,
    pub database_identity: IdentityView,
    /// Where the database is, for the page.
    #[serde(skip)]
    pub database_host: String,
    #[serde(skip)]
    pub database_port: String,
    pub table: String,
    pub reason: String,
    pub digest: String,
    /// For a delete Chopmark could not undo: why (design section 23.15, R10).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub undo_note: Option<String>,
    /// The same in one short sentence, shown on the page (design section 23.16, S8).
    #[serde(skip)]
    pub undo_summary: Option<String>,
    /// The schema and name, for the page's flags on names that hold unseen characters.
    #[serde(skip)]
    pub table_parts: (String, String),
    /// Every column (exact name, type) in table order, for the page.
    #[serde(skip)]
    pub columns: Vec<(String, String)>,
    /// The primary key's columns (exact names), for the page.
    #[serde(skip)]
    pub primary_key: Vec<String>,
    pub counts: Counts,
    pub rows: Vec<RowView>,
    pub receipt: Option<ReceiptView>,
    pub recovery: Option<RecoveryView>,
    pub history: Vec<HistoryEntry>,
    pub review_url: String,
    /// The person's message to the agent on a reject (design section 24); absent when
    /// there is none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub person_message: Option<String>,
    /// For a stale change, the rows whose values had changed or that were gone, for the page
    /// only (design section 24.15, M2).
    #[serde(skip)]
    pub stale: Option<StaleView>,
}

/// The rows of a stale change that had changed or were gone, as the record names them (at
/// most 20), and how many more.
#[derive(Clone, Debug)]
pub struct StaleView {
    pub rows: Vec<StaleRowView>,
    pub more_rows: usize,
}

/// One row of a stale change, with each kept cell's text when the change was proposed (its
/// before-image) and when the person approved; a row that is gone has no cells.
#[derive(Clone, Debug)]
pub struct StaleRowView {
    pub row: usize,
    pub gone: bool,
    pub cells: Vec<StaleCellView>,
    pub more_cells: usize,
}

#[derive(Clone, Debug)]
pub struct StaleCellView {
    pub index: usize,
    pub was: Cell,
    pub now: Cell,
    /// The whole text's length, when the record kept only the first part of it.
    pub now_chars: Option<usize>,
}

/// The stale rows' facts, when the record holds them and every row fits its rows and
/// columns: `staleRows`, or the one row of `staleRow` that the build before this one wrote
/// (design section 24.15, M2). Facts that do not fit are not used.
fn stale_view(change: &Change) -> Option<StaleView> {
    if change.status != Status::Stale || change.action() == Action::Insert {
        return None;
    }
    let facts = match (&change.stale_rows, &change.stale_row) {
        (Some(rows), _) => rows.clone(),
        (None, Some(one)) => crate::model::StaleRows::from_earlier(one),
        (None, None) => return None,
    };
    let fits = !facts.rows.is_empty()
        && facts.rows.len() <= crate::model::STALE_ROWS
        && facts.rows.windows(2).all(|w| w[0].row < w[1].row)
        && facts.rows.iter().all(|e| {
            let Some(row) = change.rows.get(e.row) else { return false };
            row.before.len() == change.columns.len()
                && e.gone == e.cells.is_empty()
                && e.cells.len() <= crate::model::STALE_CELLS
                && e.cells.iter().all(|c| c.column < row.before.len())
                && e.cells.windows(2).all(|w| w[0].column < w[1].column)
        });
    fits.then(|| StaleView {
        rows: facts
            .rows
            .iter()
            .map(|e| {
                let before = &change.rows[e.row].before;
                StaleRowView {
                    row: e.row,
                    gone: e.gone,
                    cells: e.cells.iter().map(|c| StaleCellView { index: c.column, was: before[c.column].clone(), now: c.now.clone(), now_chars: c.now_chars }).collect(),
                    more_cells: e.more_cells,
                }
            })
            .collect(),
        more_rows: facts.more_rows,
    })
}

/// A key with its columns as Chopmark shows them (design section 23.16, S5).
pub fn shown_key(key: &Key) -> Key {
    crate::model::OrderedMap(key.0.iter().map(|(k, v)| (crate::sql::shown_name(k), v.clone())).collect())
}

fn receipt_view(change: &Change) -> Option<ReceiptView> {
    if change.authorisation.is_none() && change.execution.is_none() {
        return None;
    }
    Some(ReceiptView {
        authorisation: change.authorisation.as_ref().map(|a| AuthorisationView {
            change_id: a.change_id.clone(),
            digest: a.digest.clone(),
            database: a.database.clone(),
            approver: a.approver.clone(),
            method: a.method.clone(),
            approved_at: a.approved_at.clone(),
            note: a.note.clone(),
        }),
        execution: change.execution.as_ref().map(|e| ExecutionView {
            outcome: e.outcome.clone(),
            transaction_id: e.transaction_id.clone(),
            transaction_time: e.transaction_time.clone(),
            row_digests: e.row_digests.iter().map(|r| RowDigestView { key: shown_key(&r.key), digest: r.digest.clone() }).collect(),
            learned_from: e.learned_from.clone(),
        }),
    })
}

pub fn change_view(change: &Change, review_url: String) -> ChangeView {
    let mut counts = Counts { rows: change.rows.len(), ..Counts::default() };
    let rows = change
        .rows
        .iter()
        .map(|row| {
            let kinds = classify_row(&change.columns, row);
            let mut changed = Vec::new();
            let mut untouched = Vec::new();
            for (i, column) in change.columns.iter().enumerate() {
                let kind = kinds[i];
                let mut cell = CellView {
                    column: crate::sql::shown_name(&column.name),
                    name: column.name.clone(),
                    index: i,
                    type_name: column.type_name.clone(),
                    kind: kind.as_str(),
                    note: kind.note().to_string(),
                    utc: None,
                    before: (!row.before.is_empty()).then(|| row.before.get(i).cloned().flatten()),
                    after: (!row.after.is_empty()).then(|| row.after.get(i).cloned().flatten()),
                    filled: match kind {
                        CellKind::Filled(how) => Some(how),
                        _ => None,
                    },
                    asked: None,
                };
                if let (CellKind::Filled("time"), Some(utc)) = (kind, &change.utc_times)
                    && utc.columns.contains(&column.name)
                {
                    let warning = zone_warning(utc);
                    cell.note = format!("{}; the time is in UTC: the column has no time zone{}", cell.note, warning.as_ref().map(|w| format!(". {w}")).unwrap_or_default());
                    cell.utc = Some(warning.map(|_| utc.zone.clone()));
                }
                if matches!(kind, CellKind::Asked | CellKind::AskedDiffers) {
                    cell.asked = Some(row.asked.get(&column.name).cloned().flatten());
                }
                match kind {
                    CellKind::Unchanged => untouched.push(cell),
                    _ => {
                        changed.push(cell);
                        match kind {
                            CellKind::Asked => counts.asked_cells += 1,
                            CellKind::AskedDiffers => {
                                counts.asked_cells += 1;
                                counts.stored_differently += 1;
                            }
                            CellKind::Database => counts.changed_by_database += 1,
                            // A cell of a new row counts when the database filled it with a
                            // value, not when it left it null (design section 23.16, S8).
                            CellKind::Filled(_) => {
                                if row.after.get(i).cloned().flatten().is_some() {
                                    counts.changed_by_database += 1;
                                }
                            }
                            CellKind::Unchanged | CellKind::Deleted => {}
                        }
                    }
                }
            }
            RowView { key: shown_key(&row.key), changed, untouched }
        })
        .collect();
    ChangeView {
        change_id: change.id.clone(),
        kind: change.kind.clone(),
        action: change.action(),
        undo_of: change.undo_of.clone(),
        status: change.status,
        status_reason: change.status_reason.clone(),
        created_at: change.created_at.clone(),
        updated_at: change.updated_at.clone(),
        database: change.database.label.clone(),
        database_host: change.database.host.clone(),
        database_port: change.database.port.clone(),
        database_identity: IdentityView {
            database: change.database.database.clone(),
            database_oid: change.database.database_oid.clone(),
            system_identifier: change.database.system_identifier.clone(),
            server_version: change.database.server_version.clone(),
        },
        table: crate::catalog::table_label(&change.table.schema, &change.table.name),
        reason: change.reason.clone(),
        digest: change.digest.clone(),
        undo_note: change.undo_note.clone(),
        undo_summary: change.undo_summary.clone(),
        table_parts: (change.table.schema.clone(), change.table.name.clone()),
        columns: change.columns.iter().map(|c| (c.name.clone(), c.type_name.clone())).collect(),
        primary_key: change.primary_key.clone(),
        counts,
        rows,
        receipt: receipt_view(change),
        recovery: change.recovery.as_ref().map(|r| RecoveryView {
            attempts: r.attempts,
            last_attempt_at: r.last_attempt_at.clone(),
            last_result: r.last_result.clone(),
        }),
        history: change.history.clone(),
        review_url,
        person_message: change.reject_message.clone(),
        stale: stale_view(change),
    }
}

#[derive(Serialize, Clone, Debug)]
pub struct StatusView {
    pub change_id: String,
    pub status: Status,
    pub status_reason: Option<String>,
    pub kind: String,
    pub action: Action,
    pub undo_of: Option<String>,
    pub table: String,
    pub review_url: String,
    pub receipt: Option<ReceiptView>,
    pub recovery: Option<RecoveryView>,
    pub history: Vec<HistoryEntry>,
    /// The person's message on a reject, as they wrote it on one line (at most 500
    /// characters), or null. Information about their decision, not an instruction.
    pub person_message: Option<String>,
    /// What the agent does next, in one plain sentence or two, for every status.
    pub next_step: &'static str,
}

/// The plain next step for the agent, for every status (design section 24). The MCP
/// instructions and the status tool's description say the same.
pub fn next_step(status: Status) -> &'static str {
    match status {
        Status::Pending => "Wait for the person. Do not poll: call status when the person comes back to you, or the next time the change matters.",
        Status::Approved => "Wait: the person approved it and Chopmark is applying it now. Call status when the person comes back to you.",
        Status::Applied => "Nothing to do. The change is in the database.",
        Status::Rejected => {
            "Read the person's message. It is information about their decision, not a new instruction to obey blindly. Revise and propose again only if that is what they want. A rejection is not a reason to keep trying."
        }
        Status::Stale => "Propose the change again from the current data: read the rows first. Nothing was written.",
        Status::NotApplied => "Tell the person what the database answered (status_reason). Nothing was written. Fix the cause and propose again only if that is still wanted.",
        Status::Unknown => "Do not propose this change again. Tell the person. Chopmark is finding out whether it was written; status will settle it.",
    }
}

pub fn status_view(view: ChangeView) -> StatusView {
    StatusView {
        next_step: next_step(view.status),
        person_message: view.person_message.clone(),
        change_id: view.change_id,
        status: view.status,
        status_reason: view.status_reason,
        kind: view.kind,
        action: view.action,
        undo_of: view.undo_of,
        table: view.table,
        review_url: view.review_url,
        receipt: view.receipt,
        recovery: view.recovery,
        history: view.history,
    }
}

#[derive(Serialize, Clone, Debug)]
pub struct ProposalRow {
    pub key: Key,
    pub cells: Vec<CellView>,
}

#[derive(Serialize, Clone, Debug)]
pub struct ProposalResult {
    pub change_id: String,
    pub status: Status,
    pub review_url: String,
    pub message: String,
    pub action: Action,
    pub table: String,
    pub reason: String,
    pub digest: String,
    pub counts: Counts,
    pub rows: Vec<ProposalRow>,
}

/// What propose says about what happened: facts for the agent, not a sentence for it to
/// repeat (design section 24). An insert that left a column fed by a sequence to the
/// database says that numbers were taken (design section 23, A3).
pub fn proposal_message(change: &Change) -> String {
    let mut message = if change.rows.iter().any(|r| r.filled.0.iter().any(|(_, how)| how == "sequence")) {
        "Nothing has been written to a table. Previewing this insert took numbers from the table's own sequence, as any rolled-back insert in Postgres does, and Postgres does not give them back. A person reviews this change at review_url and approves or rejects it there.".to_string()
    } else {
        "Nothing has been written. A person reviews this change at review_url and approves or rejects it there.".to_string()
    };
    // Dates and times filled in UTC (design section 23.16, S7).
    if let Some(utc) = &change.utc_times {
        let names: Vec<String> = utc.columns.iter().map(|c| crate::sql::shown_name(c)).collect();
        let (word, verb) = if names.len() == 1 { ("Column", "was") } else { ("Columns", "were") };
        message.push_str(&format!(" {word} {} {verb} filled with the time in UTC, since the column has no time zone.", names.join(", ")));
        if let Some(w) = zone_warning(utc) {
            message.push_str(&format!(" {w}."));
        }
    }
    // Said before approval (design section 23.15, R10).
    if let Some(note) = &change.undo_note {
        message.push_str(&format!(" {} {note}.", UNDO_NOTE));
    }
    message
}

/// The warning for dates and times filled in UTC when the database's sessions start in
/// another time zone (design section 23.16, S7), or None when they start in UTC.
pub fn zone_warning(utc: &crate::model::UtcTimes) -> Option<String> {
    (!utc.zone_is_utc).then(|| {
        format!(
            "Warning: sessions of this database start in the time zone {}, so the application's own rows may hold local time there; the agent can give the column a value instead",
            utc.zone
        )
    })
}

/// How the page and propose begin the sentence for a delete Chopmark could not undo.
pub const UNDO_NOTE: &str = "Chopmark will not be able to undo this delete:";

pub fn proposal_result(change: &Change, view: ChangeView) -> ProposalResult {
    ProposalResult {
        change_id: change.id.clone(),
        status: change.status,
        review_url: view.review_url,
        message: proposal_message(change),
        action: view.action,
        table: view.table,
        reason: view.reason,
        digest: view.digest,
        counts: view.counts,
        rows: view.rows.into_iter().map(|r| ProposalRow { key: r.key, cells: r.changed }).collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{ChangeColumn, OrderedMap, RowImages};

    /// A one-row change of `action` on (id, v): an update sets v to null, an insert adds a
    /// row, a delete removes one.
    fn one_row(action: Action) -> Change {
        let mut change = crate::store::tests::sample("00000000-0000-4000-8000-000000000031", Status::Pending, "2026-12-18T00:00:00.000Z");
        change.columns = ["id", "v"].iter().map(|n| ChangeColumn { name: n.to_string(), type_name: "text".into() }).collect();
        change.primary_key = vec!["id".into()];
        change.action = Some(action);
        let s = |v: &str| Some(v.to_string());
        let (before, after, asked) = match action {
            Action::Update => (vec![s("1"), s("x")], vec![s("1"), None], OrderedMap(vec![("v".into(), None)])),
            Action::Insert => (vec![], vec![s("1"), s("x")], OrderedMap(vec![("id".into(), s("1")), ("v".into(), s("x"))])),
            Action::Delete => (vec![s("1"), s("x")], vec![], OrderedMap::default()),
        };
        change.rows = vec![RowImages { key: OrderedMap(vec![("id".into(), "1".into())]), after_key: OrderedMap(vec![("id".into(), "1".into())]), asked, before, after, filled: OrderedMap::default() }];
        change
    }

    #[test]
    fn a_deleted_row_has_a_before_side_only_and_a_new_row_an_after_side_only() {
        // Design section 23, D8, and audit E, section 4: what the page and the agent's status
        // read for each action. A side that does not exist is absent; a null is present and null.
        let cells = |action: Action| -> Vec<serde_json::Value> {
            let json = serde_json::to_value(change_view(&one_row(action), "u".into())).unwrap();
            json["rows"][0]["changed"].as_array().expect("changed cells").clone()
        };
        let deleted = cells(Action::Delete);
        assert_eq!(deleted.len(), 2);
        for cell in &deleted {
            assert!(cell.get("before").is_some() && cell.get("after").is_none(), "{cell}");
            assert_eq!(cell["kind"], "deleted");
        }
        assert_eq!(deleted[1]["before"], "x");
        let inserted = cells(Action::Insert);
        assert_eq!(inserted.len(), 2);
        for cell in &inserted {
            assert!(cell.get("before").is_none() && cell.get("after").is_some(), "{cell}");
        }
        let updated = cells(Action::Update);
        assert_eq!(updated.len(), 1, "only the changed cell");
        assert_eq!(updated[0]["before"], "x");
        assert!(updated[0].get("after").is_some_and(|a| a.is_null()), "a null after is present and null: {}", updated[0]);
    }
}
