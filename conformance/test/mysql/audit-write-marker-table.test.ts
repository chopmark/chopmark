// Audit M2, finding M2-2 (medium) and M2-7 (low). Recovery decides an unknown change from its
// marker row in chopmark.applied. "No marker row" may be read as "not applied" only while the
// marker table is the very table that held this change's marker, with every row it has had.
// The old guard compared the table's CREATE_TIME, which TRUNCATE leaves as it was, which a
// DROP and CREATE under `SET timestamp` sets to any time, and which RENAME of a spare table
// carries along. Each of these made recovery say "not applied, nothing was written" for a
// change that had committed.
//
// The rule (coordinator's ruling on M2-2): a sentinel row inside the marker table, made by
// init, sealed with a MAC that only Chopmark can make, read with a locking read in the same
// transaction as the marker lookup. Absent or wrong, the table is not trusted, and no "not
// applied" is ever derived from a missing marker: the change stays unknown, with a sentence
// saying what to do.
//
// Each case holds the change's COMMIT at the fault proxy (the outcome is unknown), sends
// recovery's new connections nowhere, lets the COMMIT through (the change commits), changes
// the marker table as the auditor did, then lets recovery reach the server again. Each case
// then puts the marker table back as it was, and recovery finds the change's marker row with
// Chopmark's seal. Before ruling R12 of the owner's decisions (21 December 2026; audit M7) that
// was "applied"; under R12 a marker row is no proof on MySQL after an unknown COMMIT, so the
// change is "cannot decide", saying what was found (helpers/no-witness.ts).
//
// M2-7: MySQL has no "change lock"; recovery's sentence must say what it did on MySQL.
//
// Bugs these catch: a marker table identity that an emptying, a re-creation at a set clock or
// a rename reproduces; a missing marker read as "not applied" on an untrusted table; the
// Postgres words for recovery on a MySQL change.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { sleep, waitFor } from '../helpers/chopmark.ts';
import { markers } from './helpers/inspect.ts';
import { assertNoWitness, untilCannotDecide, untilSealedFound } from './helpers/no-witness.ts';
import { finalStatus, PASSPHRASE, startMysqlScenario, statuses, type MysqlScenario } from './helpers/scenario.ts';
import { assertCannotDecide } from './helpers/words.ts';

const SCHEMA = `
CREATE TABLE notes (id INT PRIMARY KEY, label VARCHAR(40) NOT NULL) ENGINE=InnoDB;
INSERT INTO notes VALUES (1, 'label 1'), (2, 'label 2'), (3, 'label 3'), (4, 'label 4'), (5, 'label 5'), (6, 'label 6');
`;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({
    schema: SCHEMA,
    tables: ['app.notes'],
    viaProxy: true,
    serveEnv: { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200' },
  });
  await s.db.exec('CREATE DATABASE keep');
});

after(async () => {
  await s?.stop();
});

async function status(id: string): Promise<any> {
  return s.agent.call('status', { change_id: id });
}

async function propose(id: string): Promise<string> {
  return (await s.agent.call('propose', { table: 'app.notes', reason: 'Relabel a note.', operations: [{ key: { id }, set: { label: 'changed' } }] })).change_id;
}

/**
 * Approves a change and holds its COMMIT at the proxy (its outcome is unknown); from that
 * moment new connections, recovery's among them, go to a socket where nothing listens; then
 * the COMMIT is let through. The change is committed, and recovery cannot reach the server
 * until reconnect() is called (as marker-crash.test.ts does).
 */
async function committedButUnread(id: string, changeId?: string): Promise<{ changeId: string; reconnect: () => void }> {
  const proposal = changeId ?? (await propose(id));
  const nowhere = join(s.mysql.dir, 'nowhere.sock');
  const fired = s.proxy!.arm('COMMIT', 'hold').then((info) => {
    s.proxy!.retarget(nowhere);
    return info;
  });
  assert.equal((await s.browser.decide(proposal, 'approve', PASSPHRASE)).status, 303);
  await fired;
  assert.equal((await status(proposal)).status, 'unknown');
  s.proxy!.release('forward');
  await waitFor('the held COMMIT to commit', async () => (await markers(s.db, proposal)).length === 1);
  assert.equal(await s.db.value(`SELECT label FROM app.notes WHERE id = ${id}`), 'changed', 'the change committed');
  assert.equal((await status(proposal)).status, 'unknown');
  return { changeId: proposal, reconnect: () => s.proxy!.retarget(s.mysql.socket) };
}

/** Lets recovery run at least three more rounds, then a little longer, and returns the status. */
async function afterRounds(changeId: string): Promise<any> {
  const start = (await status(changeId)).recovery?.attempts ?? 0;
  await waitFor('three more recovery attempts', async () => {
    const st = await status(changeId);
    return st.status !== 'unknown' || (st.recovery?.attempts ?? 0) >= start + 3 ? st : undefined;
  });
  await sleep(1000);
  return status(changeId);
}

/** The change stays unknown, saying why the marker table is not trusted and what a person can do. */
function assertStaysUnknown(st: any, what: string): void {
  assert.equal(st.status, 'unknown', `the change committed, ${what}, and Chopmark says ${st.status}: ${st.status_reason}`);
  assert.deepEqual(statuses(st), ['pending', 'approved', 'unknown']);
  // Sixth round (ruling R3-5, dispute D-4): after three identical rounds the reason starts with
  // "Chopmark cannot decide this from the database" (D-5: placed first), and the old advice is
  // replaced (M5-68); the facts about the marker table are as before.
  assertCannotDecide(st.status_reason);
  assert.match(st.status_reason, /chopmark\.applied /);
  assert.match(st.status_reason, /emptied, made again or replaced/);
  assert.match(st.status_reason, /does not show that the change was not applied/);
}

/**
 * With the marker table as it was, recovery finds the change's marker row with Chopmark's seal.
 * Before ruling R12 that was "applied"; now it is "cannot decide", saying what was found, never
 * "applied" on the way. The change already said "cannot decide" (the table was not trusted), so
 * the wait is for what Chopmark found to name the sealed marker row.
 */
async function sealedOnceRestored(changeId: string, row: string): Promise<void> {
  await assertNoWitness(s, changeId, await untilSealedFound(s, changeId, 60_000), { table: 'app.notes', keys: [`["${row}"]`] });
}

/** When chopmark.applied was made (or last rebuilt), as MySQL says, in UTC. */
function createTime(): Promise<string | null> {
  return s.db.value("SELECT CAST(CREATE_TIME AS CHAR) FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'chopmark' AND TABLE_NAME = 'applied'");
}

test('M2-2 (a): TRUNCATE of chopmark.applied while a committed change is unknown: recovery never says "not applied"; the change stays unknown, saying what to do', async () => {
  const { changeId, reconnect } = await committedButUnread('1');
  const made = await createTime();
  await s.db.exec('CREATE TABLE keep.applied_a AS SELECT * FROM chopmark.applied');
  try {
    await s.db.exec('TRUNCATE TABLE chopmark.applied');
    assert.equal(await createTime(), made, 'TRUNCATE keeps CREATE_TIME (the old guard does not see it)');
    reconnect();
    assertStaysUnknown(await afterRounds(changeId), 'the marker table was emptied');
    assert.deepEqual(await markers(s.db, changeId), []);
  } finally {
    reconnect();
    await s.db.exec('DELETE FROM chopmark.applied; INSERT INTO chopmark.applied SELECT * FROM keep.applied_a');
  }
  await sealedOnceRestored(changeId, '1');
});

test('M2-2 (b): DROP and CREATE of chopmark.applied under SET timestamp, so CREATE_TIME reads as before: recovery never says "not applied"', async () => {
  const { changeId, reconnect } = await committedButUnread('2');
  const made = (await createTime())!;
  const ddl = (await s.db.rows('SHOW CREATE TABLE chopmark.applied'))[0]![1]!;
  await s.db.exec('CREATE TABLE keep.applied_b AS SELECT * FROM chopmark.applied');
  try {
    const other = await s.mysql.root('chopmark');
    try {
      await other.exec(`SET time_zone = '+00:00'; SET timestamp = UNIX_TIMESTAMP('${made}'); DROP TABLE applied; ${ddl}; SET timestamp = DEFAULT`);
    } finally {
      await other.end();
    }
    assert.equal(await createTime(), made, 'the table made again reads the same CREATE_TIME (the old guard is fooled)');
    reconnect();
    assertStaysUnknown(await afterRounds(changeId), 'the marker table was dropped and made again');
  } finally {
    reconnect();
    await s.db.exec('DELETE FROM chopmark.applied; INSERT INTO chopmark.applied SELECT * FROM keep.applied_b');
  }
  await sealedOnceRestored(changeId, '2');
});

test('M2-2 (c): RENAME of a spare table into the place of chopmark.applied: recovery never says "not applied"', async () => {
  const made = (await createTime())!;
  const other = await s.mysql.root('chopmark');
  try {
    // The spare is made with the marker table's own CREATE_TIME, before the change is proposed.
    await other.exec(`SET time_zone = '+00:00'; SET timestamp = UNIX_TIMESTAMP('${made}'); CREATE TABLE spare LIKE applied; SET timestamp = DEFAULT`);
  } finally {
    await other.end();
  }
  const { changeId, reconnect } = await committedButUnread('3');
  await s.db.exec('RENAME TABLE chopmark.applied TO chopmark.applied_before, chopmark.spare TO chopmark.applied');
  try {
    assert.equal(await createTime(), made, 'the spare carries its CREATE_TIME (the old guard is fooled)');
    reconnect();
    assertStaysUnknown(await afterRounds(changeId), 'a spare table was renamed into place');
  } finally {
    reconnect();
    await s.db.exec('RENAME TABLE chopmark.applied TO chopmark.spare, chopmark.applied_before TO chopmark.applied; DROP TABLE chopmark.spare');
  }
  await sealedOnceRestored(changeId, '3');
});

// Ruling R12: before it, the first half ended "Applied. The reply to COMMIT was lost; recovery
// waited for any transaction holding the marker row and found it, sealed by Chopmark."
test('M2-7 (R12): after a lost reply, recovery says how it decided in MySQL\'s words; MySQL has no change lock; with the marker row there it is "cannot decide", never applied', async () => {
  const committed = await propose('4');
  const fired = s.proxy!.arm('COMMIT', 'drop-after');
  assert.equal((await s.browser.decide(committed, 'approve', PASSPHRASE)).status, 303);
  await fired;
  const watched = await untilCannotDecide(s, committed, 30_000);
  assert.doesNotMatch(watched.last.status_reason, /change lock/);
  await assertNoWitness(s, committed, watched, { table: 'app.notes', keys: ['["4"]'] });

  const lost = await propose('5');
  const dropped = s.proxy!.arm('COMMIT', 'drop-before');
  assert.equal((await s.browser.decide(lost, 'approve', PASSPHRASE)).status, 303);
  await dropped;
  const two = await finalStatus(s, lost);
  assert.equal(two.status, 'not applied', two.status_reason);
  assert.doesNotMatch(two.status_reason, /change lock/);
  assert.match(two.status_reason, /^Not applied\. The reply was lost; recovery waited for any transaction holding the marker row and found no marker row of Chopmark's\. /);
});
