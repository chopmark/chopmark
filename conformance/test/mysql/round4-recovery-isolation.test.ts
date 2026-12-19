// Addendum 2 of M6-rulings.md, C6 (fix round 4): recovery's lock-free read of the change's rows is
// sound only under READ COMMITTED (B6: 0 stale reads in 22,500 probes in recovery's statement order;
// under REPEATABLE READ with an earlier plain read, every probe stale). So recovery sets READ
// COMMITTED itself, in its own session, and does not take the server's default.
//
// Here the server's default isolation level is SERIALIZABLE (round4-lost-reply-race.test.ts runs
// the same history, 400 times, with the default at REPEATABLE READ, which is also MySQL's own).
// The lost-reply history: an approved update whose COMMIT reply is dropped; recovery settles it.
//
//   MY-R4-ISO-01  recovery's round in the writer's general log: READ COMMITTED set before its
//                 transaction and no other level; the marker row FOR SHARE before the rows; the
//                 change settles "applied" (the commit is seen);
//   MY-R4-ISO-02  the same for a change whose COMMIT never arrived: no false "applied", and every
//                 round sets READ COMMITTED itself.
//
// Assumptions: A32, A-R3-12, A-R7-W9 (ASSUMPTIONS.md).

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { waitFor } from '../helpers/chopmark.ts';
import { generalLogOf } from './helpers/inspect.ts';
import { within } from './helpers/narrow.ts';
import { isMarkerRead, isRowRead, threadsOf } from './helpers/round4-write.ts';
import { PASSPHRASE, startMysqlScenario, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE iso (id INT PRIMARY KEY, v VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO iso VALUES (1, 'o'), (2, 'o'), (3, 'o');
`;
const ENV = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '200', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '1000' };

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.iso'], viaProxy: true, serveEnv: ENV, serverArgs: ['--transaction-isolation=SERIALIZABLE'] });
  assert.equal(await s.db.value('SELECT @@global.transaction_isolation'), 'SERIALIZABLE', 'the server\'s default isolation level');
});

after(async () => {
  s?.proxy?.disarm();
  if (s?.proxy?.holding()) s.proxy.release('drop');
  await s?.stop();
});

async function proposeRow(row: number): Promise<string> {
  const p = await s.agent.call('propose', { table: 'app.iso', reason: 'Isolation.', operations: [{ key: { id: String(row) }, set: { v: `n${row}` } }] });
  assert.equal(p.status, 'pending');
  return p.change_id;
}

/** Approves with the COMMIT's fate decided at the proxy; returns the settled status and recovery's rounds for the change (each a thread's statements). */
async function lostReply(row: number, fault: 'drop-after' | 'drop-before'): Promise<{ status: any; rounds: string[][] }> {
  const id = await proposeRow(row);
  const mark = (await generalLogOf(s.db, WRITER)).length;
  const fired = s.proxy!.arm('COMMIT', fault);
  assert.equal((await within(20_000, 'the approve response', s.browser.decide(id, 'approve', PASSPHRASE))).status, 303);
  await within(5000, 'the fault on COMMIT', fired);
  const status = await waitFor('recovery to settle the change', async () => {
    const x = await s.agent.call('status', { change_id: id });
    return x.status === 'unknown' || x.status === 'approved' ? undefined : x;
  }, 30_000, 20);
  const window = (await generalLogOf(s.db, WRITER)).slice(mark);
  const rounds = [...threadsOf(window).values()]
    .filter((own) => own.some((e) => isMarkerRead(e.argument, id)) && !own.some((e) => /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(e.argument)))
    .map((own) => own.map((e) => e.argument));
  return { status, rounds };
}

function assertReadCommitted(rounds: string[][]): void {
  assert.ok(rounds.length >= 1, 'a recovery round for the change is in the writer\'s general log');
  for (const sql of rounds) {
    const shown = sql.map((q) => q.replace(/\s+/g, ' ').slice(0, 80)).join(' | ');
    const level = sql.findIndex((q) => /^\s*SET\s+(SESSION\s+)?TRANSACTION\s+ISOLATION\s+LEVEL\s+READ\s+COMMITTED\b/i.test(q) || /transaction_isolation\s*=\s*'?READ-COMMITTED/i.test(q));
    const begin = sql.findIndex((q) => /^\s*(START\s+TRANSACTION|BEGIN)\b/i.test(q));
    assert.ok(level >= 0 && begin > level, `the server's default is SERIALIZABLE: recovery sets READ COMMITTED itself, before its transaction starts: ${shown}`);
    assert.ok(!sql.some((q) => /ISOLATION\s+LEVEL\s+(REPEATABLE\s+READ|SERIALIZABLE|READ\s+UNCOMMITTED)/i.test(q)), `no other isolation level in the round: ${shown}`);
    const rows = sql.findIndex((q) => isRowRead(q, 'iso'));
    if (rows >= 0) assert.doesNotMatch(sql[rows]!, /\bFOR\s+(SHARE|UPDATE)\b|LOCK\s+IN\s+SHARE\s+MODE/i, 'the rows are read with no row lock (R3-4)');
  }
}

// Fails when: recovery takes the server's default isolation level: under SERIALIZABLE its plain reads lock the application's rows; under REPEATABLE READ its row read can be from before the commit its marker read waited for (B6).
test('MY-R4-ISO-01 (C6): with the server\'s default at SERIALIZABLE, recovery\'s round sets READ COMMITTED itself; a committed change whose reply was lost settles "applied"', async () => {
  const { status, rounds } = await lostReply(1, 'drop-after');
  assert.equal(status.status, 'applied', status.status_reason);
  assert.equal(await s.db.value('SELECT v FROM app.iso WHERE id = 1'), 'n1');
  assertReadCommitted(rounds);
  assert.ok(rounds.some((sql) => sql.some((q) => isRowRead(q, 'iso'))), 'a round read the change\'s rows');
});

// Fails when: the same for a COMMIT that never reached MySQL: a false verdict, or a round without READ COMMITTED of its own.
test('MY-R4-ISO-02 (C6): with the server\'s default at SERIALIZABLE, a change whose COMMIT never arrived settles truthfully, in rounds that set READ COMMITTED themselves', async () => {
  const { status, rounds } = await lostReply(2, 'drop-before');
  assert.equal(await s.db.value('SELECT v FROM app.iso WHERE id = 2'), 'o', 'the COMMIT never arrived: the row holds its value from before');
  assert.notEqual(status.status, 'applied', `a false "applied": ${status.status_reason}`);
  assertReadCommitted(rounds);
});
