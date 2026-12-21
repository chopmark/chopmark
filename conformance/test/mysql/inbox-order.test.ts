// Ruling R39 of the owner's decisions (Addendum 10, 22 December 2026; the capture of the final
// build), on a MySQL install: the order of "Needs a look" is stable, by the time each change was
// proposed, then by its id. The Postgres side is ../inbox-order.test.ts.
//
//   MY-R39-01  four changes under Needs a look, proposed at different times and brought there in
//              another order (two stale, two that Chopmark cannot decide under ruling R12, a lost
//              reply to a COMMIT that committed, which recovery reads and saves again): on five
//              reloads of the Inbox the group's order is the same, and it is the order of proposal,
//              then id (newest or oldest first: the ruling does not say which)
//
// On the build of R12 (B19) the group is ordered by each record's last update (store.rs,
// `attention`).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { sleep, waitFor } from '../helpers/chopmark.ts';
import * as C from '../helpers/closing.ts';
import { CANNOT } from './helpers/no-witness.ts';
import { PASSPHRASE, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE payouts (id INT PRIMARY KEY, status VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO payouts VALUES (1, 'queued'), (2, 'queued'), (3, 'queued'), (4, 'queued');
`;
const SERVE_ENV = { CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '1500', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200', CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300' };

let s: MysqlScenario;
const ids: string[] = [];

const recordOf = (id: string) => JSON.parse(readFileSync(join(s.dataDir, 'changes', `${id}.json`), 'utf8'));

async function propose(row: number): Promise<string> {
  return (await s.agent.call('propose', { table: 'app.payouts', reason: `Mark payout ${row} as sent.`, operations: [{ key: { id: String(row) }, set: { status: 'sent' } }] })).change_id;
}

/** Another session changes the row first; the approval then finds it stale. */
async function stale(id: string, row: number): Promise<void> {
  await s.db.exec(`UPDATE app.payouts SET status = 'held' WHERE id = ${row}`);
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  assert.equal(recordOf(id).status, 'stale', `the state: ${recordOf(id).statusReason}`);
}

/** Ruling R12: the reply to a COMMIT that committed is lost; recovery's first round says it cannot decide. */
async function cannotDecide(id: string): Promise<void> {
  const fired = s.proxy!.arm('COMMIT', 'drop-after');
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  assert.match(await fired, /dropped the reply to COMMIT/);
  await waitFor(`change ${id} to say "${CANNOT}"`, async () => String(recordOf(id).statusReason ?? '').startsWith(`Unknown. ${CANNOT}`), 60_000, 100);
}

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.payouts'], viaProxy: true, serveEnv: SERVE_ENV });
  for (const row of [1, 2, 3, 4]) {
    ids.push(await propose(row));
    await sleep(30);
  }
  await stale(ids[2]!, 3);
  await cannotDecide(ids[0]!);
  await stale(ids[3]!, 4);
  await cannotDecide(ids[1]!);
});

after(async () => {
  s?.proxy?.disarm();
  await s?.stop();
});

test('MY-R39-01 (R39): four changes under Needs a look, two of which recovery reads again: on five reloads the group keeps one order, by the time each change was proposed, then its id', async () => {
  const created = Object.fromEntries(ids.map((id) => [id, String(recordOf(id).createdAt)]));
  assert.equal(new Set(Object.values(created)).size, 4, `not built: four different proposal times: ${JSON.stringify(created)}`);
  const reloads: string[][] = [];
  for (let i = 0; i < 5; i++) {
    if (i > 0) await sleep(400);
    reloads.push(C.needsALook((await s.browser.get(s.browser.path('/'))).text).ids);
  }
  assert.deepEqual(C.needsALookOrderProblems(reloads, created), []);
});
