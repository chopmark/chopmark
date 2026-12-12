// The change record kept in the local data directory, and its digest.

import type { DatabaseIdentity, TableShape } from './catalog.js';
import type { Cell } from './db.js';
import { digestOf } from './digest.js';

export type Status = 'pending' | 'approved' | 'applied' | 'rejected' | 'stale' | 'not applied' | 'unknown';

export const FINAL_STATUSES: ReadonlySet<Status> = new Set(['applied', 'rejected', 'stale', 'not applied']);

/** One operation as the agent asked: the row with this primary key, set these cells to these texts. */
export interface Operation {
  key: Record<string, string>;
  set: Record<string, Cell>;
}

/** How a cell came out of the preview. */
export type CellKind =
  | 'asked' //               asked, and stored as asked
  | 'asked-differs' //       asked, but stored differently
  | 'database' //            not asked, changed by the database
  | 'automatic' //           an automatic column: set by the database at write time
  | 'unchanged'; //          not asked and not changed

export interface RowImages {
  /** Primary key texts of the row before the change. */
  key: Record<string, string>;
  /** Primary key texts of the row after the change. */
  afterKey: Record<string, string>;
  /** Cells asked for this row, as the agent sent them. */
  asked: Record<string, Cell>;
  /** Every column's text before (in column order). */
  before: Cell[];
  /** Every column's text after, as Postgres produced it in the preview (in column order). */
  after: Cell[];
}

export interface ChangeColumn {
  name: string;
  type: string;
}

/** The part of a change that never changes after the preview; the digest covers exactly this. */
export interface ChangeContent {
  format: 1;
  id: string;
  kind: 'change' | 'undo';
  undoOf: string | null;
  createdAt: string;
  database: DatabaseIdentity;
  table: { schema: string; name: string };
  reason: string;
  shape: TableShape;
  columns: ChangeColumn[];
  primaryKey: string[];
  automaticColumns: string[];
  acknowledgedTriggers: string[];
  acceptUnseenEffects: boolean;
  operations: Operation[];
  /** One entry per row, in primary-key order. */
  rows: RowImages[];
}

export interface Authorisation {
  changeId: string;
  digest: string;
  database: string;
  approver: string;
  method: 'passphrase';
  approvedAt: string;
  note: string;
}

export interface Execution {
  outcome: 'applied';
  transactionId: string;
  transactionTime: string;
  /** SHA-256 over each row's cells as read back inside the transaction, in primary-key order. */
  rowDigests: { key: Record<string, string>; digest: string }[];
  /** How Chopmark learned the outcome: the reply to COMMIT, or recovery after a lost reply. */
  learnedFrom: 'commit reply' | 'recovery' | 'marker from an earlier attempt';
}

/** What an apply attempt saved just before sending COMMIT, so recovery can finish the receipt. */
export interface Attempt {
  startedAt: string;
  transactionId: string | null;
  transactionTime: string | null;
  readBack: Cell[][] | null;
}

export interface Change extends ChangeContent {
  digest: string;
  status: Status;
  statusReason: string | null;
  updatedAt: string;
  history: { at: string; status: Status; note: string | null }[];
  authorisation: Authorisation | null;
  attempt: Attempt | null;
  execution: Execution | null;
  /** Rows as read back inside the applying transaction (in primary-key order); used by undo. */
  appliedRows: Cell[][] | null;
  /** Recovery attempts for an unknown outcome. */
  recovery: { attempts: number; lastAttemptAt: string; lastResult: string } | null;
}

export function contentOf(change: ChangeContent): ChangeContent {
  return {
    format: change.format,
    id: change.id,
    kind: change.kind,
    undoOf: change.undoOf,
    createdAt: change.createdAt,
    database: change.database,
    table: change.table,
    reason: change.reason,
    shape: change.shape,
    columns: change.columns,
    primaryKey: change.primaryKey,
    automaticColumns: change.automaticColumns,
    acknowledgedTriggers: change.acknowledgedTriggers,
    acceptUnseenEffects: change.acceptUnseenEffects,
    operations: change.operations,
    rows: change.rows,
  };
}

export function changeDigest(content: ChangeContent): string {
  return digestOf(contentOf(content));
}

export function rowDigest(cells: Cell[]): string {
  return digestOf(cells);
}

/** Classifies every cell of a row from its images. */
export function classifyRow(columns: ChangeColumn[], row: RowImages, automaticColumns: string[]): CellKind[] {
  return columns.map((column, i) => {
    const asked = Object.prototype.hasOwnProperty.call(row.asked, column.name);
    if (asked) return row.asked[column.name] === row.after[i] ? 'asked' : 'asked-differs';
    if (automaticColumns.includes(column.name)) return row.before[i] === row.after[i] ? 'unchanged' : 'automatic';
    return row.before[i] === row.after[i] ? 'unchanged' : 'database';
  });
}

export const KIND_NOTES: Record<CellKind, string> = {
  asked: 'stored as asked',
  'asked-differs': 'asked, but the database stored a different text',
  database: 'not asked: changed by the database',
  automatic: 'set by the database at write time',
  unchanged: 'unchanged',
};
