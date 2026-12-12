// What the review page shows, and what the agent's tools return about a change.
// One shape for both, so the person and the agent see the same text.

import type { Cell } from './db.js';
import { classifyRow, KIND_NOTES, type Authorisation, type Change, type CellKind, type Execution } from './model.js';

export interface CellView {
  column: string;
  type: string;
  kind: CellKind;
  note: string;
  before: Cell;
  after: Cell;
  /** Present only for asked cells: the text the agent asked for. */
  asked?: Cell;
  /** Present only for automatic cells of an applied change: the text actually written. */
  written?: Cell;
}

export interface RowView {
  key: Record<string, string>;
  changed: CellView[];
  untouched: CellView[];
}

export interface ReceiptView {
  authorisation: {
    change_id: string;
    digest: string;
    database: string;
    approver: string;
    method: 'passphrase';
    approved_at: string;
    note: string;
  } | null;
  execution: {
    outcome: 'applied';
    transaction_id: string;
    transaction_time: string;
    row_digests: { key: Record<string, string>; digest: string }[];
    learned_from: Execution['learnedFrom'];
  } | null;
}

export interface RecoveryView {
  attempts: number;
  last_attempt_at: string;
  last_result: string;
}

function receiptView(authorisation: Authorisation | null, execution: Execution | null): ReceiptView | null {
  if (!authorisation && !execution) return null;
  return {
    authorisation: authorisation
      ? {
          change_id: authorisation.changeId,
          digest: authorisation.digest,
          database: authorisation.database,
          approver: authorisation.approver,
          method: authorisation.method,
          approved_at: authorisation.approvedAt,
          note: authorisation.note,
        }
      : null,
    execution: execution
      ? {
          outcome: execution.outcome,
          transaction_id: execution.transactionId,
          transaction_time: execution.transactionTime,
          row_digests: execution.rowDigests,
          learned_from: execution.learnedFrom,
        }
      : null,
  };
}

function recoveryView(recovery: Change['recovery']): RecoveryView | null {
  return recovery ? { attempts: recovery.attempts, last_attempt_at: recovery.lastAttemptAt, last_result: recovery.lastResult } : null;
}

export interface ChangeView {
  change_id: string;
  kind: 'change' | 'undo';
  undo_of: string | null;
  status: string;
  status_reason: string | null;
  created_at: string;
  updated_at: string;
  database: string;
  database_identity: { database: string; database_oid: string; system_identifier: string | null; server_version: string };
  table: string;
  reason: string;
  digest: string;
  accept_unseen_effects: boolean;
  automatic_columns: string[];
  acknowledged_triggers: string[];
  counts: {
    rows: number;
    asked_cells: number;
    stored_differently: number;
    changed_by_database: number;
    set_at_write_time: number;
  };
  rows: RowView[];
  receipt: ReceiptView | null;
  recovery: RecoveryView | null;
  history: Change['history'];
  review_url: string;
}

export function changeView(change: Change, reviewUrl: string): ChangeView {
  const counts = { rows: change.rows.length, asked_cells: 0, stored_differently: 0, changed_by_database: 0, set_at_write_time: 0 };
  const rows: RowView[] = change.rows.map((row, rowIndex) => {
    const applied = change.status === 'applied' ? (change.appliedRows?.[rowIndex] ?? null) : null;
    const kinds = classifyRow(change.columns, row, change.automaticColumns);
    const changed: CellView[] = [];
    const untouched: CellView[] = [];
    change.columns.forEach((column, i) => {
      const kind = kinds[i]!;
      const cell: CellView = { column: column.name, type: column.type, kind, note: KIND_NOTES[kind], before: row.before[i] ?? null, after: row.after[i] ?? null };
      if (kind === 'asked' || kind === 'asked-differs') cell.asked = row.asked[column.name] ?? null;
      if (kind === 'automatic' && applied) cell.written = applied[i] ?? null;
      if (kind === 'unchanged') {
        untouched.push(cell);
      } else {
        changed.push(cell);
        if (kind === 'asked' || kind === 'asked-differs') counts.asked_cells++;
        if (kind === 'asked-differs') counts.stored_differently++;
        if (kind === 'database') counts.changed_by_database++;
        if (kind === 'automatic') counts.set_at_write_time++;
      }
    });
    return { key: row.key, changed, untouched };
  });
  const receipt = receiptView(change.authorisation, change.execution);
  return {
    change_id: change.id,
    kind: change.kind,
    undo_of: change.undoOf,
    status: change.status,
    status_reason: change.statusReason,
    created_at: change.createdAt,
    updated_at: change.updatedAt,
    database: change.database.label,
    database_identity: {
      database: change.database.database,
      database_oid: change.database.databaseOid,
      system_identifier: change.database.systemIdentifier,
      server_version: change.database.serverVersion,
    },
    table: `${change.table.schema}.${change.table.name}`,
    reason: change.reason,
    digest: change.digest,
    accept_unseen_effects: change.acceptUnseenEffects,
    automatic_columns: change.automaticColumns,
    acknowledged_triggers: change.acknowledgedTriggers,
    counts,
    rows,
    receipt,
    recovery: recoveryView(change.recovery),
    history: change.history,
    review_url: reviewUrl,
  };
}

export interface StatusView {
  change_id: string;
  status: string;
  status_reason: string | null;
  kind: 'change' | 'undo';
  undo_of: string | null;
  table: string;
  review_url: string;
  receipt: ReceiptView | null;
  recovery: RecoveryView | null;
  history: Change['history'];
}

export function statusView(change: Change, reviewUrl: string): StatusView {
  const view = changeView(change, reviewUrl);
  return {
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
  };
}
