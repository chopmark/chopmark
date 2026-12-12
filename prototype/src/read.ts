// The read tool: one SELECT, in a read-only transaction, as the reader role,
// with a time limit and a size limit. Cells come back as Postgres's text.
//
// The query runs through a cursor (DECLARE ... CURSOR FOR <query>) on a fresh
// connection that is closed afterwards. The extended protocol refuses more than
// one statement; DECLARE refuses anything but a query and refuses data-modifying
// WITH clauses; the transaction is READ ONLY; the role can only SELECT the
// chosen tables.

import type pg from 'pg';
import type { Limits } from './config.js';
import { closeQuietly, describeError, openConnection, queryRows, type Cell } from './db.js';
import { Refusal } from './preview.js';
import { setLocalTimeouts } from './rows.js';

export interface ReadResult {
  columns: { name: string; type: string }[];
  rows: Cell[][];
  rowCount: number;
  truncated: boolean;
  note: string;
}

export const MAX_SQL_LENGTH = 100_000;

export async function runRead(readerUrl: string, limits: Limits, sql: unknown): Promise<ReadResult> {
  if (typeof sql !== 'string' || sql.trim().length === 0) throw new Refusal('Give one SELECT statement.');
  if (sql.length > MAX_SQL_LENGTH) throw new Refusal(`The query is longer than ${MAX_SQL_LENGTH} characters.`);
  const query = sql.trim().replace(/;\s*$/, '');

  let client: pg.Client | undefined;
  try {
    try {
      client = await openConnection(readerUrl, { purpose: 'read' });
    } catch (error) {
      throw new Refusal(`Chopmark could not connect to the database: ${describeError(error)}`);
    }
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await setLocalTimeouts(client, limits.lockTimeoutMs, limits.readTimeoutMs);
    try {
      // queryMode 'extended' sends Parse/Bind/Execute, which refuses more than one statement.
      await client.query({ text: `DECLARE chopmark_read NO SCROLL CURSOR FOR ${query}`, queryMode: 'extended' } as pg.QueryConfig);
    } catch (error) {
      throw new Refusal(`The database refused the query: ${describeError(error)}`);
    }

    const rows: Cell[][] = [];
    let fields: pg.FieldDef[] = [];
    let bytes = 0;
    let truncated = false;
    for (;;) {
      let batch: { rows: Cell[][]; fields: pg.FieldDef[] };
      try {
        batch = await queryRows(client, 'FETCH FORWARD 200 FROM chopmark_read');
      } catch (error) {
        throw new Refusal(`The query failed: ${describeError(error)}`);
      }
      if (fields.length === 0) fields = batch.fields;
      if (batch.rows.length === 0) break;
      for (const row of batch.rows) {
        const size = row.reduce((sum, cell) => sum + (cell === null ? 4 : Buffer.byteLength(cell, 'utf8')), 0);
        if (rows.length >= limits.readMaxRows || bytes + size > limits.readMaxBytes) {
          truncated = true;
          break;
        }
        rows.push(row);
        bytes += size;
      }
      if (truncated) break;
    }

    const typeNames = new Map<string, string>();
    for (const field of fields) {
      const key = `${field.dataTypeID}/${field.dataTypeModifier}`;
      if (typeNames.has(key)) continue;
      const result = await queryRows(client, 'SELECT pg_catalog.format_type($1::oid, $2::int)', [String(field.dataTypeID), String(field.dataTypeModifier)]);
      typeNames.set(key, result.rows[0]?.[0] ?? String(field.dataTypeID));
    }
    await client.query('ROLLBACK');
    return {
      columns: fields.map((f) => ({ name: f.name, type: typeNames.get(`${f.dataTypeID}/${f.dataTypeModifier}`) ?? '' })),
      rows,
      rowCount: rows.length,
      truncated,
      note: truncated
        ? `Only the first ${rows.length} rows are shown (limits: ${limits.readMaxRows} rows, ${limits.readMaxBytes} bytes). Narrow the query.`
        : 'Cells are Postgres text; null is a missing value, distinct from empty text.',
    };
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    if (error instanceof Refusal) throw error;
    throw new Refusal(`The read failed: ${describeError(error)}`);
  } finally {
    await closeQuietly(client);
  }
}
