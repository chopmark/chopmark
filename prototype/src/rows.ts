// SQL for reading and updating target rows.
//
// Identifiers come only from the catalog (`Ident`) and are quoted here.
// Every value, including primary key texts, travels as a parameter.
// Rows are matched by primary key with typed equality (so the index is used)
// and then by the primary key's exact text, so a key given as '01' never
// matches a row whose key text is '1'.

import type pg from 'pg';
import type { ColumnInfo, TableInfo } from './catalog.js';
import { queryRows, type Cell } from './db.js';
import { qualifiedName, quoteIdent, type Ident } from './sql.js';

export interface TargetTable {
  schema: Ident;
  name: Ident;
  columns: ColumnInfo[];
  primaryKey: Ident[];
}

export function targetOf(info: TableInfo): TargetTable {
  return { schema: info.schema, name: info.name, columns: info.columns, primaryKey: info.primaryKey };
}

export function keyText(primaryKey: readonly string[], key: Record<string, string>): string {
  return JSON.stringify(primaryKey.map((column) => key[column]));
}

export function keyFromRow(table: TargetTable, row: Cell[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pk of table.primaryKey) {
    const index = table.columns.findIndex((c) => c.name === pk);
    out[pk] = row[index] ?? '';
  }
  return out;
}

/** Reads whole rows as text, by primary key, in primary-key order. */
export async function selectRows(
  client: pg.Client,
  table: TargetTable,
  keys: Record<string, string>[],
  options: { forUpdate: boolean },
): Promise<Cell[][]> {
  if (keys.length === 0) return [];
  const values: Cell[] = [];
  const disjuncts: string[] = [];
  for (const key of keys) {
    const parts: string[] = [];
    for (const pk of table.primaryKey) {
      values.push(key[pk] ?? null);
      parts.push(`${quoteIdent(pk)} = $${values.length}`);
    }
    disjuncts.push(`(${parts.join(' AND ')})`);
  }
  const columns = table.columns.map((c) => `${quoteIdent(c.name)}::text`).join(', ');
  const orderBy = table.primaryKey.map((pk) => quoteIdent(pk)).join(', ');
  const sql =
    `SELECT ${columns} FROM ONLY ${qualifiedName(table.schema, table.name)} ` +
    `WHERE ${disjuncts.join(' OR ')} ORDER BY ${orderBy}` +
    (options.forUpdate ? ' FOR UPDATE' : '');
  const result = await queryRows(client, sql, values);
  return result.rows;
}

/**
 * Updates one row: only the asked columns, where the primary key matches.
 * With `guardBefore`, also only where every column's text is not distinct from
 * its before-text. Returns the primary key texts of the updated row, or null
 * when no row (or more than one) was affected.
 */
export async function updateRow(
  client: pg.Client,
  table: TargetTable,
  key: Record<string, string>,
  set: Record<string, Cell>,
  guardBefore: Cell[] | null,
): Promise<Record<string, string> | null> {
  const values: Cell[] = [];
  const assignments: string[] = [];
  for (const column of table.columns) {
    if (!Object.prototype.hasOwnProperty.call(set, column.name)) continue;
    values.push(set[column.name] ?? null);
    assignments.push(`${quoteIdent(column.name)} = $${values.length}`);
  }
  if (assignments.length === 0) throw new Error('An update with no asked columns reached the database layer.');
  const conditions: string[] = [];
  for (const pk of table.primaryKey) {
    values.push(key[pk] ?? null);
    conditions.push(`${quoteIdent(pk)} = $${values.length}`);
    values.push(key[pk] ?? null);
    conditions.push(`${quoteIdent(pk)}::text = $${values.length}`);
  }
  if (guardBefore) {
    table.columns.forEach((column, i) => {
      values.push(guardBefore[i] ?? null);
      conditions.push(`${quoteIdent(column.name)}::text IS NOT DISTINCT FROM $${values.length}`);
    });
  }
  const returning = table.primaryKey.map((pk) => `${quoteIdent(pk)}::text`).join(', ');
  const sql =
    `UPDATE ONLY ${qualifiedName(table.schema, table.name)} SET ${assignments.join(', ')} ` +
    `WHERE ${conditions.join(' AND ')} RETURNING ${returning}`;
  const result = await queryRows(client, sql, values);
  if (result.rowCount !== 1 || result.rows.length !== 1) return null;
  const out: Record<string, string> = {};
  table.primaryKey.forEach((pk, i) => {
    out[pk] = result.rows[0]![i] ?? '';
  });
  return out;
}

/** Sets the transaction's lock and statement time limits. */
export async function setLocalTimeouts(client: pg.Client, lockTimeoutMs: number, statementTimeoutMs: number): Promise<void> {
  await client.query({
    text: "SELECT pg_catalog.set_config('lock_timeout', $1, true), pg_catalog.set_config('statement_timeout', $2, true)",
    values: [`${Math.max(1, Math.floor(lockTimeoutMs))}ms`, `${Math.max(1, Math.floor(statementTimeoutMs))}ms`],
  });
}
