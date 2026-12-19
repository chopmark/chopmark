// Ruling R3-4 (M5-rulings.md; audit M5-3): an unknown change must not harm the application.
//   - Recovery holds the marker row FOR SHARE (which waits out the apply's own transaction), then
//     reads the change's rows without row locks, from one consistent snapshot.
//   - A change that recovery has judged the same way three times in a row is retried with a
//     growing interval: it doubles each round up to 5 minutes. A restart of serve starts the
//     interval again.
//   - With an unknown change that never settles, an application transaction that updates the
//     change's rows is never chosen as a deadlock victim and never waits on Chopmark for more than
//     a few milliseconds.
//
// The audit's script b3 (engines/A5/B/scripts/b3-stuck.ts): a two-row change committed with its
// reply lost; the application then sets row 1 to another value. The marker is sealed, the attempt
// on record, the rows hold neither image: unknown for ever. On fix2 recovery read the rows FOR SHARE
// every 2 s; an application UPDATE waited about 1 s, and the application's transaction was the
// deadlock victim 8 times of 8.
//
//   MY-R3-REC-01  while recovery runs round after round, the writer holds no record lock on the
//                 application's rows (performance_schema.data_locks, sampled), and recovery's
//                 statements on the table carry no locking clause (the general log);
//   MY-R3-REC-02  20 application transactions that update row 2, then row 1 (the order that
//                 deadlocked on fix2): none is a deadlock victim, none waits 50 ms on a lock
//                 (each statement's LOCK_TIME, which counts row-lock waits on 26.10);
//   MY-R3-REC-03  over 40 s with a 1 s interval: the rounds (counted in the general log) are
//                 clearly fewer than one per 2 s, and the gaps after the third grow, doubling;
//                 after a restart of serve the next rounds come at the base interval again.
//
// The 5-minute ceiling itself is not waited for (it needs more than the runner's 600 s per test).
//
// Assumptions: A32, A-R3-12 (ASSUMPTIONS.md, "Fifth round").

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { sleep, waitFor } from '../helpers/chopmark.ts';
import { dataLocks, generalLogOf, hexText, type LogEntry } from './helpers/inspect.ts';
import { PASSPHRASE, restartServe, startMysqlScenario, statuses, WRITER, type MysqlScenario } from './helpers/scenario.ts';
import type { TextConnection } from './helpers/mysql-server.ts';

const SCHEMA = `
CREATE TABLE m (id INT PRIMARY KEY, v VARCHAR(60) NOT NULL) ENGINE=InnoDB;
INSERT INTO m VALUES (1, 'a'), (2, 'a'), (3, 'a');
`;
const SLOW = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '600000', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '1000' };
const FAST = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '1000' };
const BASE_MS = 1000;
const PACED = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: String(BASE_MS), CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '1000' };

let s: MysqlScenario;
let changeId = '';

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.m'], viaProxy: true, serveEnv: SLOW });
  const p = await s.agent.call('propose', { table: 'app.m', reason: 'Two rows.', operations: [{ key: { id: '1' }, set: { v: 'x1' } }, { key: { id: '2' }, set: { v: 'x2' } }] });
  changeId = p.change_id;
  const fired = s.proxy!.arm('COMMIT', 'drop-after');
  assert.equal((await s.browser.decide(changeId, 'approve', PASSPHRASE)).status, 303);
  assert.match(await fired, /dropped the reply to COMMIT/);
  const st = await s.agent.call('status', { change_id: changeId });
  assert.equal(st.status, 'unknown', st.status_reason);
  // It committed; then the application sets row 1 to another value: the change never settles.
  assert.equal((await s.db.rows('SELECT v FROM app.m WHERE id = 2'))[0]![0], 'x2');
  await s.db.exec("UPDATE app.m SET v = 'later' WHERE id = 1");
});

after(async () => {
  await s?.stop();
});

/** Recovery's statements in a slice of the writer's log: threads that read the change's marker FOR SHARE and write nothing. */
function recoveryThreads(entries: LogEntry[]): Map<string, LogEntry[]> {
  const byThread = new Map<string, LogEntry[]>();
  for (const e of entries) if (e.command === 'Query') byThread.set(e.thread, [...(byThread.get(e.thread) ?? []), e]);
  const hex = Buffer.from(changeId, 'utf8').toString('hex');
  const out = new Map<string, LogEntry[]>();
  for (const [thread, own] of byThread) {
    const readsMarker = own.some((e) => /chopmark`?\.`?applied`?[\s\S]*\bFOR\s+SHARE\b/i.test(e.argument) && (e.argument.includes(changeId) || e.argument.toLowerCase().includes(hex)));
    const writes = own.some((e) => /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(e.argument));
    if (readsMarker && !writes) out.set(thread, own);
  }
  return out;
}

/**
 * Recovery rounds in a slice of the writer's log: each round reads the change's marker row FOR
 * SHARE once. Their times (event_time, written in the session's time zone, which Chopmark fixes
 * before that read) are clustered: a gap of more than 400 ms starts a new round.
 */
function rounds(entries: LogEntry[]): number[] {
  const hex = Buffer.from(changeId, 'utf8').toString('hex');
  const times = entries
    .filter((e) => e.command === 'Query' && /chopmark`?\.`?applied`?[\s\S]*\bFOR\s+SHARE\b/i.test(e.argument) && (e.argument.includes(changeId) || e.argument.toLowerCase().includes(hex)))
    .map((e) => Date.parse(e.at.replace(' ', 'T') + 'Z'))
    .sort((x, y) => x - y);
  const starts: number[] = [];
  let previous = -Infinity;
  for (const t of times) {
    if (t - previous > 400) starts.push(t);
    previous = t;
  }
  return starts;
}

// Fails when: recovery reads the application's rows with FOR SHARE (fix2, apply.rs:792-805) or any other locking read.
test('MY-R3-REC-01: an unknown change that never settles: while recovery runs round after round, the writer holds no record lock on the application\'s rows, and recovery\'s reads of the table carry no locking clause', async () => {
  const mark = (await generalLogOf(s.db, WRITER)).length;
  await restartServe(s, FAST);
  const seen: string[] = [];
  const until = Date.now() + 6000;
  while (Date.now() < until) {
    for (const l of await dataLocks(s.db, WRITER)) if (l.table === 'app.m' && l.type === 'RECORD') seen.push(`${l.mode} ${l.status} ${l.data}`);
    await sleep(10);
  }
  const window = (await generalLogOf(s.db, WRITER)).slice(mark);
  const recovery = recoveryThreads(window);
  assert.ok(recovery.size >= 2, `recovery ran in the window (${recovery.size} rounds seen)`);
  const reads = [...recovery.values()].flat().filter((e) => /`?app`?\.`?m`?\b/.test(e.argument) && !/\bWHERE\s+FALSE\b/i.test(e.argument) && !/information_schema/i.test(e.argument));
  assert.ok(reads.length > 0, 'recovery read the change\'s rows');
  const locking = reads.filter((e) => /\bFOR\s+(SHARE|UPDATE)\b|\bLOCK\s+IN\s+SHARE\s+MODE\b/i.test(e.argument));
  assert.deepEqual(locking.map((e) => e.argument), [], 'recovery\'s reads of the application\'s rows take row locks');
  assert.deepEqual(seen, [], 'record locks the writer held on app.m while recovery ran');
  const st = await s.agent.call('status', { change_id: changeId });
  assert.equal(st.status, 'unknown', st.status_reason);
  assert.deepEqual(statuses(st), ['pending', 'approved', 'unknown']);
});

// Fails when: the application's transaction waits on recovery's row locks or is chosen as a deadlock victim (fix2: 1 s waits, 8 of 8 deadlocks lost).
test('MY-R3-REC-02: 20 application transactions updating the change\'s rows (row 2, then row 1) while recovery runs: none is a deadlock victim, none waits 50 ms on a lock', async () => {
  await restartServe(s, FAST);
  const app: TextConnection = await s.mysql.root('app');
  const failures: string[] = [];
  try {
    for (let i = 0; i < 20; i++) {
      try {
        await app.exec('START TRANSACTION');
        await app.exec(`UPDATE app.m SET v = 'app-${i}' WHERE id = 2`);
        await sleep(350); // a recovery round runs meanwhile
        await app.exec(`UPDATE app.m SET v = 'app-${i}' WHERE id = 1`);
        await app.exec('COMMIT');
      } catch (error) {
        failures.push(`try ${i}: ${(error as Error).message}`);
        await app.exec('ROLLBACK').catch(() => {});
      }
    }
    // Each statement's lock wait, as the server measured it (LOCK_TIME counts row-lock waits).
    const waits = await s.db.rows(
      `SELECT LEFT(SQL_TEXT, 60), CAST(ROUND(LOCK_TIME / 1000000000) AS CHAR) FROM performance_schema.events_statements_history_long
       WHERE THREAD_ID = ${app.threadId} AND SQL_TEXT LIKE 'UPDATE app.m %' ORDER BY EVENT_ID`,
    );
    assert.ok(waits.length >= 20, `the application's statements are in the history: ${waits.length}`);
    const long = waits.filter((w) => Number(w[1]) > 50);
    assert.deepEqual(failures, [], 'application transactions failed (a deadlock victim, or a lock wait timeout)');
    assert.deepEqual(long, [], 'application statements that waited more than 50 ms on a lock (ms)');
  } finally {
    await app.end();
  }
  const st = await s.agent.call('status', { change_id: changeId });
  assert.equal(st.status, 'unknown', st.status_reason);
});

// Fails when: recovery keeps its base interval for a change it judges the same way every round (fix2: every 2 s for ever), or a restart does not start the interval again.
test('MY-R3-REC-03: a change judged the same way three times is retried with a growing interval (over 40 s at a 1 s base: clearly fewer than one round per 2 s, the gaps doubling); a restart starts the interval again', async () => {
  const mark = (await generalLogOf(s.db, WRITER)).length;
  await restartServe(s, PACED);
  await sleep(40_000);
  const window = (await generalLogOf(s.db, WRITER)).slice(mark);
  const starts = rounds(window);
  const gaps = starts.slice(1).map((t, i) => t - starts[i]!);
  const shown = `rounds at ${starts.map((t) => ((t - starts[0]!) / 1000).toFixed(1)).join(', ')} s`;
  assert.ok(starts.length >= 4, `recovery kept trying: ${shown}`);
  assert.ok(starts.length < 20, `clearly fewer than one round per 2 s over 40 s: ${shown}`);
  assert.ok(starts.length <= 10, `the interval grew (at a fixed 1 s about 40 rounds; doubling after three, about 7): ${shown}`);
  // After the first three rounds, each gap is about twice the one before.
  const later = gaps.slice(2);
  for (let i = 1; i < later.length; i++) assert.ok(later[i]! >= later[i - 1]! * 1.5, `the gaps grow: ${gaps.map((g) => g + ' ms').join(', ')}`);
  assert.ok(Math.max(...gaps) >= 6 * BASE_MS, `a gap of at least 6 s after 40 s (doubling from 1 s): ${gaps.join(', ')}`);
  assert.ok(Math.max(...gaps) <= 300_000, 'never more than 5 minutes');
  // A restart starts again at the base interval: three rounds in the first few seconds.
  const restartMark = (await generalLogOf(s.db, WRITER)).length;
  await restartServe(s, PACED);
  await sleep(4 * BASE_MS + 500);
  const again = rounds((await generalLogOf(s.db, WRITER)).slice(restartMark));
  assert.ok(again.length >= 3, `after a restart, rounds at the base interval: ${again.length} in ${4 * BASE_MS + 500} ms`);
  const st = await s.agent.call('status', { change_id: changeId });
  assert.equal(st.status, 'unknown', st.status_reason);
  // The change and its rows: still as the application left them; recovery wrote nothing.
  assert.equal((await s.db.rows(`SELECT COUNT(*) FROM chopmark.applied WHERE change_id = ${hexText(changeId)}`))[0]![0], '1');
  await restartServe(s, SLOW);
});
