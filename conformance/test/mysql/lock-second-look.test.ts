// Rulings R-LOCK-1 and R-LOCK-2: who holds a change's named lock is said only when two looks agree.
//
// When Chopmark does not get the lock (GET_LOCK answers 0) it asks who holds it: IS_USED_LOCK,
// then the process list, in one statement. The holder can commit and leave between the two. Then
// the answer is an id with no user, and Chopmark said "a session of another account", which was
// false: MY-LOCK-04 met it once in CI, and once in 40 runs on a laptop. The change was still
// applied once.
//
// Wanted: an id with no visible user is looked at a second time. The same id, again with no user:
// another account's session, as today (MY-R4-LOCK-05 stays the control for that). No holder at the
// second look: the lock was held a moment ago and is not held now, and the person can try again. A
// holder it can name: it names it.
//
//   MY-LOCK-10  an approval; the holder lets the lock go between the two looks;
//   MY-LOCK-11  an approval; between the two looks a session of Chopmark's own account takes it;
//   MY-LOCK-12  the same as MY-LOCK-10, in a recovery round;
//   MY-LOCK-13  (control) the holder's lock is free before the first look: the sentence of today,
//               and the change is applied when it is approved again.
//
// How the second look is forced, with no wait on luck: the proxy lets the first look and its reply
// through and holds the next command of that connection. The test then changes who holds the lock
// and lets the command go. This leans on one thing: the second look is sent on the connection that
// asked for the lock, like the first. A build that sends no second look has the closing of that
// connection held instead, and has nothing left to ask: it says "another account", and fails here.
//
// The decision itself, with every pair of looks, is a unit test in src/engine/mysql/apply.rs.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { waitFor } from '../helpers/chopmark.ts';
import { generalLogOf, markers, userLocks } from './helpers/inspect.ts';
import type { TextConnection } from './helpers/mysql-server.ts';
import { within } from './helpers/narrow.ts';
import { APP_RW, APP_RW_PASSWORD, HELD_THEN_FREE, lockCall, MAKE_APP_RW, visible } from './helpers/round4-write.ts';
import { PASSPHRASE, readConfig, restartServe, startMysqlScenario, statuses, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE m (id INT PRIMARY KEY, v VARCHAR(60) NOT NULL) ENGINE=InnoDB;
INSERT INTO m VALUES (1, 'a'), (2, 'a'), (3, 'a'), (4, 'a');
`;
/** One recovery round when serve starts, and none for ten minutes after it. */
const SLOW = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '600000', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '1000', CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '3000', CHOPMARK_LIMIT_STATEMENT_TIMEOUT_MS: '60000' };
const LOOK = /IS_USED_LOCK/i;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, rootFirst: MAKE_APP_RW, tables: ['app.m'], viaProxy: true, serveEnv: SLOW });
});

after(async () => {
  if (s?.proxy?.holding()) s.proxy.release('drop');
  await s?.stop();
});

const app = (): Promise<TextConnection> => s.mysql.connect({ user: APP_RW, password: APP_RW_PASSWORD, database: 'app' });
const statusOf = (id: string): Promise<any> => s.agent.call('status', { change_id: id });
const valueOf = (row: number): Promise<string | null> => s.db.value(`SELECT v FROM app.m WHERE id = ${row}`);

async function propose(row: number): Promise<string> {
  return (await s.agent.call('propose', { table: 'app.m', reason: 'Change v.', operations: [{ key: { id: String(row) }, set: { v: `x${row}` } }] })).change_id;
}

/** A session of Chopmark's own writer account, as a copy of the installation would open. */
function asWriter(): Promise<TextConnection> {
  const url = new URL(readConfig(s.dataDir).writerUrl);
  return s.mysql.connect({ user: decodeURIComponent(url.username), password: decodeURIComponent(url.password) });
}

/** Approves with GET_LOCK held at the proxy, until `holder` has the lock. The GET_LOCK is not sent on yet. */
async function approveWhileHeldBy(id: string, holder: TextConnection): Promise<{ decided: Promise<{ status: number; text: string }>; name: string }> {
  const paused = s.proxy!.arm(/GET_LOCK/i, 'pause');
  const decided = s.browser.decide(id, 'approve', PASSPHRASE);
  decided.catch(() => {});
  const name = lockCall(await within(20_000, 'the apply\'s GET_LOCK to reach the proxy', paused))!.name;
  assert.equal(await holder.value(`SELECT GET_LOCK(${name}, 0)`), '1', `the other session takes the lock ${name}`);
  return { decided, name };
}

/** Lets GET_LOCK go, waits until the first look has its answer and the next command is held (or `ended`), runs `between`, and lets the command go. */
async function betweenTheLooks(ended: Promise<unknown>, between: () => Promise<void>): Promise<void> {
  const next = s.proxy!.arm(LOOK, 'pause-next');
  s.proxy!.release('forward');
  await within(20_000, 'the command after the first look, or the end of the attempt', Promise.race([next, ended]));
  await between();
  if (s.proxy!.holding()) s.proxy!.release('forward');
  s.proxy!.disarm();
}

/** The change is pending with nothing written; approved again it is applied, once. */
async function stillPendingThenApplied(id: string, row: number): Promise<void> {
  const st = await statusOf(id);
  assert.equal(st.status, 'pending', st.status_reason);
  assert.deepEqual(statuses(st), ['pending']);
  assert.equal(await valueOf(row), 'a', 'nothing was written');
  assert.deepEqual(await markers(s.db, id), []);
  assert.equal((await within(20_000, 'the second approve response', s.browser.decide(id, 'approve', PASSPHRASE))).status, 303);
  assert.equal((await statusOf(id)).status, 'applied');
  assert.equal(await valueOf(row), `x${row}`);
  assert.equal((await markers(s.db, id)).length, 1, 'applied once');
}

// Fails when: one look decides (an id with no visible user is "another account" at once).
test('MY-LOCK-10: the lock\'s holder lets it go between the two looks: the approval says the lock was held a moment ago, is not held now, and to try again; never "another account"', async () => {
  const id = await propose(1);
  const holder = await app();
  try {
    const { decided, name } = await approveWhileHeldBy(id, holder);
    await betweenTheLooks(decided, async () => {
      assert.equal(await holder.value(`SELECT RELEASE_LOCK(${name})`), '1');
    });
    const response = await within(20_000, 'the approve response', decided);
    assert.equal(response.status, 409, String(response.status));
    const said = visible(response.text);
    assert.doesNotMatch(said, /another account/i, 'one look was taken for the answer: the lock was free when Chopmark could have looked again');
    assert.match(said, HELD_THEN_FREE);
    await stillPendingThenApplied(id, 1);
  } finally {
    if (s.proxy!.holding()) s.proxy!.release('forward');
    s.proxy!.disarm();
    await holder.end();
  }
});

// Fails when: the second look is not made, or its answer is not used.
test('MY-LOCK-11: between the two looks a session of Chopmark\'s own account takes the lock: the approval names that session, not "another account"', async () => {
  const id = await propose(2);
  const holder = await app();
  const copy = await asWriter();
  try {
    const { decided, name } = await approveWhileHeldBy(id, holder);
    await betweenTheLooks(decided, async () => {
      assert.equal(await holder.value(`SELECT RELEASE_LOCK(${name})`), '1');
      assert.equal(await copy.value(`SELECT GET_LOCK(${name}, 0)`), '1');
    });
    const response = await within(20_000, 'the approve response', decided);
    assert.equal(response.status, 409, String(response.status));
    const said = visible(response.text);
    assert.doesNotMatch(said, /another account/i, 'the holder of the first look is named, and it had left');
    assert.match(said, new RegExp(`connection ${copy.id}\\b[^.]*${WRITER}`), 'the holder found at the second look is named');
    assert.match(said, /another Chopmark process/i);
    assert.equal(await copy.value(`SELECT RELEASE_LOCK(${name})`), '1');
    await stillPendingThenApplied(id, 2);
  } finally {
    if (s.proxy!.holding()) s.proxy!.release('forward');
    s.proxy!.disarm();
    await holder.end();
    await copy.end();
  }
});

// Fails when: recovery says who holds the lock from one look.
test('MY-LOCK-12: the same in a recovery round: the lock\'s holder lets it go between the two looks; recovery says the lock was held and is not held now, never "another account", and a later round decides', async () => {
  const id = await propose(3);
  const holder = await app();
  try {
    // Unknown, nothing committed: the COMMIT is held, then dropped.
    const mark = (await generalLogOf(s.db, WRITER)).length;
    const held = s.proxy!.arm('COMMIT', 'hold');
    const decided = s.browser.decide(id, 'approve', PASSPHRASE);
    decided.catch(() => {});
    await within(20_000, 'the COMMIT to be held', held);
    s.proxy!.release('drop');
    assert.equal((await within(20_000, 'the approve response', decided)).status, 303);
    const name = lockCall((await generalLogOf(s.db, WRITER)).slice(mark).find((e) => e.command === 'Query' && /GET_LOCK/i.test(e.argument))!.argument)!.name;
    await waitFor('the apply\'s session to be gone', async () => (await userLocks(s.db)).every((l) => l.user !== WRITER), 10_000);
    const before = await statusOf(id);
    assert.equal(before.status, 'unknown', before.status_reason);
    assert.equal(await holder.value(`SELECT GET_LOCK(${name}, 0)`), '1');
    // One round, when serve starts; its first look is let through, and what follows is held.
    const next = s.proxy!.arm(LOOK, 'pause-next');
    await restartServe(s, SLOW);
    const attempts = before.recovery?.attempts ?? 0;
    const ended = async () => ((await statusOf(id)).recovery?.attempts ?? 0) > attempts;
    await within(20_000, 'the command after recovery\'s first look, or the round\'s end', Promise.race([next, waitFor('the round to end', ended, 19_000, 50)]));
    assert.equal(await holder.value(`SELECT RELEASE_LOCK(${name})`), '1');
    if (s.proxy!.holding()) s.proxy!.release('forward');
    await waitFor('the round to end', ended, 20_000, 50);
    const st = await statusOf(id);
    assert.equal(st.status, 'unknown', `a round that did not get the lock gives no verdict: ${st.status_reason}`);
    assert.doesNotMatch(st.status_reason, /another account/i, st.status_reason);
    assert.match(st.status_reason, /\bheld\b[\s\S]*\b(none did|not held|no longer|none held|none holds)\b/i, st.status_reason);
    assert.match(st.status_reason, /try again/i, st.status_reason);
    // The next round has the lock, and says what is true: nothing was written.
    await restartServe(s, { ...SLOW, CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300' });
    const end = await waitFor('the change to settle', async () => {
      const x = await statusOf(id);
      return x.status !== 'unknown' ? x : undefined;
    }, 30_000, 100);
    assert.equal(end.status, 'not applied', end.status_reason);
    assert.equal(await valueOf(3), 'a');
    assert.deepEqual(await markers(s.db, id), []);
  } finally {
    if (s.proxy!.holding()) s.proxy!.release('drop');
    s.proxy!.disarm();
    await holder.end();
    await restartServe(s, SLOW);
  }
});

test('MY-LOCK-13 (control): the lock is free again before the first look: the approval does not say "another account", the change stays pending and applies when approved again', async () => {
  const id = await propose(4);
  const holder = await app();
  try {
    const { decided, name } = await approveWhileHeldBy(id, holder);
    const look = s.proxy!.arm(LOOK, 'pause');
    s.proxy!.release('forward');
    await within(20_000, 'the first look', look);
    assert.equal(await holder.value(`SELECT RELEASE_LOCK(${name})`), '1');
    s.proxy!.release('forward');
    const response = await within(20_000, 'the approve response', decided);
    assert.equal(response.status, 409, String(response.status));
    const said = visible(response.text);
    assert.doesNotMatch(said, /another account/i);
    assert.match(said, /none held it any more|not held now|no longer held/i);
    await stillPendingThenApplied(id, 4);
  } finally {
    if (s.proxy!.holding()) s.proxy!.release('forward');
    s.proxy!.disarm();
    await holder.end();
  }
});
