// Ruling R39 of the owner's decisions (Addendum 10, 22 December 2026; the capture of the final
// build): the order of "Needs a look" is stable. The same change kept moving between first, third and
// fourth on reloads seconds apart. The list is ordered by the time each change was proposed, then by
// its id. The MySQL side is mysql/inbox-order.test.ts.
//
//   PG-R39-01  four changes under Needs a look, proposed at different times and brought there in
//              another order (two stale, two that Chopmark cannot decide, which recovery reads, and
//              saves, every round): on five reloads of the Inbox the group's order is the same, and
//              it is the order of proposal, then id (newest or oldest first: the ruling does not say
//              which)
//
// Why it moved on the build of R12 (B19): the group is ordered by each record's last update
// (store.rs, `attention`), and recovery saves a change it cannot decide in every round.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { sleep, waitFor } from './helpers/chopmark.ts';
import * as C from './helpers/closing.ts';
import { PASSPHRASE, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id integer PRIMARY KEY, v text NOT NULL);
INSERT INTO t SELECT g, 'before ' || g FROM pg_catalog.generate_series(1, 10) g;
`;
const SERVE_ENV = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200', CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '60000' };
const CANNOT_DECIDE = 'Chopmark cannot decide this from the database';

let s: Scenario;
const ids: string[] = [];

const recordOf = (id: string) => JSON.parse(readFileSync(join(s.dataDir, 'changes', `${id}.json`), 'utf8'));

/** `promise`, or a failure naming `what` once `ms` have passed. */
async function within<T>(ms: number, what: string, promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what}: not within ${ms} ms`)), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

async function propose(row: number): Promise<string> {
  return (await s.agent.call('propose', { table: 'public.t', reason: `Change v of row ${row}.`, operations: [{ key: { id: String(row) }, set: { v: `after ${row}` } }] })).change_id;
}

/** Another session changes the row first; the approval then finds it stale. */
async function stale(id: string, row: number): Promise<void> {
  await s.db.query(`UPDATE t SET v = 'changed by the application' WHERE id = ${row}`);
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  assert.equal(recordOf(id).status, 'stale', `the state: ${recordOf(id).statusReason}`);
}

/** As close-unknown.test.ts: the reply to COMMIT lost, recovery's first look held while the marker row is removed. */
async function cannotDecide(id: string): Promise<void> {
  const committed = s.proxy!.arm('COMMIT', 'drop-after');
  const decided = s.browser.decide(id, 'approve', PASSPHRASE);
  await within(30_000, 'the reply to COMMIT to be lost', committed);
  const paused = s.proxy!.arm('LOCK TABLE chopmark.applied IN ACCESS SHARE MODE', 'pause');
  try {
    assert.equal((await within(30_000, 'the approval to be answered', decided)).status, 303);
    await within(30_000, "recovery's first look", paused);
    await s.db.query('DELETE FROM chopmark.applied WHERE change_id = $1', [id]);
  } finally {
    if (s.proxy!.holding()) s.proxy!.release('forward');
  }
  await waitFor(`change ${id} to say "${CANNOT_DECIDE}"`, async () => String(recordOf(id).statusReason ?? '').startsWith(`Unknown. ${CANNOT_DECIDE}`), 60_000, 100);
}

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.t'], viaProxy: true, serveEnv: SERVE_ENV });
  // Proposed in this order, at different times.
  for (const row of [1, 2, 3, 4]) {
    ids.push(await propose(row));
    await sleep(30);
  }
  // Brought under Needs a look in another order.
  await stale(ids[2]!, 3);
  await cannotDecide(ids[0]!);
  await stale(ids[3]!, 4);
  await cannotDecide(ids[1]!);
});

after(async () => {
  if (s?.proxy?.holding()) s.proxy.release('forward');
  await s?.stop();
});

test('PG-R39-01 (R39): four changes under Needs a look, two of which recovery saves every round: on five reloads the group keeps one order, by the time each change was proposed, then its id', async () => {
  const created = Object.fromEntries(ids.map((id) => [id, String(recordOf(id).createdAt)]));
  assert.equal(new Set(Object.values(created)).size, 4, `not built: four different proposal times: ${JSON.stringify(created)}`);
  const reloads: string[][] = [];
  for (let i = 0; i < 5; i++) {
    if (i > 0) await sleep(400);
    reloads.push(C.needsALook((await s.browser.get(s.browser.path('/'))).text).ids);
  }
  assert.deepEqual(C.needsALookOrderProblems(reloads, created), []);
});
