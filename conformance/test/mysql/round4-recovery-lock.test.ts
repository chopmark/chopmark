// Ruling R4-3 (M6-rulings.md; audit M6-10, M6-12, M6-17, M6-18; code review R6b-2, R6b-11): the
// named lock, completed.
//   - Recovery takes the change's named lock (GET_LOCK(name, 0)) before it reads the marker row,
//     and holds it until its verdict is saved. If it does not get the lock, it gives no verdict
//     in that round.
//   - GET_LOCK answering NULL or an error is not a verdict: the change stays as it was (Busy),
//     with a true sentence.
//   - The Busy sentence says what is known: Chopmark's lock for this change is held by another
//     session. If that session is listed under Chopmark's writer account, it says that another
//     Chopmark process (most likely a copy of this installation) is applying or checking the
//     change; otherwise it says that a session of another account holds the name, and gives the
//     connection id. It never states which one as a fact it has not read.
//   - A failed save after Busy says one thing, and the true one (M6-17).
//
// The audit's scripts t3-race.ts and t3b-race-insert.ts (engines/A6/T/scripts): two copies of one
// installation, each behind its own proxy. The change is approved in copy B, its COMMIT held and
// dropped (B: unknown, attempt on record, nothing committed). B's next recovery round is paused at
// its read of the change's rows, after its marker read; the original A approves the change and is
// paused at COMMIT (marker row and write done, uncommitted); B's row read goes on (it sees the
// before values); then A commits. fix3: B says "not applied ... most likely not written", A says
// "applied"; with an insert, B's agent proposed the order again and it was written twice.
//
//   MY-R4-LOCK-01  that history, an update: B never says "not applied" while A's apply of the
//                  change is open; either A is refused the lock (Busy) because B's recovery holds it,
//                  or B's round gives no verdict;
//   MY-R4-LOCK-02  the same with an insert: one order row at the end, and B's agent is never told
//                  it may propose again while A's apply is open;
//   MY-R4-LOCK-03  the other order: A's apply holds the lock (paused at COMMIT) while B's recovery
//                  rounds run: each round sends its session setup and the lock attempt and nothing
//                  of the change (no FOR SHARE on the marker row, no read of the rows); B gives no
//                  verdict; once A is done B says "cannot decide" (ruling R12 of the owner's
//                  decisions: B never got the server's OK to its own COMMIT, so A's marker row is no
//                  proof for it; before R12, "applied"), and in the round that reads, GET_LOCK comes
//                  before the marker read;
//   MY-R4-LOCK-04  Busy, the holder a session of Chopmark's writer account (a copy applying): the
//                  sentence may say another Chopmark process is applying or checking; the change
//                  stays pending, its history unchanged, no statement of the change sent, and no
//                  unqualified "sent nothing";
//   MY-R4-LOCK-05  Busy, the holder a session of another account (the application holds the lock's
//                  name): the sentence gives that session's connection id and says it is another
//                  account's; it does not say that another Chopmark process is applying the change;
//   MY-R4-LOCK-06  recovery of an unknown change whose lock name another account's session holds:
//                  no verdict while it is held, no "cannot decide this from the database" (nothing
//                  was read), and a true verdict once it is free;
//   MY-R4-LOCK-07  (M6-17) Busy, and the record cannot be put back to pending (the changes folder
//                  is read-only for those seconds): the reason says one thing, not both "still
//                  pending here" and "could not put it back";
//   MY-R4-LOCK-08  the apply's GET_LOCK is answered with an error (the proxy puts an ERR packet in
//                  place of MySQL's reply): not a verdict; the change stays pending, with a sentence
//                  that does not say another process is applying it; approved again, it applies;
//   MY-R4-LOCK-09  recovery's GET_LOCK is answered with an error: that round gives no verdict and
//                  reads neither the marker row nor the rows; a later round decides.
//
// Both serve processes run with a recovery interval of ten minutes except where a case needs
// recovery, so the writer's general log in a window holds only what the case set going. The
// original waits 65 s for a reply (statementTimeoutMs 60 s), so a COMMIT paused by the test is
// not given up on meanwhile.
//
// Assumptions: A32, A-R3-9, A-R3-10, A-R7-W1 to A-R7-W4 (ASSUMPTIONS.md, "Seventh round").

import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { sleep, waitFor } from '../helpers/chopmark.ts';
import { generalLogOf, markers, rowsAsText, userLocks, type LogEntry } from './helpers/inspect.ts';
import type { TextConnection } from './helpers/mysql-server.ts';
import { within } from './helpers/narrow.ts';
import { packets } from './helpers/proxy.ts';
import { APP_RW, APP_RW_PASSWORD, isMarkerRead, isRowRead, lockCall, MAKE_APP_RW, rowReadOf, serveCopy, threadsOf, visible, type Copy } from './helpers/round4-write.ts';
import { noWitnessProblems, untilCannotDecide } from './helpers/no-witness.ts';
import { changeFiles, PASSPHRASE, restartServe, startMysqlScenario, statuses, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE m (id INT PRIMARY KEY, v VARCHAR(60) NOT NULL) ENGINE=InnoDB;
INSERT INTO m VALUES (1, 'a'), (2, 'a'), (3, 'a'), (4, 'a'), (5, 'a'), (6, 'a'), (7, 'a'), (8, 'a');
CREATE TABLE orders (id INT AUTO_INCREMENT PRIMARY KEY, item VARCHAR(60) NOT NULL) ENGINE=InnoDB;
`;
const SLOW = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '600000', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '1000', CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '3000', CHOPMARK_LIMIT_STATEMENT_TIMEOUT_MS: '60000' };
const FAST = { ...SLOW, CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300' };
const WRITES = /^\s*(START\s+TRANSACTION|BEGIN|INSERT|UPDATE|DELETE|REPLACE|COMMIT)\b|\bFOR\s+(UPDATE|SHARE)\b|\bWHERE\s+FALSE\b/i;

let s: MysqlScenario;
let b: Copy;
const ids: Record<string, string> = {};

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, rootFirst: MAKE_APP_RW, tables: ['app.m', 'app.orders'], viaProxy: true, serveEnv: SLOW });
  const update = (id: number, v: string) => s.agent.call('propose', { table: 'app.m', reason: 'Change v.', operations: [{ key: { id: String(id) }, set: { v } }] });
  ids.race = (await update(1, 'x1')).change_id;
  ids.order = (await s.agent.call('propose', { table: 'app.orders', reason: 'One widget order.', operations: [{ insert: { item: 'widget' } }] })).change_id;
  ids.held = (await update(2, 'x2')).change_id;
  ids.busyCopy = (await update(3, 'x3')).change_id;
  ids.busyOther = (await update(4, 'x4')).change_id;
  ids.recoveryOther = (await update(5, 'x5')).change_id;
  ids.unsaved = (await update(6, 'x6')).change_id;
  ids.lockError = (await update(7, 'x7')).change_id;
  ids.recoveryLockError = (await update(8, 'x8')).change_id;
  // The copy holds every change, pending, and has its own path to the server.
  b = await serveCopy(s, 'b', SLOW, true);
});

after(async () => {
  if (s?.proxy?.holding()) s.proxy.release('drop');
  if (b?.proxy?.holding()) b.proxy.release('drop');
  await b?.stop();
  await s?.stop();
});

const statusIn = (who: { agent: MysqlScenario['agent'] }, id: string): Promise<any> => who.agent.call('status', { change_id: id });

/** Approves in the copy with its COMMIT held, then dropped: unknown there, the attempt on record, nothing committed. */
async function lostInCopy(id: string): Promise<void> {
  const held = b.proxy!.arm('COMMIT', 'hold');
  const decided = b.browser.decide(id, 'approve', PASSPHRASE);
  decided.catch(() => {});
  await within(20_000, 'the copy\'s COMMIT to be held', held);
  b.proxy!.release('drop');
  assert.equal((await within(20_000, 'the copy\'s approve response', decided)).status, 303);
}

/** What Chopmark's writer sent in a slice of the general log that belongs to a change's apply or recovery in copy B: every thread but `not`. */
function othersIn(window: LogEntry[], not: Set<string>): Map<string, LogEntry[]> {
  const out = threadsOf(window);
  for (const t of not) out.delete(t);
  return out;
}

/**
 * The audit's forced interleaving (t3-race.ts R1). `table`: whose rows B's recovery reads.
 * Returns what was seen; the cases assert on it.
 */
async function race(id: string, table: 'm' | 'orders', committedNow: () => Promise<boolean>): Promise<void> {
  // B: approved, COMMIT held then dropped. Its next recovery round is paused at its read of the rows.
  await b.restart(FAST);
  const held = b.proxy!.arm('COMMIT', 'hold');
  const decidedB = b.browser.decide(id, 'approve', PASSPHRASE);
  decidedB.catch(() => {});
  await within(20_000, 'the copy\'s COMMIT to be held', held);
  b.proxy!.release('drop');
  const pausedB = b.proxy!.arm(rowReadOf(table), 'pause');
  await within(20_000, 'the copy\'s approve response', decidedB);
  const first = await statusIn(b, id);
  assert.equal(first.status, 'unknown', `the copy's COMMIT was dropped: ${first.status_reason}`);
  assert.ok(changeFiles(b.dir).find((c) => c.id === id)?.attempt, 'the copy has its attempt on record');
  await within(20_000, 'the copy\'s recovery round to reach its read of the rows', pausedB);
  try {
    // A approves the same change. Either it is refused the lock (B's recovery holds it), or it
    // runs to its COMMIT, where the test pauses it: marker row and write done, uncommitted.
    const mark = s.proxy!.statements.length;
    let atCommit = false;
    const pausedA = s.proxy!.arm('COMMIT', 'pause').then(() => (atCommit = true));
    const decidedA = s.browser.decide(id, 'approve', PASSPHRASE);
    decidedA.catch(() => {});
    await within(30_000, 'the original\'s apply to reach COMMIT or to answer', Promise.race([pausedA, decidedA]));
    if (atCommit) {
      assert.equal(await committedNow(), false, 'the original\'s write is not committed yet');
      const round = (await statusIn(b, id)).recovery?.attempts ?? 0;
      b.proxy!.release('forward');
      // B's round ends (a verdict, or one more attempt counted), or 6 s pass.
      const sb = await waitFor('the copy\'s round to end', async () => {
        const x = await statusIn(b, id);
        return (x.recovery?.attempts ?? 0) > round || x.status !== 'unknown' ? x : undefined;
      }, 6000, 50).catch(() => statusIn(b, id));
      assert.notEqual(sb.status, 'not applied', `the copy said "not applied" while the original's apply of this change was open at its COMMIT (marker row and write done): ${sb.status_reason}`);
      assert.equal(sb.status, 'unknown', sb.status_reason);
      assert.doesNotMatch(`${sb.next_step}`, /propose (it |the change )?again/i, `the copy's agent is told it may propose again while the original's apply is open: ${sb.next_step}`);
      s.proxy!.release('forward');
      assert.equal((await within(30_000, 'the original\'s approve response', decidedA)).status, 303);
      const sa = await statusIn(s, id);
      assert.equal(sa.status, 'applied', sa.status_reason);
      // B stays unknown: it never got the server's OK to its own COMMIT, so the marker row the
      // original wrote is no proof for it (ruling R12; before R12 B could settle "applied" from it).
      // Never "not applied" either.
      await waitFor('the copy to settle', async () => (await statusIn(b, id)).status !== 'unknown', 15_000, 100).catch(() => undefined);
      const end = await statusIn(b, id);
      assert.notEqual(end.status, 'not applied', `the copy ended "not applied" for a change that is in the database: ${end.status_reason}`);
      assert.ok(!statuses(end).includes('not applied'));
      assert.ok(!statuses(end).includes('applied'), `R12: the copy said "applied" from a marker row another process wrote, after its own COMMIT was dropped: ${end.status_reason}`);
      assert.equal(await committedNow(), true);
    } else {
      // B's recovery holds the change's lock: A is refused it, sends nothing of the change, stays pending.
      s.proxy!.disarm();
      const response = await decidedA;
      assert.equal(response.status, 409, `the original, refused the lock, answers 409: ${response.status}`);
      const sa = await statusIn(s, id);
      assert.equal(sa.status, 'pending', sa.status_reason);
      assert.deepEqual(statuses(sa), ['pending']);
      const sent = s.proxy!.statements.slice(mark).filter((q) => WRITES.test(q.text));
      assert.deepEqual(sent, [], 'the original sent no statement of the change');
      b.proxy!.release('forward');
      const end = await waitFor('the copy to settle', async () => {
        const x = await statusIn(b, id);
        return x.status !== 'unknown' ? x : undefined;
      }, 20_000, 100);
      // Nothing of the change was ever committed, so "not applied" is the true verdict here.
      assert.equal(end.status, 'not applied', end.status_reason);
      assert.equal(await committedNow(), false, 'nothing was committed');
      assert.deepEqual(await markers(s.db, id), []);
    }
  } finally {
    if (b.proxy!.holding()) b.proxy!.release('forward');
    if (s.proxy!.holding()) s.proxy!.release('forward');
    s.proxy!.disarm();
    b.proxy!.disarm();
    await b.restart(SLOW);
  }
}

// Fails when: recovery reads the marker row and the rows without the change's named lock (fix3: apply.rs:795-831), so a copy's apply that writes between the two reads is not seen: "not applied" for a change that then commits.
test('MY-R4-LOCK-01 (M6-10): a copy\'s recovery round paused between its marker read and its row read while the original applies the change: the copy never says "not applied" for a change that is being written', async () => {
  await race(ids.race!, 'm', async () => (await s.db.value('SELECT v FROM app.m WHERE id = 1')) === 'x1');
  assert.ok((await markers(s.db, ids.race!)).length <= 1);
});

// Fails when: as MY-R4-LOCK-01, with an insert: the copy's agent, told "not applied ... propose again", proposes the order again and it is written twice (audit: orders [1,widget],[2,widget]).
test('MY-R4-LOCK-02 (M6-10, an insert): the same history with an insert: the copy\'s agent is never told it may propose again while the original\'s apply is open; one order row at the end', async () => {
  await race(ids.order!, 'orders', async () => (await rowsAsText(s.db, 'app.orders')).length === 1);
  const orders = (await rowsAsText(s.db, 'app.orders')).map((r) => r.item);
  assert.ok(orders.length <= 1, `the order is in the table at most once: ${JSON.stringify(orders)}`);
  // If the copy ended "not applied", nothing was written and the original's change is still pending:
  // a second proposal would then be the only order. If it was written, the copy does not say "not applied".
  const end = await statusIn(b, ids.order!);
  if (orders.length === 1) assert.notEqual(end.status, 'not applied', end.status_reason);
});

// Fails when: recovery reads the marker row (and waits on it) or the rows while another session holds the change's lock, or gives a verdict in such a round, or never takes the lock at all (fix3: no GET_LOCK in recovery).
// Ruling R12: before it, the copy settled "applied" from the marker row the original wrote. Its own
// COMMIT was dropped, so it never got the server's OK: now it says "cannot decide".
test('MY-R4-LOCK-03 (R12): while the original\'s apply holds the change\'s lock, the copy\'s recovery rounds send only their session setup and the lock attempt, and give no verdict; afterwards the copy says "cannot decide", never applied, taking the lock before its marker read', async () => {
  const id = ids.held!;
  await lostInCopy(id);
  const first = await statusIn(b, id);
  assert.equal(first.status, 'unknown', first.status_reason);
  // A: paused at COMMIT; its session holds the named lock.
  const pausedA = s.proxy!.arm('COMMIT', 'pause');
  const decidedA = s.browser.decide(id, 'approve', PASSPHRASE);
  decidedA.catch(() => {});
  try {
    await within(30_000, 'the original\'s apply to reach COMMIT', pausedA);
    const held = (await userLocks(s.db)).filter((l) => l.user === WRITER);
    assert.equal(held.length, 1, `the original's apply holds one named lock: ${JSON.stringify(held)}`);
    const whole = await generalLogOf(s.db, WRITER);
    const applyThread = whole.filter((e) => e.command === 'Query' && /^\s*INSERT\s+INTO\s+`?chopmark`?\.`?applied`?/i.test(e.argument)).at(-1)!.thread;
    const lockOfApply = lockCall(whole.filter((e) => e.thread === applyThread && /GET_LOCK/i.test(e.argument)).at(-1)!.argument)!.name;
    const mark = whole.length;
    // B's recovery, a round every 300 ms, for 3.5 s.
    await b.restart(FAST);
    await sleep(3500);
    const during = await statusIn(b, id);
    const window = (await generalLogOf(s.db, WRITER)).slice(mark);
    const rounds = othersIn(window, new Set([applyThread]));
    const shown = [...rounds.values()].map((own) => own.map((e) => e.argument.replace(/\s+/g, ' ').slice(0, 70)).join(' | ')).join('\n').slice(0, 3000);
    for (const own of rounds.values()) {
      const bad = own.filter((e) => isMarkerRead(e.argument, id) || isRowRead(e.argument, 'm') || /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(e.argument));
      assert.deepEqual(bad.map((e) => e.argument.replace(/\s+/g, ' ').slice(0, 160)), [], 'a recovery round read the marker row or the change\'s rows while the original\'s apply held the change\'s lock');
    }
    const tries = [...rounds.values()].filter((own) => own.some((e) => /GET_LOCK/i.test(e.argument) && lockCall(e.argument)?.name === lockOfApply));
    assert.ok(tries.length >= 2, `the copy's recovery rounds tried the change's lock (GET_LOCK naming the lock the apply holds) in ${tries.length} connections:\n${shown}`);
    assert.equal(during.status, 'unknown', `no verdict while the lock is held: ${during.status_reason}`);
    assert.deepEqual(statuses(during), ['pending', 'approved', 'unknown']);
    assert.doesNotMatch(JSON.stringify(during), /cannot decide this from the database/, `said only when Chopmark read the marker row and the rows (R4-8, M6-16): ${during.status_reason}`);
    assert.doesNotMatch(`${during.status_reason}`, /^(Not applied|Applied)\b/, during.status_reason);
    // A commits; B settles from the marker row.
    const settleMark = (await generalLogOf(s.db, WRITER)).length;
    s.proxy!.release('forward');
    assert.equal((await within(30_000, 'the original\'s approve response', decidedA)).status, 303);
    assert.equal((await statusIn(s, id)).status, 'applied');
    const watched = await untilCannotDecide(b, id, 30_000);
    assert.deepEqual(await noWitnessProblems(b, id, watched, { table: 'app.m', keys: ['["2"]'] }), []);
    // The round that decided: the lock first, then the marker row.
    const deciding = [...threadsOf((await generalLogOf(s.db, WRITER)).slice(settleMark)).values()].filter((own) => own.some((e) => isMarkerRead(e.argument, id)));
    assert.ok(deciding.length >= 1, 'a recovery round read the marker row once the lock was free');
    for (const own of deciding) {
      const lock = own.findIndex((e) => /GET_LOCK/i.test(e.argument) && lockCall(e.argument)?.name === lockOfApply);
      const marker = own.findIndex((e) => isMarkerRead(e.argument, id));
      assert.ok(lock >= 0 && lock < marker, `recovery takes the change's lock before it reads the marker row: ${own.map((e) => e.argument.replace(/\s+/g, ' ').slice(0, 60)).join(' | ')}`);
    }
    assert.equal(await s.db.value('SELECT v FROM app.m WHERE id = 2'), 'x2');
    assert.equal((await markers(s.db, id)).length, 1);
  } finally {
    if (s.proxy!.holding()) s.proxy!.release('forward');
    s.proxy!.disarm();
    await b.restart(SLOW);
  }
});

/** What a person sees after an approval: the response and the change's page. */
async function shownAfter(who: { browser: MysqlScenario['browser'] }, response: { text: string }, id: string): Promise<string> {
  return visible(response.text) + '\n' + visible((await who.browser.open(id)).html);
}

/** The sentence that says the lock is held, and the three after it (the Busy text, without the rest of the page; the page's own "Lock" control is not it). */
function aroundLock(text: string): string {
  const sentences = text.split(/(?<=\.)\s+/);
  const at = sentences.findIndex((x) => /\block\b/i.test(x) && /\b(holds?|held|holding)\b/i.test(x));
  return at < 0 ? text : sentences.slice(at, at + 4).join(' ');
}

/** Opens and closes connections until the server's next connection id is at least `least`, so that an id in a sentence cannot be another number of the page by chance. */
async function burnConnectionIds(least: number): Promise<void> {
  for (;;) {
    const batch = await Promise.all(Array.from({ length: 25 }, () => s.mysql.root()));
    const top = Math.max(...batch.map((c) => c.id));
    await Promise.all(batch.map((c) => c.end()));
    if (top >= least) return;
  }
}

/** The Busy sentence does not claim that nothing at all was sent: the lock attempt was (R6b-11, state 4). */
function noUnqualifiedSentNothing(text: string): void {
  assert.doesNotMatch(text, /\bsent nothing\b(?! (of|for|that belongs))/i, 'the process sent its login, its session setup and GET_LOCK; "sent nothing" is true only of the change\'s statements');
}

// Fails when: the copy that finds the lock held by a Chopmark session moves its change, sends a statement of it, or claims it "sent nothing" at all.
test('MY-R4-LOCK-04 (Busy, the holder is a session of the writer account): the copy says another Chopmark process is applying or checking the change; its change stays pending and nothing of it is sent', async () => {
  const id = ids.busyCopy!;
  const pausedA = s.proxy!.arm('COMMIT', 'pause');
  const decidedA = s.browser.decide(id, 'approve', PASSPHRASE);
  decidedA.catch(() => {});
  try {
    await within(30_000, 'the original\'s apply to reach COMMIT', pausedA);
    const mark = (await generalLogOf(s.db, WRITER)).length;
    const response = await within(20_000, 'the copy\'s approve response', b.browser.decide(id, 'approve', PASSPHRASE));
    assert.equal(response.status, 409, `the copy, refused the lock, answers 409: ${response.status}`);
    const shown = await shownAfter(b, response, id);
    const sb = await statusIn(b, id);
    assert.equal(sb.status, 'pending', `the change stays as it was in the copy: ${sb.status} ${sb.status_reason ?? ''}`);
    assert.deepEqual(statuses(sb), ['pending']);
    assert.match(shown, /another Chopmark process/i, 'the holder is listed under Chopmark\'s writer account: another Chopmark process');
    assert.match(shown, /applying|checking/i);
    assert.match(aroundLock(visible(response.text)), /session/i, 'what is known: another session holds Chopmark\'s lock for this change');
    assert.doesNotMatch(shown, /Nothing was written/);
    noUnqualifiedSentNothing(shown);
    const window = (await generalLogOf(s.db, WRITER)).slice(mark);
    const tries = window.filter((e) => e.command === 'Query' && /GET_LOCK/i.test(e.argument));
    assert.equal(tries.length, 1, `the copy tried the lock once: ${JSON.stringify(tries)}`);
    assert.equal(lockCall(tries[0]!.argument)!.timeout, '0');
    assert.deepEqual(window.filter((e) => e.command === 'Query' && WRITES.test(e.argument)).map((e) => e.argument.slice(0, 120)), [], 'no transaction, write, locking read or touch from the copy');
  } finally {
    if (s.proxy!.holding()) s.proxy!.release('forward');
    s.proxy!.disarm();
  }
  assert.equal((await within(30_000, 'the original\'s approve response', decidedA)).status, 303);
  assert.equal((await statusIn(s, id)).status, 'applied');
});

/**
 * Approves `id` in the original with its GET_LOCK paused at the proxy; `holder` takes the lock by
 * the name the paused statement carries; the GET_LOCK then goes on and finds it held. Returns the
 * approve response (not awaited) and the name as written.
 */
async function approveWithLockHeldBy(id: string, holder: TextConnection): Promise<{ decided: Promise<{ status: number; text: string }>; name: string }> {
  const paused = s.proxy!.arm(/GET_LOCK/i, 'pause');
  const decided = s.browser.decide(id, 'approve', PASSPHRASE);
  decided.catch(() => {});
  const info = await within(20_000, 'the apply\'s GET_LOCK to reach the proxy', paused);
  const name = lockCall(info)!.name;
  assert.equal(await holder.value(`SELECT GET_LOCK(${name}, 0)`), '1', `the other session takes the lock ${name}`);
  return { decided, name };
}

// Fails when: the Busy sentence states as a fact that another Chopmark process is applying the change when the holder is not Chopmark's (fix3: "Another Chopmark process is applying this change now", for a lock the application holds; M6-12).
test('MY-R4-LOCK-05 (Busy, the holder is a session of another account): the sentence gives the holder\'s connection id and says it is another account\'s session; it does not say another Chopmark process is applying the change', async () => {
  const id = ids.busyOther!;
  await burnConnectionIds(1200);
  const app = await s.mysql.connect({ user: APP_RW, password: APP_RW_PASSWORD, database: 'app' });
  assert.ok(app.id >= 1200, 'the holder\'s connection id has four digits');
  try {
    const { decided, name } = await approveWithLockHeldBy(id, app);
    s.proxy!.release('forward');
    const response = await within(20_000, 'the approve response', decided);
    assert.equal(response.status, 409, `refused the lock, the approval answers 409: ${response.status}`);
    const shown = await shownAfter(s, response, id);
    const sentence = aroundLock(visible(response.text));
    const st = await statusIn(s, id);
    assert.equal(st.status, 'pending', `${st.status}: ${st.status_reason}`);
    assert.deepEqual(statuses(st), ['pending']);
    assert.doesNotMatch(shown, /Another Chopmark process is (applying|checking)/i, `false: the holder is connection ${app.id} of ${APP_RW}, not a Chopmark process`);
    assert.match(sentence, new RegExp(`\\b${app.id}\\b`), `the sentence gives the holder's connection id (${app.id}): ${sentence.slice(0, 600)}`);
    assert.match(sentence, /\baccount\b/i, `the sentence says the holder is a session of another account: ${sentence.slice(0, 600)}`);
    assert.doesNotMatch(shown, /Nothing was written/);
    noUnqualifiedSentNothing(shown);
    assert.equal(await s.db.value('SELECT v FROM app.m WHERE id = 4'), 'a');
    // Once the application lets the name go, the same change can be approved.
    await app.value(`SELECT RELEASE_LOCK(${name})`);
    assert.equal((await within(20_000, 'the second approve response', s.browser.decide(id, 'approve', PASSPHRASE))).status, 303);
    assert.equal((await statusIn(s, id)).status, 'applied');
    assert.equal(await s.db.value('SELECT v FROM app.m WHERE id = 4'), 'x4');
  } finally {
    if (s.proxy!.holding()) s.proxy!.release('forward');
    s.proxy!.disarm();
    await app.end();
  }
});

// Fails when: recovery gives a verdict in a round where it did not get the change's lock (fix3 takes none, and settles at once), or calls the wait "cannot decide this from the database".
test('MY-R4-LOCK-06: an unknown change whose lock name another account\'s session holds: recovery gives no verdict while it is held and does not say "cannot decide"; once it is free the change settles truthfully', async () => {
  const id = ids.recoveryOther!;
  const app = await s.mysql.connect({ user: APP_RW, password: APP_RW_PASSWORD, database: 'app' });
  try {
    // Approved with the COMMIT held, then dropped: unknown, nothing committed. The lock's name is in the log.
    const mark = (await generalLogOf(s.db, WRITER)).length;
    const held = s.proxy!.arm('COMMIT', 'hold');
    const decided = s.browser.decide(id, 'approve', PASSPHRASE);
    decided.catch(() => {});
    await within(20_000, 'the COMMIT to be held', held);
    s.proxy!.release('drop');
    assert.equal((await within(20_000, 'the approve response', decided)).status, 303);
    assert.equal((await statusIn(s, id)).status, 'unknown');
    const call = (await generalLogOf(s.db, WRITER)).slice(mark).filter((e) => e.command === 'Query' && /GET_LOCK/i.test(e.argument))[0];
    assert.ok(call, 'the apply took the change\'s lock');
    const name = lockCall(call.argument)!.name;
    await waitFor('the apply\'s session to be gone', async () => (await userLocks(s.db)).every((l) => l.user !== WRITER), 10_000);
    assert.equal(await app.value(`SELECT GET_LOCK(${name}, 0)`), '1', 'the application takes the lock\'s name');
    // Recovery, a round every 300 ms, for 4 s (more than three rounds).
    const roundsMark = (await generalLogOf(s.db, WRITER)).length;
    await restartServe(s, FAST);
    const sawVerdict: string[] = [];
    const sawCannot: string[] = [];
    const until = Date.now() + 4000;
    while (Date.now() < until) {
      const x = await statusIn(s, id);
      if (x.status !== 'unknown') sawVerdict.push(`${x.status}: ${x.status_reason}`);
      if (/cannot decide this from the database/.test(JSON.stringify(x))) sawCannot.push(x.status_reason);
      await sleep(100);
    }
    assert.deepEqual(sawVerdict.slice(0, 1), [], 'a verdict while another session held the change\'s lock');
    assert.deepEqual(sawCannot.slice(0, 1), [], '"cannot decide this from the database" while nothing was read');
    const rounds = threadsOf((await generalLogOf(s.db, WRITER)).slice(roundsMark));
    const tries = [...rounds.values()].filter((own) => own.some((e) => /GET_LOCK/i.test(e.argument) && lockCall(e.argument)?.name === name));
    assert.ok(tries.length >= 2, `recovery tried the change's lock in ${tries.length} rounds`);
    for (const own of rounds.values()) assert.ok(!own.some((e) => isMarkerRead(e.argument, id) || isRowRead(e.argument, 'm')), 'a round that did not get the lock read the marker row or the rows');
    const waiting = await statusIn(s, id);
    assert.doesNotMatch(`${waiting.status_reason}`, /^(Not applied|Applied)\b/, waiting.status_reason);
    // Free: no marker row, the row at its before value, the attempt on record: not applied.
    await app.value(`SELECT RELEASE_LOCK(${name})`);
    const end = await waitFor('the change to settle', async () => {
      const x = await statusIn(s, id);
      return x.status !== 'unknown' ? x : undefined;
    }, 30_000, 100);
    assert.equal(end.status, 'not applied', end.status_reason);
    assert.equal(await s.db.value('SELECT v FROM app.m WHERE id = 5'), 'a');
    assert.deepEqual(await markers(s.db, id), []);
  } finally {
    if (s.proxy!.holding()) s.proxy!.release('drop');
    s.proxy!.disarm();
    await app.end();
    await restartServe(s, SLOW);
  }
});

// Fails when: a Busy apply whose record cannot be put back stores the Busy sentence ("the change is still pending here ... before you approve it here") followed by "could not put this change back to pending": two opposite things (service.rs:491-495, M6-17).
test('MY-R4-LOCK-07 (M6-17): Busy, and the record cannot be saved back as pending for 3 s: what the change then says is one thing, and true', async () => {
  const id = ids.unsaved!;
  const holder = await s.mysql.root();
  const changes = join(s.dataDir, 'changes');
  let name = '';
  try {
    const { decided, name: lock } = await approveWithLockHeldBy(id, holder);
    name = lock;
    // The record is "approved" on disk now. The folder takes no new file for the next 3.2 s (the
    // five tries of the put-back, 2.6 s), then takes them again.
    chmodSync(changes, 0o555);
    s.proxy!.release('forward');
    await sleep(3200);
    chmodSync(changes, 0o755);
    const response = await within(30_000, 'the approve response', decided);
    const st = await statusIn(s, id);
    if (st.status === 'pending') {
      // This build kept trying until the folder took the record: the change is as it was.
      assert.equal(response.status, 409);
      assert.deepEqual(statuses(st), ['pending']);
    } else {
      assert.equal(st.status, 'unknown', `${st.status}: ${st.status_reason}`);
      const reason = `${st.status_reason}`;
      const shown = await shownAfter(s, response, id);
      for (const text of [reason, shown]) {
        assert.doesNotMatch(text, /still pending here|is pending here/i, `the change is unknown here, not pending: ${reason}`);
        assert.doesNotMatch(text, /before you approve it here/i, `an unknown change cannot be approved: ${reason}`);
      }
      assert.match(reason, /could not|failed to|was not saved/i, `it says what happened: the record could not be saved: ${reason}`);
      assert.doesNotMatch(reason, /Another Chopmark process is applying this change now/i, 'the holder was not a Chopmark process');
    }
    assert.equal(await s.db.value('SELECT v FROM app.m WHERE id = 6'), 'a', 'nothing was written');
    assert.deepEqual(await markers(s.db, id), []);
  } finally {
    chmodSync(changes, 0o755);
    if (s.proxy!.holding()) s.proxy!.release('forward');
    s.proxy!.disarm();
    if (name) await holder.value(`SELECT RELEASE_LOCK(${name})`).catch(() => {});
    await holder.end();
  }
});

const INTERRUPTED = packets.err(1317, '70100', 'Query execution was interrupted');

// Fails when: GET_LOCK failing ends the change "not applied" for good (fix3: apply.rs:599-610, "Chopmark could not take the lock ... Nothing was written"), where it is no verdict and the change stays as it was (M6-18).
test('MY-R4-LOCK-08: the apply\'s GET_LOCK answered with an error: not a verdict; the change stays pending with a true sentence, and applies when approved again', async () => {
  const id = ids.lockError!;
  const mark = s.proxy!.statements.length;
  const fired = s.proxy!.arm(/GET_LOCK/i, 'replace-reply', { payloads: [INTERRUPTED] });
  try {
    const response = await within(30_000, 'the approve response', s.browser.decide(id, 'approve', PASSPHRASE));
    await within(5000, 'the reply to GET_LOCK to be replaced', fired);
    const st = await statusIn(s, id);
    assert.notEqual(st.status, 'not applied', `a failed GET_LOCK is not a verdict: ${st.status_reason}`);
    assert.equal(st.status, 'pending', `the change stays as it was: ${st.status}: ${st.status_reason}`);
    assert.deepEqual(statuses(st), ['pending']);
    const shown = await shownAfter(s, response, id);
    assert.match(visible(response.text), /\block\b[^.]*\b(could not|not (be )?(taken|given|obtained)|failed|error)\b|\b(could not|failed)\b[^.]*\block\b/i, 'the person is told the lock could not be taken');
    assert.doesNotMatch(shown, /Another Chopmark process is (applying|checking)/i, 'no session holds the lock: MySQL answered with an error');
    const sent = s.proxy!.statements.slice(mark).filter((q) => WRITES.test(q.text));
    assert.deepEqual(sent.map((q) => q.text.slice(0, 100)), [], 'no statement of the change was sent');
  } finally {
    s.proxy!.disarm();
  }
  await waitFor('no named lock left', async () => (await userLocks(s.db)).every((l) => l.user !== WRITER), 10_000);
  assert.equal((await within(30_000, 'the second approve response', s.browser.decide(id, 'approve', PASSPHRASE))).status, 303);
  assert.equal((await statusIn(s, id)).status, 'applied');
  assert.equal(await s.db.value('SELECT v FROM app.m WHERE id = 7'), 'x7');
});

// Fails when: recovery takes no lock at all (fix3: the fault never fires), or goes on to read the marker row and the rows after its GET_LOCK failed.
test('MY-R4-LOCK-09: recovery\'s GET_LOCK answered with an error: that round reads neither the marker row nor the rows and gives no verdict; a later round decides', async () => {
  const id = ids.recoveryLockError!;
  try {
    const held = s.proxy!.arm('COMMIT', 'hold');
    const decided = s.browser.decide(id, 'approve', PASSPHRASE);
    decided.catch(() => {});
    await within(20_000, 'the COMMIT to be held', held);
    s.proxy!.release('drop');
    assert.equal((await within(20_000, 'the approve response', decided)).status, 303);
    const first = await statusIn(s, id);
    assert.equal(first.status, 'unknown', first.status_reason);
    const mark = (await generalLogOf(s.db, WRITER)).length;
    const fired = s.proxy!.arm(/GET_LOCK/i, 'replace-reply', { payloads: [INTERRUPTED] });
    await restartServe(s, FAST);
    await within(15_000, 'recovery round that sends GET_LOCK (recovery takes the change\'s lock before it reads the marker row)', fired);
    const end = await waitFor('the change to settle', async () => {
      const x = await statusIn(s, id);
      return x.status !== 'unknown' ? x : undefined;
    }, 40_000, 100);
    assert.equal(end.status, 'not applied', end.status_reason);
    const rounds = [...threadsOf((await generalLogOf(s.db, WRITER)).slice(mark)).values()].filter((own) => own.some((e) => /GET_LOCK/i.test(e.argument)));
    assert.ok(rounds.length >= 2, `the round whose GET_LOCK failed, and at least one more: ${rounds.length}`);
    const failed = rounds[0]!;
    const after = failed.slice(failed.findIndex((e) => /GET_LOCK/i.test(e.argument)) + 1);
    assert.deepEqual(after.filter((e) => isMarkerRead(e.argument, id) || isRowRead(e.argument, 'm')).map((e) => e.argument.slice(0, 120)), [], 'the round whose GET_LOCK failed went on to read the marker row or the rows');
    assert.ok(rounds.slice(1).some((own) => own.some((e) => isMarkerRead(e.argument, id))), 'a later round, with the lock, read the marker row');
    assert.equal(await s.db.value('SELECT v FROM app.m WHERE id = 8'), 'a');
    assert.deepEqual(await markers(s.db, id), []);
  } finally {
    if (s.proxy!.holding()) s.proxy!.release('drop');
    s.proxy!.disarm();
    await restartServe(s, SLOW);
  }
});
