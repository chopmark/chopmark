// What the review page shows, and what the agent's tools return about a
// change (interface section 5). One shape for both, so the person and the
// agent see the same text.

use crate::model::{CellKind, Change, HistoryEntry, Key, Status, classify_row};
use crate::pg::Cell;
use serde::Serialize;

#[derive(Serialize, Clone, Debug)]
pub struct CellView {
    pub column: String,
    #[serde(rename = "type")]
    pub type_name: String,
    pub kind: &'static str,
    pub note: &'static str,
    pub before: Cell,
    pub after: Cell,
    /// Present only for asked cells: the text the agent asked for.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub asked: Option<Cell>,
    /// Present only for automatic cells of an applied change: the text actually written.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub written: Option<Cell>,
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
    pub set_at_write_time: usize,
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
    pub undo_of: Option<String>,
    pub status: Status,
    pub status_reason: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub database: String,
    pub database_identity: IdentityView,
    pub table: String,
    pub reason: String,
    pub digest: String,
    pub accept_unseen_effects: bool,
    /// Code other than triggers that runs when a row is updated and that the review
    /// cannot show, accepted at init (design section 18, finding 1).
    pub unseen_code: Vec<String>,
    /// The table is unlogged (design section 19): a crash can empty it after the change is applied.
    pub unlogged: bool,
    pub automatic_columns: Vec<String>,
    pub acknowledged_triggers: Vec<String>,
    pub counts: Counts,
    pub rows: Vec<RowView>,
    pub receipt: Option<ReceiptView>,
    pub recovery: Option<RecoveryView>,
    pub history: Vec<HistoryEntry>,
    pub review_url: String,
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
            row_digests: e.row_digests.iter().map(|r| RowDigestView { key: r.key.clone(), digest: r.digest.clone() }).collect(),
            learned_from: e.learned_from.clone(),
        }),
    })
}

pub fn change_view(change: &Change, review_url: String) -> ChangeView {
    let mut counts = Counts { rows: change.rows.len(), ..Counts::default() };
    let rows = change
        .rows
        .iter()
        .enumerate()
        .map(|(row_index, row)| {
            let applied = if change.status == Status::Applied { change.applied_rows.as_ref().and_then(|a| a.get(row_index)) } else { None };
            let kinds = classify_row(&change.columns, row, &change.automatic_columns);
            let mut changed = Vec::new();
            let mut untouched = Vec::new();
            for (i, column) in change.columns.iter().enumerate() {
                let kind = kinds[i];
                let mut cell = CellView {
                    column: column.name.clone(),
                    type_name: column.type_name.clone(),
                    kind: kind.as_str(),
                    note: kind.note(),
                    before: row.before.get(i).cloned().flatten(),
                    after: row.after.get(i).cloned().flatten(),
                    asked: None,
                    written: None,
                };
                if matches!(kind, CellKind::Asked | CellKind::AskedDiffers) {
                    cell.asked = Some(row.asked.get(&column.name).cloned().flatten());
                }
                if kind == CellKind::Automatic
                    && let Some(applied) = applied
                {
                    cell.written = Some(applied.get(i).cloned().flatten());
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
                            CellKind::Automatic => counts.set_at_write_time += 1,
                            CellKind::Unchanged => {}
                        }
                    }
                }
            }
            RowView { key: row.key.clone(), changed, untouched }
        })
        .collect();
    ChangeView {
        change_id: change.id.clone(),
        kind: change.kind.clone(),
        undo_of: change.undo_of.clone(),
        status: change.status,
        status_reason: change.status_reason.clone(),
        created_at: change.created_at.clone(),
        updated_at: change.updated_at.clone(),
        database: change.database.label.clone(),
        database_identity: IdentityView {
            database: change.database.database.clone(),
            database_oid: change.database.database_oid.clone(),
            system_identifier: change.database.system_identifier.clone(),
            server_version: change.database.server_version.clone(),
        },
        table: format!("{}.{}", change.table.schema, change.table.name),
        reason: change.reason.clone(),
        digest: change.digest.clone(),
        accept_unseen_effects: change.accept_unseen_effects,
        unseen_code: change.shape.code.iter().map(|c| c.sentence()).collect(),
        unlogged: change.shape.unlogged,
        automatic_columns: change.automatic_columns.clone(),
        acknowledged_triggers: change.acknowledged_triggers.clone(),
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
    }
}

/// What the review and propose say about a change to an unlogged table (design section 19).
pub const UNLOGGED_NOTICE: &str =
    "the table is unlogged: Postgres empties an unlogged table after a crash, so this change can vanish after Chopmark reports it applied";

#[derive(Serialize, Clone, Debug)]
pub struct StatusView {
    pub change_id: String,
    pub status: Status,
    pub status_reason: Option<String>,
    pub kind: String,
    pub undo_of: Option<String>,
    pub table: String,
    pub review_url: String,
    pub receipt: Option<ReceiptView>,
    pub recovery: Option<RecoveryView>,
    pub history: Vec<HistoryEntry>,
}

pub fn status_view(view: ChangeView) -> StatusView {
    StatusView {
        change_id: view.change_id,
        status: view.status,
        status_reason: view.status_reason,
        kind: view.kind,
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
    pub message: &'static str,
    pub table: String,
    pub reason: String,
    pub digest: String,
    pub counts: Counts,
    pub warnings: Vec<String>,
    pub rows: Vec<ProposalRow>,
}

pub fn proposal_result(change: &Change, view: ChangeView) -> ProposalResult {
    ProposalResult {
        change_id: change.id.clone(),
        status: change.status,
        review_url: view.review_url,
        message: "Nothing has been written. A person must review and approve this change at the review address. Use status to follow it.",
        table: view.table,
        reason: view.reason,
        digest: view.digest,
        counts: view.counts,
        warnings: if change.accept_unseen_effects {
            let mut warnings = vec!["accept unseen effects is on for this table: the change may have effects the review does not show".to_string()];
            warnings.extend(view.unseen_code.iter().map(|c| format!("{c}: what it does is not shown")));
            if view.unlogged {
                warnings.push(UNLOGGED_NOTICE.to_string());
            }
            warnings
        } else {
            vec![]
        },
        rows: view.rows.into_iter().map(|r| ProposalRow { key: r.key, cells: r.changed }).collect(),
    }
}
