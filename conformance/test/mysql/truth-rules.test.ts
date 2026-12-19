// The truth rules (design 28 after audit M4, M4-1 and M4-4; NOTES.md, "The truth rules"): a
// marker row is evidence, not proof, and so is a missing one. "Applied" needs the sealed marker,
// the attempt on record, and every row holding the after image saved with the attempt; "not
// applied" needs every row to hold its before image when an attempt is on record. Anything
// else, and a change whose after image is its before image, is unknown. Each case loses the
// reply to COMMIT (or COMMIT itself) through the fault proxy, so the change is unknown; the owner
// then changes what recovery will find, and a serve with a short recovery interval decides.
//
//   MY-TRUTH-01  a sealed marker and the attempt on record, the rows not holding the after image: unknown, never applied;
//   MY-TRUTH-02  the marker row deleted after the commit, the rows holding the after image: unknown, never not applied;
//   MY-TRUTH-03  no marker, the rows holding the before image, the mark sealed: not applied (the control);
//   MY-TRUTH-04  an update whose after image is its before image, the reply lost: unknown, as design 28 says;
//   MY-TRUTH-05  COMMIT never reached the server, then the owner writes the after value itself: unknown, never not applied.
//
// In every case: no second write (the binary log's committed transactions that touch the row or
// insert the change's marker), the marker table and the mark left as they were, the statuses
// history, and the product's sentence. Sixth round (ruling R3-5, dispute D-4): the sentences were
// pinned whole as fix2 gave them; R3-5 changed them on purpose (after three identical rounds
// "Chopmark cannot decide this from the database", the replaced advice, "not applied" saying what
// recovery saw, "holds no marker row"). Where the ruling fixes words they are matched; otherwise
// the facts each sentence must hold in the state the case builds are asserted (helpers/words.ts).
// MY-TRUTH-01 and -04 also hold PD-4: "Chopmark wrote nothing", unqualified, beside the sealed
// marker row Chopmark's apply wrote.
//
// Bugs these catch: recovery that believes a sealed marker without reading the rows (a row
// changed since by someone else reported as Chopmark's write); recovery that takes a missing
// marker as "not applied" while the rows hold the change (a deleted marker row turns a write
// into "not applied", and an approver applies it again); a "not applied" that is never reached
// (the control); a no-op update reported as applied or not applied when the rows cannot tell;
// recovery that writes, or repairs the marker table, while it decides.
//
// Assumptions: A2, A11, A15, A32, A-T1 to A-T3 (ASSUMPTIONS.md, "Fourth round").

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { sleep, waitFor } from '../helpers/chopmark.ts';
import { hexText, markers, oneSealedMark, rowsAsText } from './helpers/inspect.ts';
import { MYSQLBINLOG } from './helpers/mysql-server.ts';
import { assertCannotDecide, assertNoUnqualifiedWroteNothing, OLD_ADVICE } from './helpers/words.ts';
import { changeFiles, PASSPHRASE, restartServe, startMysqlScenario, statuses, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id INT PRIMARY KEY, v VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO t VALUES (1, 'one'), (2, 'two'), (3, 'three'), (4, 'four'), (5, 'five');
`;
// While the owner acts, recovery must not run: a round every ten minutes. Then a round every 300 ms.
const SLOW = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '600000', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200' };
const FAST = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200' };

/** MY-TRUTH-01: the sealed marker is there, the row holds neither image. */
function rowsNotAfter(reason: string): void {
  assertCannotDecide(reason);
  assert.match(reason, /holds this change's marker row, sealed by Chopmark/, reason);
  assert.match(reason, /do not hold the after values saved with its attempt/, reason);
  assert.match(reason, /primary key \["1"\] holds neither/, reason);
  assertNoUnqualifiedWroteNothing(reason);
}
/** MY-TRUTH-02, -05: no marker row, the rows hold the after image. */
function markerMissingRowsAfter(reason: string): void {
  assertCannotDecide(reason);
  assert.match(reason, /rows hold its after values/, reason);
  assert.match(reason, /holds no marker row/, reason);
  // Never what was not seen: that a marker row existed and "is gone (deleted, ...)" (R3-5, MY-TRUTH-05 wording).
  assert.doesNotMatch(reason, /\bis gone\b|\(deleted\b/, reason);
}
/** MY-TRUTH-03: "not applied", saying what recovery saw (R3-5, M5-81). */
function notApplied(reason: string): void {
  assert.match(reason, /^Not applied\. /, reason);
  assert.match(reason, /holds no marker row for this change/, reason);
  assert.match(reason, /values from before the change|before values/, reason);
  assert.doesNotMatch(reason, /Nothing was written/, `R3-5: a "not applied" of recovery's does not say "Nothing was written": ${reason}`);
  assert.doesNotMatch(reason, /did not commit/, `recovery saw the rows and the marker table, not the transaction: ${reason}`);
  assert.ok(!reason.includes(OLD_ADVICE), reason);
}
/** MY-TRUTH-04: the after image is the before image. */
function afterIsBefore(reason: string): void {
  assertCannotDecide(reason);
  assert.match(reason, /holds this change's marker row, sealed by Chopmark/, reason);
  assert.match(reason, /sets every value to what it already was/, reason);
  assert.match(reason, /marker row alone is not proof/, reason);
  assertNoUnqualifiedWroteNothing(reason);
}

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.t'], viaProxy: true, serveEnv: SLOW });
});

after(async () => {
  await s?.stop();
});

/** The marker row of a change, whole (five columns). */
function markerRow(changeId: string) {
  return s.db.rows(`SELECT change_id, digest, approver, applied_at, mac FROM chopmark.applied WHERE change_id = ${hexText(changeId)}`);
}

/**
 * What the binary log holds for a row and a change: each committed transaction that updated row
 * `id` of app.t, in order, as "chopmark" when it also inserted the change's marker (Chopmark's
 * apply) and "other" when it did not; and how many committed transactions inserted the marker.
 */
async function written(id: number, changeId: string): Promise<{ rowWrites: string[]; markerInserts: number }> {
  await s.db.exec('FLUSH BINARY LOGS');
  const files = readdirSync(s.mysql.dataDir).filter((n) => /^binlog\.\d{6}$/.test(n)).sort().map((n) => join(s.mysql.dataDir, n));
  assert.ok(files.length > 0, 'the server keeps a binary log');
  const out = spawnSync(MYSQLBINLOG, ['--no-defaults', '-v', '--base64-output=DECODE-ROWS', ...files], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  assert.equal(out.status, 0, out.stderr);
  const transactions = out.stdout.split('\nBEGIN\n').slice(1).map((t) => t.split('\nCOMMIT')[0]!);
  assert.ok(transactions.length > 0, 'the binary log holds transactions (init wrote the mark)');
  const marker = `### INSERT INTO \`chopmark\`.\`applied\`\n### SET\n###   @1='${changeId}'\n`;
  const row = new RegExp(`### UPDATE \`app\`\\.\`t\`\\n### WHERE\\n###   @1=${id}\\n`);
  return {
    rowWrites: transactions.filter((t) => row.test(t)).map((t) => (t.includes(marker) ? 'chopmark' : 'other')),
    markerInserts: transactions.filter((t) => t.includes(marker)).length,
  };
}

/** Proposes one update of row `id`, approves it with the fault armed, and returns the change once its status is unknown. */
async function lost(id: number, v: string, fault: 'drop-after' | 'drop-before'): Promise<string> {
  const proposal = await s.agent.call('propose', { table: 'app.t', reason: 'Change v.', operations: [{ key: { id: String(id) }, set: { v } }] });
  assert.equal(proposal.status, 'pending');
  const fired = s.proxy!.arm('COMMIT', fault);
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  assert.match(await fired, fault === 'drop-after' ? /^dropped the reply to COMMIT/ : /^dropped before forwarding COMMIT/);
  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(status.status, 'unknown', status.status_reason);
  assert.deepEqual(statuses(status), ['pending', 'approved', 'unknown']);
  // The attempt was saved before COMMIT was sent.
  const record = changeFiles(s.dataDir).find((c) => c.id === proposal.change_id);
  assert.ok(record?.attempt, 'the attempt is on record');
  return proposal.change_id;
}

/** Restarts serve with a short recovery interval and waits for a decision or three rounds. */
async function recover(changeId: string): Promise<any> {
  await restartServe(s, FAST);
  await waitFor('a decision or three recovery rounds', async () => {
    const st = await s.agent.call('status', { change_id: changeId });
    return (st.recovery?.attempts ?? 0) >= 3 || st.status !== 'unknown' ? st : undefined;
  });
  // A little more time, so that a later round that decides wrongly is seen too.
  await sleep(600);
  return s.agent.call('status', { change_id: changeId });
}

test('MY-TRUTH-01: a sealed marker and the attempt on record, but the owner changed the row after the commit: recovery says unknown, never applied, and writes nothing', async () => {
  const mark = await oneSealedMark(s.db);
  const id = await lost(1, 'uno', 'drop-after');
  // The commit happened: the row and the sealed marker are there.
  assert.equal((await rowsAsText(s.db, 'app.t'))[0]!.v, 'uno');
  const marker = await markerRow(id);
  assert.equal(marker.length, 1);
  assert.match(marker[0]![4] ?? '', /^[0-9a-f]{64}$/, 'the marker is sealed');
  // The owner changes the row before recovery decides.
  await s.db.exec("UPDATE app.t SET v = 'owner' WHERE id = 1");
  assert.deepEqual(await written(1, id), { rowWrites: ['chopmark', 'other'], markerInserts: 1 });
  try {
    const status = await recover(id);
    assert.equal(status.status, 'unknown', status.status_reason);
    assert.deepEqual(statuses(status), ['pending', 'approved', 'unknown']);
    assert.ok((status.recovery?.attempts ?? 0) >= 3, JSON.stringify(status.recovery));
    rowsNotAfter(status.status_reason);
    assert.equal(status.receipt?.execution ?? null, null, 'no receipt claims a write');
  } finally {
    await restartServe(s, SLOW);
  }
  assert.deepEqual(await written(1, id), { rowWrites: ['chopmark', 'other'], markerInserts: 1 });
  assert.deepEqual(await markerRow(id), marker, 'the marker is left as it was');
  assert.deepEqual(await oneSealedMark(s.db), mark);
  assert.equal((await rowsAsText(s.db, 'app.t'))[0]!.v, 'owner');
});

test('MY-TRUTH-02: the reply to COMMIT lost, then the owner deletes the marker row; the rows hold the after image: recovery says unknown, never not applied, and writes nothing', async () => {
  const mark = await oneSealedMark(s.db);
  const id = await lost(2, 'dos', 'drop-after');
  assert.equal((await markerRow(id)).length, 1);
  await s.db.exec(`DELETE FROM chopmark.applied WHERE change_id = ${hexText(id)}`);
  assert.deepEqual(await markers(s.db, id), []);
  assert.deepEqual(await written(2, id), { rowWrites: ['chopmark'], markerInserts: 1 });
  try {
    const status = await recover(id);
    assert.equal(status.status, 'unknown', status.status_reason);
    assert.deepEqual(statuses(status), ['pending', 'approved', 'unknown']);
    assert.ok((status.recovery?.attempts ?? 0) >= 3, JSON.stringify(status.recovery));
    markerMissingRowsAfter(status.status_reason);
    assert.equal(status.receipt?.execution ?? null, null, 'no receipt claims a write');
  } finally {
    await restartServe(s, SLOW);
  }
  assert.deepEqual(await written(2, id), { rowWrites: ['chopmark'], markerInserts: 1 });
  assert.deepEqual(await markers(s.db, id), [], 'recovery put no marker back');
  assert.deepEqual(await oneSealedMark(s.db), mark);
  assert.equal((await rowsAsText(s.db, 'app.t'))[1]!.v, 'dos');
});

test('MY-TRUTH-03 (control): COMMIT never reached the server; no marker, the rows hold the before image and the mark is sealed: recovery says not applied, and writes nothing', async () => {
  const mark = await oneSealedMark(s.db);
  const id = await lost(3, 'tres', 'drop-before');
  assert.deepEqual(await written(3, id), { rowWrites: [], markerInserts: 0 });
  try {
    const status = await recover(id);
    assert.equal(status.status, 'not applied', status.status_reason);
    assert.deepEqual(statuses(status), ['pending', 'approved', 'unknown', 'not applied']);
    notApplied(status.status_reason);
  } finally {
    await restartServe(s, SLOW);
  }
  assert.deepEqual(await written(3, id), { rowWrites: [], markerInserts: 0 });
  assert.deepEqual(await markers(s.db, id), []);
  assert.deepEqual(await oneSealedMark(s.db), mark);
  assert.equal((await rowsAsText(s.db, 'app.t'))[2]!.v, 'three');
});

test('MY-TRUTH-04: an update that sets a column to the value it holds, the reply to COMMIT lost: the rows cannot tell, so recovery says unknown, as design 28 says', async () => {
  // Design 28: "anything else, a change whose after image is its before image, or a table whose shape changed, is unknown."
  const mark = await oneSealedMark(s.db);
  const id = await lost(4, 'four', 'drop-after');
  const marker = await markerRow(id);
  assert.equal(marker.length, 1);
  assert.match(marker[0]![4] ?? '', /^[0-9a-f]{64}$/, 'the marker is sealed');
  // MySQL logs no row event for an UPDATE that changes nothing: the commit holds the marker only.
  const before = await written(4, id);
  assert.deepEqual(before, { rowWrites: [], markerInserts: 1 });
  try {
    const status = await recover(id);
    assert.equal(status.status, 'unknown', status.status_reason);
    assert.deepEqual(statuses(status), ['pending', 'approved', 'unknown']);
    assert.ok((status.recovery?.attempts ?? 0) >= 3, JSON.stringify(status.recovery));
    afterIsBefore(status.status_reason);
    assert.equal(status.receipt?.execution ?? null, null, 'no receipt claims a write');
  } finally {
    await restartServe(s, SLOW);
  }
  assert.deepEqual(await written(4, id), before);
  assert.deepEqual(await markerRow(id), marker, 'the marker is left as it was');
  assert.deepEqual(await oneSealedMark(s.db), mark);
  assert.equal((await rowsAsText(s.db, 'app.t'))[3]!.v, 'four');
});

test('MY-TRUTH-05: COMMIT never reached the server, then the owner writes the after value itself; no marker, the rows hold the after image: recovery says unknown, never not applied', async () => {
  const mark = await oneSealedMark(s.db);
  const id = await lost(5, 'cinco', 'drop-before');
  await s.db.exec("UPDATE app.t SET v = 'cinco' WHERE id = 5");
  assert.deepEqual(await written(5, id), { rowWrites: ['other'], markerInserts: 0 });
  try {
    const status = await recover(id);
    assert.equal(status.status, 'unknown', status.status_reason);
    assert.deepEqual(statuses(status), ['pending', 'approved', 'unknown']);
    assert.ok((status.recovery?.attempts ?? 0) >= 3, JSON.stringify(status.recovery));
    markerMissingRowsAfter(status.status_reason);
    assert.equal(status.receipt?.execution ?? null, null, 'no receipt claims a write');
  } finally {
    await restartServe(s, SLOW);
  }
  assert.deepEqual(await written(5, id), { rowWrites: ['other'], markerInserts: 0 });
  assert.deepEqual(await markers(s.db, id), []);
  assert.deepEqual(await oneSealedMark(s.db), mark);
  assert.equal((await rowsAsText(s.db, 'app.t'))[4]!.v, 'cinco');
});
