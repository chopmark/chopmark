// Ruling R3-2 (M5-rulings.md; audit M5-1): two copies of one installation.
//   - Before its first statement, an apply takes a named lock on its own connection:
//     GET_LOCK(<name>, 0), the name fixed text plus a hash of the mark id and the change id, at
//     most 64 characters. If the lock is not obtained, nothing is sent and the change stays as it
//     was, with a sentence saying that another Chopmark process is applying this change now. The
//     lock goes with the connection.
//   - A lock wait (1205) at the marker INSERT never ends in "not applied ... Nothing was written":
//     the apply rolls back and the truth rules settle the change (recovery reads the marker row).
//
// The audit's script b1 (engines/A5/B/scripts/b1-copy.ts): a copy of the project folder served on
// another port; an insert approved in the original with its COMMIT held at the proxy (its
// transaction open on the server), then approved in the copy. On fix2 the copy said "not applied
// ... Nothing was written" after its lock wait at the marker INSERT, the original then committed,
// and the agent, told to propose again, wrote the row twice.
//
// Both serve processes run with a recovery interval of ten minutes while the race is on, so the
// writer's general log in that window holds only the copy's statements; serve is restarted with a
// short interval to let recovery decide afterwards.
//
//   MY-R3-COPY-01  the race: the original holds the named lock; the copy's apply sends nothing after
//                  its GET_LOCK, says another process is applying it, and its change stays pending;
//                  the original applies; approved again in the copy: unknown, never written twice;
//   MY-R3-COPY-02  both processes name the same lock (same mark, same change), at most 64
//                  characters, with timeout 0; another change's lock has another name; no named lock
//                  outlives its apply;
//   MY-R3-COPY-04  (eighth round) the history MY-R3-COPY-01 built until ruling R4-4: the original's
//                  COMMIT lost with `hold`; Chopmark ends that session, the copy applies; written once;
//                  the original then says "cannot decide" (ruling R12 of the owner's decisions: it
//                  never got the server's OK to its COMMIT, so the copy's marker row is no proof for
//                  it; before R12, "applied");
//   MY-R3-COPY-03  a lock wait at the marker INSERT (another session's uncommitted marker row for
//                  the change): never "not applied" at once, never "Nothing was written"; unknown
//                  while the row is held, then recovery decides.
//
// Assumptions: A32, A-R3-9, A-R3-10 (ASSUMPTIONS.md, "Fifth round").

import assert from 'node:assert/strict';
import { cpSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Agent, Browser, connectAgent, decodeHtml, startServer, waitFor, type RunningServer } from '../helpers/chopmark.ts';
import { generalLogOf, hexText, markers, openTransactions, rowsAsText, userLocks, type LogEntry } from './helpers/inspect.ts';
import { within } from './helpers/narrow.ts';
import { beyondTheLockLook } from './helpers/round4-write.ts';
import { noWitnessProblems, untilCannotDecide } from './helpers/no-witness.ts';
import { freePort, PASSPHRASE, restartServe, startMysqlScenario, statuses, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE m (id INT PRIMARY KEY, v VARCHAR(60) NOT NULL) ENGINE=InnoDB;
INSERT INTO m VALUES (1, 'a'), (2, 'a'), (3, 'a');
CREATE TABLE orders (id INT AUTO_INCREMENT PRIMARY KEY, item VARCHAR(60) NOT NULL) ENGINE=InnoDB;
`;
// The statement time-out is long (eighth round), so that Chopmark does not give up on a COMMIT the test pauses.
const SLOW = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '600000', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200', CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '3000', CHOPMARK_LIMIT_STATEMENT_TIMEOUT_MS: '60000' };
const FAST = { ...SLOW, CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300' };

let s: MysqlScenario;
let copy: { server: RunningServer; agent: Agent; browser: Browser; port: number; dir: string } | null = null;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.m', 'app.orders'], viaProxy: true, serveEnv: SLOW });
});

after(async () => {
  if (s?.proxy?.holding()) s.proxy.release('drop');
  await copy?.agent.close().catch(() => {});
  await copy?.server.stop().catch(() => {});
  await s?.stop();
});

/** A copy of the data directory, served on another port (a restored backup, a moved laptop). */
async function serveACopy(): Promise<NonNullable<typeof copy>> {
  const dir = join(s.projectDir, `copy-of-chopmark-${Date.now()}`);
  cpSync(s.dataDir, dir, { recursive: true });
  const port = await freePort();
  const server = await startServer({ cwd: s.projectDir, dir, port, env: SLOW });
  return { server, agent: await connectAgent(server.base, s.token), browser: await Browser.unlocked(port, PASSPHRASE), port, dir };
}

/** The first argument of a GET_LOCK call as written, and its timeout. */
function lockCall(sql: string): { name: string; timeout: string } | null {
  const m = /GET_LOCK\s*\(\s*([\s\S]+?)\s*,\s*([^,()]+?)\s*\)/i.exec(sql);
  return m ? { name: m[1]!, timeout: m[2]! } : null;
}

const WRITES = /^\s*(START\s+TRANSACTION|BEGIN|INSERT|UPDATE|DELETE|REPLACE|COMMIT)\b|\bFOR\s+(UPDATE|SHARE)\b|\bWHERE\s+FALSE\b/i;

let lockOfInsert = '';

// Eighth round (dispute W-1; rulings R4-3 and R4-4). The original's COMMIT is now paused at the
// proxy with `pause` (Chopmark still waits for the reply), not held with `hold` (Chopmark's side
// closed): after an apply whose COMMIT outcome is unknown, Chopmark ends that session (R4-4), the
// lock goes with it, and a copy that approves then gets the lock (that history is MY-R3-COPY-04
// below). And the copy may look at who holds the lock after its GET_LOCK (R4-3). What the case
// proved stays: while the original's apply holds the lock, the copy sends nothing of the change,
// its change stays pending, the person is told, and the row is written once.
// Fails when: the copy's apply goes past a lock it did not get (fix2: no lock at all; its marker INSERT waits, then "not applied ... Nothing was written"), or its change moves, or the row is written twice.
test('MY-R3-COPY-01: the copied-folder race: the copy\'s apply, finding the change\'s named lock held, sends nothing of the change and leaves it pending; the row is written once', async () => {
  const insert = await s.agent.call('propose', { table: 'app.orders', reason: 'One widget order.', operations: [{ insert: { item: 'widget' } }] });
  copy = await serveACopy();
  assert.equal((await copy.agent.call('status', { change_id: insert.change_id })).status, 'pending');
  // The original approves; its COMMIT is paused, so its transaction (and its connection) stay open.
  const paused = s.proxy!.arm('COMMIT', 'pause');
  const decided = s.browser.decide(insert.change_id, 'approve', PASSPHRASE);
  decided.catch(() => {});
  try {
    assert.match(await within(30_000, 'the original\'s apply to reach COMMIT', paused), /COMMIT/);
    // What the server holds now (asserted below, after the copy's outcome).
    const locks = (await userLocks(s.db)).filter((l) => l.user === WRITER);
    const original = (await generalLogOf(s.db, WRITER)).filter((e) => e.command === 'Query' && /GET_LOCK/i.test(e.argument));
    assert.equal((await openTransactions(s.db, WRITER)).filter((x) => x.rows_modified !== '0').length, 1, 'the original\'s apply is open: its marker row and the order, not committed');
    // The copy approves the same change.
    const mark = (await generalLogOf(s.db, WRITER)).length;
    const response = await within(20_000, 'the copy\'s approve response', copy.browser.decide(insert.change_id, 'approve', PASSPHRASE));
    assert.equal(response.status, 409, `the copy, refused the lock, answers 409: ${response.status}`);
    const page = await copy.browser.open(insert.change_id);
    const shown = decodeHtml(response.text + '\n' + page.html);
    const status = await copy.agent.call('status', { change_id: insert.change_id });
    assert.notEqual(status.status, 'not applied', `the copy said not applied: ${status.status_reason}`);
    assert.equal(status.status, 'pending', `the change stays as it was in the copy: ${status.status} ${status.status_reason ?? ''}`);
    assert.deepEqual(statuses(status), ['pending']);
    assert.match(shown, /another Chopmark process/i, 'the person is told another Chopmark process is applying this change');
    assert.match(shown, /applying|checking/i);
    assert.doesNotMatch(shown, /Nothing was written/);
    // The named lock was taken by the original, on the server.
    assert.equal(locks.length, 1, `one named lock held by ${WRITER} while the original's COMMIT was paused: ${JSON.stringify(locks)}`);
    assert.ok(locks[0]!.name.length <= 64, `the lock's name is at most 64 characters: ${locks[0]!.name}`);
    assert.ok(original.length >= 1, 'the original sent GET_LOCK');
    lockOfInsert = lockCall(original[original.length - 1]!.argument)!.name;
    // In the window: the copy's GET_LOCK, with timeout 0 and the same lock, and after it nothing
    // but the look at the lock's holder (R4-3) and giving the lock back.
    const window = (await generalLogOf(s.db, WRITER)).slice(mark);
    const tries = window.filter((e) => e.command === 'Query' && /GET_LOCK/i.test(e.argument));
    assert.equal(tries.length, 1, `the copy tried the lock once: ${JSON.stringify(tries)}`);
    const call = lockCall(tries[0]!.argument)!;
    assert.equal(call.timeout, '0', `GET_LOCK(<name>, 0): ${tries[0]!.argument}`);
    assert.equal(call.name, lockOfInsert, 'the copy names the lock the original holds');
    const thread = tries[0]!.thread;
    const after = window.slice(window.indexOf(tries[0]!) + 1).filter((e: LogEntry) => e.thread === thread && e.command !== 'Quit');
    assert.deepEqual(beyondTheLockLook(after, insert.change_id), [], 'the copy sent statements after its lock attempt, beyond the look at its holder');
    const writes = window.filter((e) => e.command === 'Query' && WRITES.test(e.argument));
    assert.deepEqual(writes, [], 'no transaction, write, locking read or touch from the copy');
    assert.deepEqual(await rowsAsText(s.db, 'app.orders'), [], 'nothing is committed while the original\'s COMMIT is paused');
  } finally {
    // The original's COMMIT goes on (also on a failure above, so that later cases meet no open transaction).
    s.proxy!.disarm();
    if (s.proxy!.holding()) s.proxy!.release('forward');
  }
  // The original gets its reply and says applied.
  assert.equal((await within(30_000, 'the original\'s approve response', decided)).status, 303);
  const settled = await s.agent.call('status', { change_id: insert.change_id });
  assert.equal(settled.status, 'applied', settled.status_reason);
  assert.equal(settled.receipt.execution.learned_from, 'commit reply');
  // No named lock outlives the apply's connection.
  await waitFor('no named lock left', async () => (await userLocks(s.db)).every((l) => l.user !== WRITER), 10_000);
  // Approved again in the copy (the change still pending there): its record shows no attempt, and
  // the sealed marker is there: unknown, never a second write, never "not applied".
  assert.equal((await copy.browser.decide(insert.change_id, 'approve', PASSPHRASE)).status, 303);
  const later = await copy.agent.call('status', { change_id: insert.change_id });
  assert.equal(later.status, 'unknown', later.status_reason);
  assert.match(later.status_reason, /carries Chopmark's seal, but this record shows no attempt to apply it/);
  assert.deepEqual(
    (await rowsAsText(s.db, 'app.orders')).map((r) => r.item),
    ['widget'],
    'the order is in the table once',
  );
  assert.equal((await markers(s.db, insert.change_id)).length, 1);
});

// Fails when: the lock's name is not derived from the mark and the change (two copies would not exclude each other, or two changes would), is over 64 characters, waits (timeout not 0), or outlives its apply.
test('MY-R3-COPY-02: the lock is named for the mark and the change: another change\'s apply takes another lock, with timeout 0; none is left after it', async () => {
  const change = await s.agent.call('propose', { table: 'app.m', reason: 'Change v.', operations: [{ key: { id: '2' }, set: { v: 'b' } }] });
  const mark = (await generalLogOf(s.db, WRITER)).length;
  assert.equal((await s.browser.decide(change.change_id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: change.change_id })).status, 'applied');
  const window = (await generalLogOf(s.db, WRITER)).slice(mark);
  const tries = window.filter((e) => e.command === 'Query' && /GET_LOCK/i.test(e.argument));
  assert.equal(tries.length, 1, JSON.stringify(tries));
  const call = lockCall(tries[0]!.argument)!;
  assert.equal(call.timeout, '0');
  // The insert's lock name, from MY-R3-COPY-01 (set there once its copy case passed).
  if (lockOfInsert) assert.notEqual(call.name, lockOfInsert, 'two changes share one lock');
  // GET_LOCK comes before the apply's first statement (its transaction).
  const thread = tries[0]!.thread;
  const own = window.filter((e) => e.thread === thread && e.command === 'Query');
  const first = own.findIndex((e) => /^\s*(START\s+TRANSACTION|BEGIN)\b/i.test(e.argument));
  assert.ok(first > own.indexOf(tries[0]!), `GET_LOCK before the apply's transaction: ${JSON.stringify(own.map((e) => e.argument.slice(0, 60)))}`);
  assert.deepEqual((await userLocks(s.db)).filter((l) => l.user === WRITER), [], 'no named lock left');
});

// Fails when: a lock wait at the marker INSERT ends at once in "not applied ... Nothing was written" (fix2, apply.rs:635) instead of rolling back and letting the truth rules settle it.
test('MY-R3-COPY-03: a lock wait at the marker INSERT (another session holds an uncommitted marker row for the change) never ends in "not applied ... Nothing was written"; unknown until recovery can read the marker', async () => {
  const change = await s.agent.call('propose', { table: 'app.m', reason: 'Change v.', operations: [{ key: { id: '3' }, set: { v: 'c' } }] });
  const other = await s.mysql.root();
  try {
    await other.exec('START TRANSACTION');
    await other.exec(
      `INSERT INTO chopmark.applied (change_id, digest, approver, applied_at, mac) VALUES (${hexText(change.change_id)}, ${hexText(change.digest)}, 'another process', UTC_TIMESTAMP(6), NULL)`,
    );
    const started = Date.now();
    assert.equal((await s.browser.decide(change.change_id, 'approve', PASSPHRASE)).status, 303);
    const first = await s.agent.call('status', { change_id: change.change_id });
    assert.ok(Date.now() - started >= 2500, `the apply waited on the marker row (lockTimeoutMs 3000): ${Date.now() - started} ms`);
    assert.notEqual(first.status, 'not applied', `a lock wait at the marker INSERT ended in not applied: ${first.status_reason}`);
    assert.equal(first.status, 'unknown', first.status_reason);
    assert.doesNotMatch(first.status_reason ?? '', /Nothing was written/);
    const page = decodeHtml((await s.browser.open(change.change_id)).html);
    assert.doesNotMatch(page, /Not applied\. Nothing was written\./);
    // Recovery reads the marker row: it waits on the other session's row, so it cannot decide yet.
    await restartServe(s, FAST);
    await waitFor('recovery rounds', async () => ((await s.agent.call('status', { change_id: change.change_id })).recovery?.attempts ?? 0) >= 2, 20_000);
    const waiting = await s.agent.call('status', { change_id: change.change_id });
    assert.equal(waiting.status, 'unknown', waiting.status_reason);
    assert.equal((await rowsAsText(s.db, 'app.m'))[2]!.v, 'a', 'nothing was written');
    // The other session goes away: recovery reads no marker, the row at its before value.
    await other.exec('ROLLBACK');
    const settled = await waitFor('recovery to decide', async () => {
      const x = await s.agent.call('status', { change_id: change.change_id });
      return x.status === 'unknown' ? undefined : x;
    }, 20_000);
    assert.notEqual(settled.status, 'applied', settled.status_reason);
    assert.deepEqual(statuses(settled).slice(0, 3), ['pending', 'approved', 'unknown'], 'unknown came before any verdict');
    assert.equal((await rowsAsText(s.db, 'app.m'))[2]!.v, 'a');
  } finally {
    await other.exec('ROLLBACK').catch(() => {});
    await other.end();
    await restartServe(s, SLOW);
  }
});

// Eighth round (dispute W-1): the history the older MY-R3-COPY-01 built, under ruling R4-4. The
// original's COMMIT is held with `hold` (its side closed, MySQL does not see it go), so its outcome
// is unknown at once and Chopmark ends that session; the lock goes with it. The copy, approving
// then, gets the lock and applies. One process wrote the order, once; the original's recovery
// finds the sealed marker row and the row, and its own attempt on record.
// Fails when: the session left behind keeps the lock and its open insert (R4-4 not done: the copy stays Busy until MySQL's own time-out), the order is written twice, or either copy says "not applied" for an order that is in the table.
// Ruling R12: before it, the original settled "applied" from the copy's marker row.
test('MY-R3-COPY-04 (R12): the original\'s COMMIT is lost and never arrives; Chopmark ends that session, the copy then applies the change; the order is in the table once, and the original says "cannot decide", neither "not applied" nor "applied", after the copy applied', async (t) => {
  await copy?.agent.close().catch(() => {});
  await copy?.server.stop().catch(() => {});
  copy = null;
  const insert = await s.agent.call('propose', { table: 'app.orders', reason: 'One gadget order.', operations: [{ insert: { item: 'gadget' } }] });
  copy = await serveACopy();
  const held = s.proxy!.arm('COMMIT', 'hold');
  let early: any = null;
  try {
    assert.equal((await within(30_000, 'the original\'s approve response', s.browser.decide(insert.change_id, 'approve', PASSPHRASE))).status, 303);
    assert.match(await within(5000, 'the hold', held), /COMMIT/);
    assert.equal((await s.agent.call('status', { change_id: insert.change_id })).status, 'unknown');
    // R4-4: the session the apply left is ended by Chopmark; its insert is rolled back and its lock is free.
    await waitFor('the original\'s session to be ended (R4-4)', async () => (await openTransactions(s.db, WRITER)).length === 0 && (await userLocks(s.db)).every((l) => l.user !== WRITER), 15_000, 100);
    assert.equal(s.proxy!.holding(), false, 'MySQL ended the held session: nothing is held at the proxy any more');
    assert.deepEqual((await rowsAsText(s.db, 'app.orders')).map((r) => r.item), ['widget'], 'the original\'s insert was rolled back');
    early = await s.agent.call('status', { change_id: insert.change_id });
    // The copy approves: it gets the lock and applies.
    assert.equal((await within(30_000, 'the copy\'s approve response', copy.browser.decide(insert.change_id, 'approve', PASSPHRASE))).status, 303);
    const inCopy = await copy.agent.call('status', { change_id: insert.change_id });
    assert.equal(inCopy.status, 'applied', inCopy.status_reason);
    assert.equal(inCopy.receipt.execution.learned_from, 'commit reply');
  } finally {
    s.proxy!.disarm();
    if (s.proxy!.holding()) s.proxy!.release('drop');
  }
  assert.deepEqual((await rowsAsText(s.db, 'app.orders')).map((r) => r.item), ['widget', 'gadget'], 'the gadget order is in the table once');
  assert.equal((await markers(s.db, insert.change_id)).length, 1);
  if (early?.status === 'not applied') {
    // A-R8-9: the original's recovery had already judged, before the copy approved, when nothing
    // was committed: true when it was made (NOTES, M6-18: two copies can hold different outcomes).
    t.diagnostic(`the original said "not applied" before the copy approved: ${early.status_reason}`);
    return;
  }
  assert.equal(early?.status, 'unknown', early?.status_reason);
  // The original's recovery (short interval now): the sealed marker row the copy wrote, the row, and
  // its own attempt on record. It never got the server's OK to its COMMIT: "cannot decide" (R12).
  await restartServe(s, FAST);
  try {
    const watched = await untilCannotDecide(s, insert.change_id, 30_000);
    assert.notEqual(watched.last.status, 'not applied', `the original says not applied for an order that is in the table: ${watched.last.status_reason}`);
    // The order's key is the one MySQL gave it, so the rows' sentence is not checked here.
    assert.deepEqual(await noWitnessProblems(s, insert.change_id, watched), []);
  } finally {
    await restartServe(s, SLOW);
  }
  assert.deepEqual((await rowsAsText(s.db, 'app.orders')).map((r) => r.item), ['widget', 'gadget'], 'the gadget order is in the table once');
  assert.equal((await markers(s.db, insert.change_id)).length, 1);
});
