// Ruling R4-4 (M6-rulings.md; audit M6-11): a session left behind after a lost COMMIT reply.
//   - The writer's session sets wait_timeout to 60 s in its session setup.
//   - After an apply whose COMMIT outcome is unknown, Chopmark ends that session: KILL CONNECTION
//     for its thread through the writer's control connection, repeated in each recovery round
//     until the thread is no longer listed. It kills only a thread it can identify as that
//     apply's session (R4-5: Chopmark never sends KILL for an id it cannot show to be its own).
//   - Recovery gives its verdict only after the marker row's FOR SHARE read has returned.
//   - Test: with the COMMIT held at the proxy so that MySQL does not see the client go, an
//     application UPDATE of the change's rows succeeds within 5 s, and the change settles
//     truthfully.
//
// The audit's script t6 (engines/A6/T/scripts/t6-zombie.ts): on fix3 the session sat in Sleep with
// its transaction open (wait_timeout 28,800 s), two application UPDATEs failed with 1205 after 5 s
// each, no KILL was sent, and the change said "cannot decide".
//
// The COMMIT is held with the proxy's `keep`: Chopmark waits for the reply until its own deadline
// (statementTimeoutMs 1 s + 5 s), gives up and closes its side; the server's side stays open, as
// behind a silent network fault.
//
// World 2, "COMMIT never delivered" (built once in `before`, its facts asserted case by case):
//   MY-R4-SESSION-01  the apply's session has wait_timeout 60 (seen from outside, while it is held);
//   MY-R4-SESSION-02  once Chopmark has answered "unknown", an application UPDATE of the change's
//                     row succeeds within 5 s (innodb_lock_wait_timeout 5 on the application's
//                     session: MySQL itself fails it at 5 s);
//   MY-R4-SESSION-03  a KILL naming exactly the apply's thread is in the writer's general log, sent
//                     from another connection of the writer's account, and the thread is gone;
//   MY-R4-SESSION-04  every KILL Chopmark's accounts sent names a thread that logged in as that
//                     same account; two application sessions whose connection ids sit right next
//                     to the apply's (one opened just before the approval, one just after) are
//                     alive, their transactions intact;
//   MY-R4-SESSION-05  the change settles "not applied" (the row at its before value, no marker
//                     row), saying what was seen; no transaction, no named lock left.
// World 1, "COMMIT then released and committed":
//   MY-R4-SESSION-06  the held COMMIT reaches MySQL after Chopmark gave up. Until it has, new
//                     connections of Chopmark's go nowhere, so no KILL and no recovery round can
//                     reach MySQL first. The change is "cannot decide" (ruling R12 of the owner's
//                     decisions: a marker row is no proof on MySQL after an unknown COMMIT; before
//                     R12 it settled "applied"), never "not applied" or "applied" on the way, and
//                     the session the apply left is ended.
//
// Assumptions: A-R6-1, A-R7-W5 to A-R7-W8 (ASSUMPTIONS.md, "Seventh round").

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { sleep, waitFor } from '../helpers/chopmark.ts';
import { generalLogOf, markers, openTransactions, userLocks, type LogEntry } from './helpers/inspect.ts';
import type { TextConnection } from './helpers/mysql-server.ts';
import { within } from './helpers/narrow.ts';
import { alive, APP_RW, APP_RW_PASSWORD, killsIn, MAKE_APP_RW, sessionVariable, writerThread } from './helpers/round4-write.ts';
import { noWitnessProblems, untilCannotDecide } from './helpers/no-witness.ts';
import { PASSPHRASE, READER, startMysqlScenario, statuses, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE m (id INT PRIMARY KEY, v VARCHAR(60) NOT NULL) ENGINE=InnoDB;
INSERT INTO m VALUES (1, 'a'), (2, 'a'), (3, 'a'), (8, 'a'), (9, 'a');
`;
// Chopmark waits for a reply for statementTimeoutMs + 5 s: 6 s here.
const ENV = {
  CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '500',
  CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '1000',
  CHOPMARK_LIMIT_STATEMENT_TIMEOUT_MS: '1000',
  CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '1000',
};

let s: MysqlScenario;

/** What the "never delivered" history showed, for the cases to assert on. */
const seen: {
  buildError: string | null;
  changeId: string;
  applyThread: string | null;
  waitTimeout: string | null;
  unknown: any;
  update: { ok: boolean; ms: number; error: string; lockWaitMs: number } | null;
  goneAfterMs: number;
  final: any;
  hadToDrop: boolean;
  before: { id: number; alive: boolean; own: string | null } | null;
  after: { id: number; alive: boolean; own: string | null } | null;
  othersSee: (string | null)[];
  writerLog: LogEntry[];
  readerLog: LogEntry[];
} = { buildError: null, changeId: '', applyThread: null, waitTimeout: null, unknown: null, update: null, goneAfterMs: -1, final: null, hadToDrop: false, before: null, after: null, othersSee: [], writerLog: [], readerLog: [] };

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, rootFirst: MAKE_APP_RW, tables: ['app.m'], viaProxy: true, serveEnv: ENV });
  const sessions: TextConnection[] = [];
  try {
    const p = await s.agent.call('propose', { table: 'app.m', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'z' } }] });
    seen.changeId = p.change_id;
    // An application session opened just before the approval, idle inside a transaction of its own.
    const beforeSession = await s.mysql.connect({ user: APP_RW, password: APP_RW_PASSWORD, database: 'app' });
    sessions.push(beforeSession);
    await beforeSession.exec('START TRANSACTION');
    await beforeSession.exec("UPDATE app.m SET v = 'mine-before' WHERE id = 8");
    const kept = s.proxy!.arm('COMMIT', 'keep');
    const decided = s.browser.decide(p.change_id, 'approve', PASSPHRASE);
    decided.catch(() => {});
    await within(20_000, 'the COMMIT to be held at the proxy', kept);
    seen.applyThread = await writerThread(s.db);
    // And one just after: its connection id follows the apply's.
    const afterSession = await s.mysql.root('app');
    sessions.push(afterSession);
    await afterSession.exec('START TRANSACTION');
    await afterSession.exec("UPDATE app.m SET v = 'mine-after' WHERE id = 9");
    if (seen.applyThread) seen.waitTimeout = await sessionVariable(s.db, seen.applyThread, 'wait_timeout');
    // Chopmark gives up at its reply deadline (6 s) and answers.
    const response = await within(30_000, 'the approve response', decided);
    assert.equal(response.status, 303, `approving gave ${response.status}`);
    seen.unknown = await s.agent.call('status', { change_id: p.change_id });
    const unknownAt = Date.now();
    // The application updates the change's row (to the value it holds, so the row keeps its
    // before image): MySQL lets it wait 5 s for the row lock, no longer.
    const app = await s.mysql.connect({ user: APP_RW, password: APP_RW_PASSWORD, database: 'app' });
    sessions.push(app);
    await app.exec('SET SESSION innodb_lock_wait_timeout = 5');
    const t0 = Date.now();
    let ok = true;
    let error = '';
    try {
      await within(20_000, 'the application\'s UPDATE to end', app.exec("UPDATE app.m SET v = 'a' WHERE id = 1"));
    } catch (e) {
      ok = false;
      error = (e as Error).message;
    }
    const ms = Date.now() - t0;
    const waited = await s.db.rows(
      `SELECT CAST(ROUND(LOCK_TIME / 1000000000) AS CHAR) FROM performance_schema.events_statements_history_long WHERE THREAD_ID = ${app.threadId} AND SQL_TEXT LIKE 'UPDATE app.m %' ORDER BY EVENT_ID DESC LIMIT 1`,
    );
    seen.update = { ok, ms, error, lockWaitMs: waited.length === 1 ? Number(waited[0]![0]) : -1 };
    // The apply's thread: gone?
    if (seen.applyThread) {
      const gone = await waitFor('the apply\'s thread to be gone', async () => !(await alive(s.db, seen.applyThread!)), 15_000, 50).catch(() => false);
      seen.goneAfterMs = gone ? Date.now() - unknownAt : -1;
    }
    // The verdict.
    seen.final = await waitFor('a verdict', async () => {
      const x = await s.agent.call('status', { change_id: p.change_id });
      return x.status === 'unknown' || x.status === 'approved' ? undefined : x;
    }, 30_000, 50).catch(() => null);
    if (!seen.final) seen.final = await s.agent.call('status', { change_id: p.change_id });
    // The neighbours.
    const probe = async (c: TextConnection, row: number) => {
      try {
        await within(5000, 'a neighbour\'s SELECT 1', c.value('SELECT 1'));
        return { id: c.id, alive: true, own: await c.value(`SELECT v FROM app.m WHERE id = ${row}`) };
      } catch {
        return { id: c.id, alive: false, own: null };
      }
    };
    seen.before = await probe(beforeSession, 8);
    seen.after = await probe(afterSession, 9);
    seen.othersSee = (await s.db.rows('SELECT v FROM app.m WHERE id IN (8, 9) ORDER BY id')).map((r) => r[0]!);
    seen.writerLog = await generalLogOf(s.db, WRITER);
    seen.readerLog = await generalLogOf(s.db, READER);
  } catch (error) {
    seen.buildError = (error as Error).stack ?? String(error);
  } finally {
    // The test ends what a build that does not end it leaves behind.
    if (s.proxy!.holding()) {
      seen.hadToDrop = true;
      s.proxy!.release('drop');
    }
    for (const c of sessions) {
      await c.exec('ROLLBACK').catch(() => {});
      await c.end();
    }
  }
});

after(async () => {
  if (s?.proxy?.holding()) s.proxy.release('drop');
  await s?.stop();
});

function built(): void {
  assert.equal(seen.buildError, null, `the history could not be built: ${seen.buildError}`);
  assert.ok(seen.applyThread, 'the writer held one open transaction while its COMMIT was held (the apply\'s session)');
  // "unknown", or already settled by the time the test asked (a build may end the session and read the marker at once).
  assert.ok(['unknown', 'not applied'].includes(seen.unknown?.status), `after its reply deadline Chopmark does not know whether the COMMIT took effect: ${seen.unknown?.status}: ${seen.unknown?.status_reason}`);
}

// Fails when: the writer's session keeps the server's wait_timeout (28,800 s: a session MySQL does not see leave holds its row locks for 8 hours, M6-11).
test('MY-R4-SESSION-01: the apply\'s session runs with wait_timeout 60 (the server\'s own is 28800)', async () => {
  built();
  assert.equal(await s.db.value('SELECT @@global.wait_timeout'), '28800', 'the server\'s own wait_timeout is its default, so 60 is Chopmark\'s doing');
  assert.equal(seen.waitTimeout, '60', `wait_timeout of the apply's session (connection ${seen.applyThread}), read from performance_schema while its COMMIT was held`);
});

// Fails when: Chopmark leaves the apply's session, with its transaction and row locks, on the server after it stopped waiting for the COMMIT reply (fix3: the application's UPDATE fails with 1205 after 5 s, twice).
test('MY-R4-SESSION-02: COMMIT held so that MySQL does not see the client go: once Chopmark has answered unknown, an application UPDATE of the change\'s row succeeds within 5 s', () => {
  built();
  assert.ok(seen.update, 'the application tried its UPDATE');
  assert.ok(seen.update!.ok, `the application's UPDATE of the change's row failed after ${seen.update!.ms} ms (MySQL lets it wait 5 s for the row lock): ${seen.update!.error}`);
  assert.ok(seen.update!.lockWaitMs >= 0 && seen.update!.lockWaitMs < 5000, `the UPDATE waited ${seen.update!.lockWaitMs} ms on a lock (MySQL's own LOCK_TIME)`);
});

// Fails when: no KILL is sent for the apply's thread after an unknown COMMIT (fix3: apply.rs:632-650 returns Unknown and leaves the session), or it is sent on the apply's own dead connection, or the thread stays listed.
test('MY-R4-SESSION-03: a KILL naming exactly the apply\'s thread is in the general log, from another connection of the writer\'s account; the thread is gone within 15 s of the unknown answer', () => {
  built();
  const kills = killsIn(seen.writerLog);
  const mine = kills.filter((k) => k.target === seen.applyThread);
  assert.ok(mine.length >= 1, `the writer's account sent a KILL for connection ${seen.applyThread}: KILLs seen ${JSON.stringify(kills)}`);
  assert.ok(mine.every((k) => k.by !== seen.applyThread), `the KILL goes through another connection: ${JSON.stringify(mine)}`);
  assert.ok(!seen.hadToDrop, 'the apply\'s session was still held at the end; the test had to close it');
  assert.ok(seen.goneAfterMs >= 0, `MySQL still listed the apply's thread 15 s after Chopmark answered unknown`);
});

// Fails when: Chopmark sends KILL for a connection id it cannot show to be its own session (a neighbouring id, an id from before a restart: R4-5), ending an application's session and its transaction.
test('MY-R4-SESSION-04: every KILL from Chopmark\'s accounts names a thread that logged in as that account; application sessions with the neighbouring connection ids are alive, their transactions intact', () => {
  built();
  for (const [account, log] of [[WRITER, seen.writerLog], [READER, seen.readerLog]] as const) {
    const own = new Set(log.filter((e) => e.command === 'Connect').map((e) => e.thread));
    for (const k of killsIn(log)) assert.ok(own.has(k.target), `${account} sent "${k.sql}", and connection ${k.target} never logged in as ${account}`);
  }
  const apply = Number(seen.applyThread);
  assert.ok(seen.before && seen.after, 'the two application sessions were opened');
  assert.ok(seen.before!.id < apply && apply - seen.before!.id <= 3, `an application session's id (${seen.before!.id}) sits just below the apply's (${apply})`);
  assert.ok(seen.after!.id > apply && seen.after!.id - apply <= 3, `an application session's id (${seen.after!.id}) sits just above the apply's (${apply})`);
  assert.ok(seen.before!.alive, `the application session ${seen.before!.id} (opened just before the approval) was ended`);
  assert.ok(seen.after!.alive, `the application session ${seen.after!.id} (opened just after the apply's) was ended`);
  assert.equal(seen.before!.own, 'mine-before', 'its transaction still holds its own uncommitted write');
  assert.equal(seen.after!.own, 'mine-after', 'its transaction still holds its own uncommitted write');
  assert.deepEqual(seen.othersSee, ['a', 'a'], 'and nobody else sees those writes: both transactions were still open');
});

// Fails when: the change stays unknown ("cannot decide", M6-11) while its own left-behind session holds the marker row, or settles with a verdict the database does not bear out, or says more than was seen.
test('MY-R4-SESSION-05: COMMIT never delivered: the change settles "not applied", saying what was seen; the row holds its before value, no marker row, no transaction and no named lock left', async () => {
  built();
  assert.equal(seen.final?.status, 'not applied', `${seen.final?.status}: ${seen.final?.status_reason}`);
  assert.ok(!statuses(seen.final).includes('applied'), `never "applied" on the way: ${statuses(seen.final).join(', ')}`);
  assert.deepEqual(statuses(seen.final).slice(0, 3), ['pending', 'approved', 'unknown']);
  assert.doesNotMatch(seen.final.status_reason, /Nothing was written/, `a "not applied" read from the database says what was seen (R3-5): ${seen.final.status_reason}`);
  assert.doesNotMatch(JSON.stringify(seen.final), /cannot decide this from the database/, 'the change was decidable all along');
  assert.equal(await s.db.value('SELECT v FROM app.m WHERE id = 1'), 'a', 'the row holds its before value');
  assert.deepEqual(await markers(s.db, seen.changeId), [], 'no marker row');
  assert.deepEqual(await openTransactions(s.db, WRITER), [], 'no transaction of the writer\'s left');
  assert.deepEqual((await userLocks(s.db)).filter((l) => l.user === WRITER), [], 'no named lock left');
});

// Fails when: a COMMIT that reaches MySQL after Chopmark stopped waiting is settled as "not applied" (a verdict given before the marker row's FOR SHARE read could return, or while the apply's session still lived), or never settled, or the session it left is never ended.
// Ruling R12: before it, this case expected "applied".
test('MY-R4-SESSION-06 (R12): COMMIT held, then delivered after Chopmark gave up, and committed: the change is "cannot decide", never "not applied" or "applied" on the way; the session is ended', async () => {
  const p = await s.agent.call('propose', { table: 'app.m', reason: 'Change v.', operations: [{ key: { id: '2' }, set: { v: 'y' } }] });
  // From the moment the COMMIT is held, new connections of Chopmark's go nowhere (the path to
  // MySQL is gone for them too): no KILL and no recovery round can reach MySQL before the COMMIT does.
  const nowhere = join(s.mysql.dir, 'nowhere.sock');
  const kept = s.proxy!.arm('COMMIT', 'keep').then(() => s.proxy!.retarget(nowhere));
  const decided = s.browser.decide(p.change_id, 'approve', PASSPHRASE);
  decided.catch(() => {});
  try {
    await within(20_000, 'the COMMIT to be held at the proxy', kept);
    const applyThread = await writerThread(s.db);
    assert.ok(applyThread, 'the writer holds one open transaction (the apply\'s)');
    assert.equal((await within(40_000, 'the approve response', decided)).status, 303);
    const unknown = await s.agent.call('status', { change_id: p.change_id });
    assert.equal(unknown.status, 'unknown', unknown.status_reason);
    await sleep(1500);
    assert.ok(await alive(s.db, applyThread), 'the apply\'s session is still on the server (nothing of Chopmark\'s could reach it)');
    assert.deepEqual(await markers(s.db, p.change_id), [], 'not committed yet');
    // The COMMIT reaches MySQL now; then the path is back.
    s.proxy!.release('forward');
    await waitFor('the commit', async () => (await markers(s.db, p.change_id)).length === 1, 10_000, 20);
    assert.equal(await s.db.value('SELECT v FROM app.m WHERE id = 2'), 'y', 'the change committed');
    s.proxy!.retarget(s.mysql.socket);
    const watched = await untilCannotDecide(s, p.change_id, 90_000);
    assert.deepEqual(await noWitnessProblems(s, p.change_id, watched, { table: 'app.m', keys: ['["2"]'] }), []);
    assert.equal(await s.db.value('SELECT v FROM app.m WHERE id = 2'), 'y');
    assert.equal((await markers(s.db, p.change_id)).length, 1, 'one marker row');
    assert.deepEqual(await openTransactions(s.db, WRITER), [], 'no transaction of the writer\'s left');
    // The session the apply left behind: ended by Chopmark (the KILL is repeated until the thread is no longer listed).
    const gone = await waitFor('the apply\'s thread to be gone', async () => !(await alive(s.db, applyThread)), 5000, 50).catch(() => false);
    assert.ok(gone, `MySQL still lists the apply's session (connection ${applyThread}) 5 s after the verdict: Chopmark did not end it`);
    const kills = killsIn(await generalLogOf(s.db, WRITER)).filter((k) => k.target === applyThread);
    assert.ok(kills.length >= 1, `a KILL for connection ${applyThread} is in the writer's general log`);
  } finally {
    s.proxy!.retarget(s.mysql.socket);
    if (s.proxy!.holding()) s.proxy!.release('drop');
  }
});
