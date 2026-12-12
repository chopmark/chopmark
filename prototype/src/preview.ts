// Propose: the preview (design section 5).
//
// One REPEATABLE READ transaction with short time limits: read the target rows
// by primary key (whole rows as text), apply the updates, SET CONSTRAINTS ALL
// IMMEDIATE, read the rows again, roll back. Nothing is ever committed here and
// no transaction is held open while waiting for a person.

import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { compatibility, readTable, shapeDifference, tableLabel, tableShape, type DatabaseIdentity, type TableSettings, type TableShape } from './catalog.js';
import type { Limits } from './config.js';
import { closeQuietly, describeError, isDatabaseError, openConnection, type Cell } from './db.js';
import type { ChangeContent, Operation, RowImages } from './model.js';
import { keyFromRow, keyText, selectRows, setLocalTimeouts, targetOf, updateRow } from './rows.js';

/** A proposal Chopmark refuses, with a reason meant for the agent and the person. */
export class Refusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Refusal';
  }
}

export interface PreviewContext {
  writerUrl: string;
  tables: TableSettings[];
  limits: Limits;
  database: DatabaseIdentity;
}

export interface PreviewInput {
  table: string;
  reason: string;
  operations: Operation[];
}

export interface PreviewOptions {
  kind: 'change' | 'undo';
  undoOf: string | null;
  /** For undo: the rows must still be exactly these (keyed by primary key text) or the proposal is refused as stale. */
  expectedBefore?: Map<string, Cell[]>;
  /** For undo: the table must still have this shape. */
  expectedShape?: TableShape;
}

export const MAX_REASON_LENGTH = 500;

/** Finds the table among those Chopmark was given. Agent text is only compared, never placed in SQL. */
export function resolveTable(tables: TableSettings[], requested: unknown): TableSettings {
  if (typeof requested !== 'string' || requested.length === 0) throw new Refusal('Name the table as "schema.table".');
  const exact = tables.filter((t) => tableLabel(t.schema, t.name) === requested);
  if (exact.length === 1) return exact[0]!;
  const byName = tables.filter((t) => t.name === requested);
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1) throw new Refusal(`More than one table given to Chopmark is named ${JSON.stringify(requested)}; name it as "schema.table".`);
  throw new Refusal(`Table ${JSON.stringify(requested)} was not given to Chopmark. Use describe to see the tables it was given.`);
}

function validateShape(input: PreviewInput, limits: Limits): void {
  if (typeof input.reason !== 'string' || input.reason.trim().length === 0) {
    throw new Refusal('Give one sentence of reason for the change.');
  }
  if (input.reason.length > MAX_REASON_LENGTH) throw new Refusal(`The reason is longer than ${MAX_REASON_LENGTH} characters; give one sentence.`);
  if (!Array.isArray(input.operations) || input.operations.length === 0) throw new Refusal('Give at least one operation.');
  if (input.operations.length > limits.maxRows) {
    throw new Refusal(`A change may touch at most ${limits.maxRows} rows; this one has ${input.operations.length} operations. Split it into smaller changes.`);
  }
  for (const [i, op] of input.operations.entries()) {
    if (!op || typeof op !== 'object' || !op.key || typeof op.key !== 'object' || !op.set || typeof op.set !== 'object') {
      throw new Refusal(`Operation ${i + 1} must have "key" (primary key column to text) and "set" (column to text or null).`);
    }
    for (const value of Object.values(op.key)) {
      if (typeof value !== 'string') throw new Refusal(`Operation ${i + 1}: primary key values must be text.`);
    }
    for (const value of Object.values(op.set)) {
      if (value !== null && typeof value !== 'string') throw new Refusal(`Operation ${i + 1}: values must be text or null.`);
    }
  }
}

export async function previewChange(ctx: PreviewContext, input: PreviewInput, options: PreviewOptions): Promise<ChangeContent> {
  validateShape(input, ctx.limits);
  const settings = resolveTable(ctx.tables, input.table);
  const label = tableLabel(settings.schema, settings.name);

  let client: pg.Client | undefined;
  try {
    try {
      client = await openConnection(ctx.writerUrl, { purpose: 'preview' });
    } catch (error) {
      throw new Refusal(`Chopmark could not connect to the database to preview the change: ${describeError(error)}`);
    }
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await setLocalTimeouts(client, ctx.limits.lockTimeoutMs, ctx.limits.statementTimeoutMs);

    const info = await readTable(client, settings.schema, settings.name);
    const compat = compatibility(info, settings);
    if (!info || !compat.supported) {
      throw new Refusal(`Table ${label} is not supported: ${compat.reasons.join('; ')}.`);
    }
    if (options.expectedShape) {
      const difference = shapeDifference(options.expectedShape, tableShape(info));
      if (difference) throw new Refusal(`Stale: the table changed since the change was applied: ${difference}.`);
    }
    const table = targetOf(info);
    const columnNames = new Set<string>(info.columns.map((c) => c.name));
    const generated = new Set<string>(info.columns.filter((c) => c.generated).map((c) => c.name));
    const pkNames = info.primaryKey as string[];

    // Check every operation against the catalog before any row is touched.
    const seen = new Set<string>();
    input.operations.forEach((op, i) => {
      const n = i + 1;
      const keyColumns = Object.keys(op.key);
      for (const column of keyColumns) {
        if (!pkNames.includes(column)) {
          throw new Refusal(`Operation ${n}: ${JSON.stringify(column)} is not a primary key column of ${label}. The primary key is (${pkNames.join(', ')}).`);
        }
      }
      for (const pk of pkNames) {
        if (!Object.prototype.hasOwnProperty.call(op.key, pk)) {
          throw new Refusal(`Operation ${n}: the key must give every primary key column of ${label}: (${pkNames.join(', ')}).`);
        }
      }
      const setColumns = Object.keys(op.set);
      if (setColumns.length === 0) throw new Refusal(`Operation ${n}: "set" names no column.`);
      for (const column of setColumns) {
        if (!columnNames.has(column)) throw new Refusal(`Operation ${n}: ${label} has no column ${JSON.stringify(column)}.`);
        if (generated.has(column)) throw new Refusal(`Operation ${n}: column "${column}" is generated by the database and cannot be set.`);
        if (settings.automaticColumns.includes(column)) {
          throw new Refusal(`Operation ${n}: column "${column}" is set by the database at write time (declared automatic at init) and cannot be set.`);
        }
        const locked = compat.lockedColumns[column];
        if (locked) throw new Refusal(`Operation ${n}: column "${column}" cannot be changed: it is ${locked}.`);
      }
      const k = keyText(pkNames, op.key);
      if (seen.has(k)) throw new Refusal(`Two operations name the same row (primary key ${k}). Give one operation per row.`);
      seen.add(k);
    });

    // Before-images, locking the rows in primary-key order.
    let beforeRows: Cell[][];
    try {
      beforeRows = await selectRows(client, table, input.operations.map((op) => op.key), { forUpdate: true });
    } catch (error) {
      throw new Refusal(`The database refused to read the target rows: ${describeError(error)}`);
    }
    const byKey = new Map<string, Cell[]>();
    for (const row of beforeRows) byKey.set(keyText(pkNames, keyFromRow(table, row)), row);
    const opByKey = new Map<string, Operation>();
    for (const op of input.operations) {
      const k = keyText(pkNames, op.key);
      if (!byKey.has(k)) {
        throw new Refusal(`No row of ${label} has exactly the primary key text ${k}. Give keys as the text Postgres shows for them.`);
      }
      opByKey.set(k, op);
    }
    if (options.expectedBefore) {
      for (const [k, expected] of options.expectedBefore) {
        const actual = byKey.get(k);
        if (!actual) throw new Refusal(`Stale: the row with primary key ${k} no longer exists as it was after the change.`);
        const i = expected.findIndex((cell, idx) => cell !== actual[idx]);
        if (i >= 0) {
          throw new Refusal(
            `Stale: the row with primary key ${k} changed since the change was applied: column "${info.columns[i]!.name}" was ${JSON.stringify(expected[i])} and is now ${JSON.stringify(actual[i])}.`,
          );
        }
      }
    }

    // Apply the updates in primary-key order, then check deferred constraints.
    const ordered = beforeRows.map((row) => ({ row, key: keyFromRow(table, row) })).filter((r) => opByKey.has(keyText(pkNames, r.key)));
    const afterKeys: Record<string, string>[] = [];
    try {
      for (const { key } of ordered) {
        const op = opByKey.get(keyText(pkNames, key))!;
        const afterKey = await updateRow(client, table, key, op.set, null);
        if (!afterKey) throw new Refusal(`The row with primary key ${keyText(pkNames, key)} could not be updated in the preview.`);
        afterKeys.push(afterKey);
      }
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
    } catch (error) {
      if (error instanceof Refusal) throw error;
      throw new Refusal(`The database refused the change in the preview: ${describeError(error)}`);
    }

    // After-images, as Postgres produced them.
    let afterRows: Cell[][];
    try {
      afterRows = await selectRows(client, table, afterKeys, { forUpdate: false });
    } catch (error) {
      throw new Refusal(`The database refused to read the rows after the update: ${describeError(error)}`);
    }
    const afterByKey = new Map<string, Cell[]>();
    for (const row of afterRows) afterByKey.set(keyText(pkNames, keyFromRow(table, row)), row);

    const rows: RowImages[] = ordered.map(({ row, key }, i) => {
      const afterKey = afterKeys[i]!;
      const after = afterByKey.get(keyText(pkNames, afterKey));
      if (!after) throw new Refusal(`The row with primary key ${keyText(pkNames, key)} could not be read back after the update.`);
      const op = opByKey.get(keyText(pkNames, key))!;
      return { key, afterKey, asked: { ...op.set }, before: row, after };
    });

    await client.query('ROLLBACK');

    const imageBytes = Buffer.byteLength(JSON.stringify(rows.map((r) => [r.before, r.after])), 'utf8');
    if (imageBytes > ctx.limits.maxImageBytes) {
      throw new Refusal(`The before and after images of this change are ${imageBytes} bytes, more than the limit of ${ctx.limits.maxImageBytes}. Split the change.`);
    }

    return {
      format: 1,
      id: randomUUID(),
      kind: options.kind,
      undoOf: options.undoOf,
      createdAt: new Date().toISOString(),
      database: ctx.database,
      table: { schema: info.schema, name: info.name },
      reason: input.reason.trim(),
      shape: tableShape(info),
      columns: info.columns.map((c) => ({ name: c.name, type: c.type })),
      primaryKey: [...pkNames],
      automaticColumns: [...settings.automaticColumns],
      acknowledgedTriggers: [...settings.acknowledgedTriggers],
      acceptUnseenEffects: settings.acceptUnseenEffects,
      operations: input.operations.map((op) => ({ key: { ...op.key }, set: { ...op.set } })),
      rows,
    };
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    if (error instanceof Refusal) throw error;
    if (isDatabaseError(error) && error.code === '55P03') throw new Refusal('The target rows are locked by another session. Try again shortly.');
    if (isDatabaseError(error) && error.code === '40001') throw new Refusal('The target rows changed while the preview ran. Try again.');
    throw new Refusal(`The preview failed: ${describeError(error)}`);
  } finally {
    await closeQuietly(client);
  }
}
