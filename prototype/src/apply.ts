// Apply and recovery (design section 5).
//
// Apply runs in one transaction:
//   1. take a transaction-level advisory lock derived from the change id;
//   2. lock the table against ALTER TABLE (ROW EXCLUSIVE, as an UPDATE would), then check
//      its columns and types (and that it is still supported);
//   3. insert the marker row into chopmark.applied (already there: it was applied);
//   4. lock the target rows in primary-key order, compare every column's text with
//      the before-image, and update only the asked columns where every column's
//      text is still the before-text (exactly one row each);
//   5. SET CONSTRAINTS ALL IMMEDIATE, read the rows back, and require every cell
//      to equal the approved after-image (except automatic columns);
//   6. on any mismatch roll back and write nothing;
//   7. commit.
//
// If the reply to COMMIT is lost, the outcome is unknown. Recovery opens a new
// connection and takes the same advisory lock, which it can only get once the
// original transaction has ended either way, then reads the marker.

import type pg from 'pg';
import { compatibility, readTable, shapeDifference, tableLabel, tableShape, type TableSettings } from './catalog.js';
import type { Limits } from './config.js';
import { closeQuietly, conversationLost, describeError, destroyQuietly, isDatabaseError, openConnection, queryRows, type Cell } from './db.js';
import { sha256Hex } from './digest.js';
import { rowDigest, type Attempt, type Change, type Execution } from './model.js';
import { keyFromRow, keyText, selectRows, setLocalTimeouts, targetOf, updateRow } from './rows.js';
import { qualifiedName } from './sql.js';

export interface ApplyContext {
  writerUrl: string;
  limits: Limits;
}

export type ApplyOutcome =
  | { status: 'applied'; execution: Execution; appliedRows: Cell[][] | null }
  | { status: 'stale'; reason: string }
  | { status: 'not applied'; reason: string }
  | { status: 'unknown'; reason: string };

export type RecoveryOutcome =
  | { status: 'applied'; transactionId: string; transactionTime: string }
  | { status: 'not applied'; reason: string }
  | { status: 'unknown'; reason: string };

/** The advisory lock key for a change: 64 bits of SHA-256 over a fixed prefix and the change id. */
export function advisoryKey(changeId: string): string {
  const hex = sha256Hex(`chopmark apply ${changeId}`).slice(0, 16);
  return BigInt.asIntN(64, BigInt(`0x${hex}`)).toString();
}

class Stop extends Error {
  constructor(readonly outcome: ApplyOutcome) {
    super(outcome.status);
  }
}

const stale = (reason: string) => new Stop({ status: 'stale', reason });
const notApplied = (reason: string) => new Stop({ status: 'not applied', reason });

function settingsOf(change: Change): TableSettings {
  return {
    schema: change.table.schema,
    name: change.table.name,
    automaticColumns: change.automaticColumns,
    acknowledgedTriggers: change.acknowledgedTriggers,
    acceptUnseenEffects: change.acceptUnseenEffects,
  };
}

async function readMarker(client: pg.Client, changeId: string): Promise<{ digest: string; transactionId: string; transactionTime: string } | null> {
  const result = await queryRows(
    client,
    'SELECT digest, xact_id::text, applied_at::text FROM chopmark.applied WHERE change_id = $1',
    [changeId],
  );
  const row = result.rows[0];
  if (!row) return null;
  return { digest: row[0] ?? '', transactionId: row[1] ?? '', transactionTime: row[2] ?? '' };
}

/**
 * Applies an approved change. `saveAttempt` is called with the transaction id and
 * the rows read back just before COMMIT is sent, so that a lost reply can still
 * end in a complete receipt.
 */
export async function applyChange(
  ctx: ApplyContext,
  change: Change,
  approver: string,
  saveAttempt: (attempt: Attempt) => void,
): Promise<ApplyOutcome> {
  const label = tableLabel(change.table.schema, change.table.name);
  const startedAt = new Date().toISOString();
  let client: pg.Client | undefined;
  try {
    client = await openConnection(ctx.writerUrl, { purpose: 'apply' });
  } catch (error) {
    return { status: 'not applied', reason: `Chopmark could not connect to the database: ${describeError(error)}. Nothing was written.` };
  }

  let commitSent = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    await setLocalTimeouts(client, ctx.limits.lockTimeoutMs, ctx.limits.statementTimeoutMs);

    // 1. Advisory lock: one apply or recovery of this change at a time.
    await client.query({ text: 'SELECT pg_catalog.pg_advisory_xact_lock($1::bigint)', values: [advisoryKey(change.id)] });

    // 2. Columns and types as they were; the table still supported. The table lock (the one an
    //    UPDATE takes anyway) is taken first, so no ALTER TABLE can commit between this check and the write.
    const named = await readTable(client, change.table.schema, change.table.name);
    if (!named) throw stale(`table ${label} no longer exists`);
    await client.query(`LOCK TABLE ONLY ${qualifiedName(named.schema, named.name)} IN ROW EXCLUSIVE MODE`);
    const info = await readTable(client, change.table.schema, change.table.name);
    if (!info) throw stale(`table ${label} no longer exists`);
    const difference = shapeDifference(change.shape, tableShape(info));
    if (difference) throw stale(`the table changed since the review: ${difference}`);
    const compat = compatibility(info, settingsOf(change));
    if (!compat.supported) throw stale(`table ${label} is no longer supported: ${compat.reasons.join('; ')}`);
    const table = targetOf(info);
    const pk = change.primaryKey;

    // 3. The marker row. Present already: an earlier attempt applied this change.
    const inserted = await queryRows(
      client,
      `INSERT INTO chopmark.applied (change_id, digest, approver) VALUES ($1, $2, $3)
       ON CONFLICT (change_id) DO NOTHING
       RETURNING xact_id::text, applied_at::text`,
      [change.id, change.digest, approver],
    );
    if (inserted.rows.length === 0) {
      const marker = await readMarker(client, change.id);
      await client.query('ROLLBACK');
      if (!marker || marker.digest !== change.digest) {
        return { status: 'not applied', reason: 'chopmark.applied holds a different record for this change id. Nothing was written.' };
      }
      return {
        status: 'applied',
        appliedRows: change.attempt?.readBack ?? null,
        execution: {
          outcome: 'applied',
          transactionId: marker.transactionId,
          transactionTime: marker.transactionTime,
          rowDigests: rowDigestsOf(change, change.attempt?.readBack ?? null),
          learnedFrom: 'marker from an earlier attempt',
        },
      };
    }
    const transactionId = inserted.rows[0]![0] ?? '';
    const transactionTime = inserted.rows[0]![1] ?? '';

    // 4. Lock the rows in primary-key order and check every column's text.
    const current = await selectRows(client, table, change.rows.map((r) => r.key), { forUpdate: true });
    const currentByKey = new Map<string, Cell[]>();
    for (const row of current) currentByKey.set(keyText(pk, keyFromRow(table, row)), row);
    for (const row of change.rows) {
      const k = keyText(pk, row.key);
      const now = currentByKey.get(k);
      if (!now) throw stale(`the row with primary key ${k} no longer exists, or its key changed`);
      const i = row.before.findIndex((cell, idx) => cell !== now[idx]);
      if (i >= 0) {
        throw stale(`the row with primary key ${k} changed since the review: column "${change.columns[i]!.name}" was ${JSON.stringify(row.before[i])} and is now ${JSON.stringify(now[i])}`);
      }
    }
    for (const row of change.rows) {
      const k = keyText(pk, row.key);
      const afterKey = await updateRow(client, table, row.key, row.asked, row.before);
      if (!afterKey) throw stale(`the row with primary key ${k} did not match its before-image when updated`);
      if (keyText(pk, afterKey) !== keyText(pk, row.afterKey)) {
        throw notApplied(`the row with primary key ${k} came out with key ${keyText(pk, afterKey)}, but the review showed ${keyText(pk, row.afterKey)}`);
      }
    }

    // 5. Deferred constraints now, then read back and compare with the approved after-images.
    await client.query('SET CONSTRAINTS ALL IMMEDIATE');
    const readBack = await selectRows(client, table, change.rows.map((r) => r.afterKey), { forUpdate: false });
    const readByKey = new Map<string, Cell[]>();
    for (const row of readBack) readByKey.set(keyText(pk, keyFromRow(table, row)), row);
    const orderedReadBack: Cell[][] = [];
    for (const row of change.rows) {
      const k = keyText(pk, row.afterKey);
      const now = readByKey.get(k);
      if (!now) throw notApplied(`the row with primary key ${k} could not be read back after the update`);
      for (let i = 0; i < change.columns.length; i++) {
        const name = change.columns[i]!.name;
        if (change.automaticColumns.includes(name)) continue;
        if (now[i] !== row.after[i]) {
          throw notApplied(
            `the database produced a different result than the review showed: row ${k}, column "${name}": reviewed ${JSON.stringify(row.after[i])}, now ${JSON.stringify(now[i])}`,
          );
        }
      }
      orderedReadBack.push(now);
    }

    // 7. Commit. Save what recovery will need first.
    try {
      saveAttempt({ startedAt, transactionId, transactionTime, readBack: orderedReadBack });
    } catch (error) {
      throw notApplied(`Chopmark could not save its record before committing (${error instanceof Error ? error.message : String(error)})`);
    }
    commitSent = true;
    await client.query('COMMIT');
    return {
      status: 'applied',
      appliedRows: orderedReadBack,
      execution: {
        outcome: 'applied',
        transactionId,
        transactionTime,
        rowDigests: rowDigestsOf(change, orderedReadBack),
        learnedFrom: 'commit reply',
      },
    };
  } catch (error) {
    if (error instanceof Stop) {
      await client.query('ROLLBACK').catch(() => {});
      const stopped = error.outcome as { status: 'stale' | 'not applied'; reason: string };
      return { status: stopped.status, reason: `${capitalise(stopped.reason)}. Nothing was written.` };
    }
    if (commitSent) {
      if (conversationLost(error)) {
        return {
          status: 'unknown',
          reason: `The reply to COMMIT was lost (${describeError(error)}). Chopmark will find out whether it committed once it can take this change's lock.`,
        };
      }
      return { status: 'not applied', reason: `The database refused to commit: ${describeError(error)}. Nothing was written.` };
    }
    if (conversationLost(error)) {
      return {
        status: 'not applied',
        reason: `The connection was lost before COMMIT was sent (${describeError(error)}). The transaction cannot have committed. Nothing was written.`,
      };
    }
    await client.query('ROLLBACK').catch(() => {});
    if (isDatabaseError(error) && error.code === '55P03') {
      return { status: 'not applied', reason: `The rows or this change were locked by another session (${describeError(error)}). Nothing was written.` };
    }
    return { status: 'not applied', reason: `The database refused the change: ${describeError(error)}. Nothing was written.` };
  } finally {
    if (commitSent) destroyQuietly(client);
    await closeQuietly(client);
  }
}

function capitalise(text: string): string {
  return text.length > 0 ? text[0]!.toUpperCase() + text.slice(1) : text;
}

function rowDigestsOf(change: Change, readBack: Cell[][] | null): Execution['rowDigests'] {
  if (!readBack) return [];
  return change.rows.map((row, i) => ({ key: row.afterKey, digest: readBack[i] ? rowDigest(readBack[i]!) : '' }));
}

/** Decides the outcome of a change whose COMMIT reply was lost. */
export async function recoverChange(ctx: ApplyContext, change: Change): Promise<RecoveryOutcome> {
  let client: pg.Client | undefined;
  try {
    client = await openConnection(ctx.writerUrl, { purpose: 'recovery', connectTimeoutMs: 5000 });
  } catch (error) {
    return { status: 'unknown', reason: `Recovery could not connect: ${describeError(error)}` };
  }
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    await setLocalTimeouts(client, ctx.limits.recoveryLockTimeoutMs, ctx.limits.statementTimeoutMs);
    try {
      await client.query({ text: 'SELECT pg_catalog.pg_advisory_xact_lock($1::bigint)', values: [advisoryKey(change.id)] });
    } catch (error) {
      if (isDatabaseError(error) && error.code === '55P03') {
        return { status: 'unknown', reason: 'The original transaction may still be open: its lock is held. Chopmark will try again.' };
      }
      throw error;
    }
    // A new statement takes a new snapshot, after the lock was granted.
    const marker = await readMarker(client, change.id);
    await client.query('ROLLBACK');
    if (marker && marker.digest === change.digest) {
      return { status: 'applied', transactionId: marker.transactionId, transactionTime: marker.transactionTime };
    }
    if (marker) return { status: 'unknown', reason: 'chopmark.applied holds a different digest for this change id.' };
    return { status: 'not applied', reason: 'The transaction ended without committing (no marker row). Nothing was written.' };
  } catch (error) {
    return { status: 'unknown', reason: `Recovery failed: ${describeError(error)}. Chopmark will try again.` };
  } finally {
    await closeQuietly(client);
  }
}
