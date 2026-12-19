// Ruling R4-8, the write side, and ruling B1 of the Addendum (M6-rulings.md; audit M6-13 to M6-16,
// sixth round PD-4, code review R6b-3, R6b-12, R6b-13). Rule for every sentence: true in every
// state that can show it. Each case builds a state the audit or an earlier round built, and
// asserts the facts the sentence must hold and must not claim; words only where a ruling fixes them.
//
//   PD-4  "Chopmark wrote nothing and left that row as it is" is shown only where Chopmark's own
//         transaction is known not to have committed.
//     MY-R4-WORDS-01  a committed change whose marker row lost its seal (attempt on record);
//     MY-R4-WORDS-02  a committed change, sealed marker row, record restored with no attempt;
//   M6-13 "not applied" after a lock wait before the marker row is final: no "approve again"; the
//         page does not head it "Nothing was written"; the agent is told it may propose again.
//     MY-R4-WORDS-03  the table held with LOCK TABLES (audit t1 C6a);
//     MY-R4-WORDS-04  the marker key held by the application (C6c);
//     MY-R4-WORDS-14  the same, and the apply's ROLLBACK never reaches MySQL: no "Chopmark rolled
//                     the transaction back" (code review R6b-12);
//   M6-14 "The reply was lost" only when COMMIT was sent, and the three other untrue clauses.
//     MY-R4-WORDS-05  chopmark.applied held with LOCK TABLES (C6b);
//   M6-15 the growing interval is keyed on the kind of verdict, not on the reason's text; after a
//         restart a change that already said "cannot decide" still says so.
//     MY-R4-WORDS-06  a row the application flips after every round (audit t5 P1);
//     MY-R4-WORDS-07  a restart of serve under a change that said "cannot decide" (t2);
//   M6-16 "Chopmark cannot decide this from the database" only when Chopmark read the marker row
//         and the rows and they do not decide.
//     MY-R4-WORDS-08  MySQL out of reach for recovery (t5 P2);
//     MY-R4-WORDS-09  the marker row locked by another session;
//   B1    a marker row that is not Chopmark's proof, a record from disk with no attempt (the M5-2
//         history of round3-restored, the marker row replaced or changed, not deleted): "not
//         applied" only when the rows hold the before image; the page says what was read.
//     MY-R4-WORDS-10  the seal broken, the row at a third value: unknown;
//     MY-R4-WORDS-11  the row replaced by another record, the row at its after value: unknown;
//     MY-R4-WORDS-12  the seal broken, the row at its before value: not applied, saying what was seen;
//     MY-R4-WORDS-13  the seal broken, the table's shape changed: unknown.
//
// The cases that restore a backup of the data directory run last: a restore takes the records of
// later changes away.
//
// Assumptions: A32, A-R3-13, A-R7-W11 to A-R7-W14 (ASSUMPTIONS.md, "Seventh round").

import assert from 'node:assert/strict';
import { cpSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Browser, connectAgent, sleep, startServer, waitFor } from '../helpers/chopmark.ts';
import { generalLogOf, hexText, markers } from './helpers/inspect.ts';
import { within } from './helpers/narrow.ts';
import { APP_RW, APP_RW_PASSWORD, isMarkerRead, MAKE_APP_RW, pageText, threadsOf } from './helpers/round4-write.ts';
import { changeFiles, PASSPHRASE, restartServe, startMysqlScenario, statuses, WRITER, type MysqlScenario } from './helpers/scenario.ts';
import { assertNoUnqualifiedWroteNothing } from './helpers/words.ts';

const SCHEMA = `
CREATE TABLE t (id INT PRIMARY KEY, v VARCHAR(60) NOT NULL) ENGINE=InnoDB;
INSERT INTO t VALUES (1, 'a'), (2, 'a'), (3, 'a'), (4, 'a'), (5, 'a'), (6, 'a'), (7, 'a'), (8, 'a'), (9, 'a');
CREATE TABLE r (id INT PRIMARY KEY, v VARCHAR(60) NOT NULL) ENGINE=InnoDB;
INSERT INTO r VALUES (1, 'a'), (2, 'a'), (3, 'a'), (4, 'a'), (5, 'a');
`;
const SLOW = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '600000', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200' };
const FAST = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200' };
const PACED = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '1000', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200' };
const CANNOT = 'Chopmark cannot decide this from the database';
const LEFT = 'Chopmark wrote nothing and left that row as it is';
const MARKER_INSERT = /^\s*INSERT\s+INTO\s+`?chopmark`?\.`?applied`?/i;

let s: MysqlScenario;
const backups = new Map<string, { changeId: string; backup: string }>();
let flipped = '';

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, rootFirst: MAKE_APP_RW, tables: ['app.t', 'app.r'], viaProxy: true, serveEnv: SLOW });
  // For the restore cases: each change applied for real, with a backup of the data directory taken
  // while its apply was paused at the marker INSERT (approved, no attempt on record).
  for (const n of [1, 2, 3, 4, 5]) {
    const p = await s.agent.call('propose', { table: 'app.r', reason: 'Change v.', operations: [{ key: { id: String(n) }, set: { v: `after${n}` } }] });
    const paused = s.proxy!.arm(MARKER_INSERT, 'pause');
    const decided = s.browser.decide(p.change_id, 'approve', PASSPHRASE);
    await within(20_000, 'the apply to reach its marker INSERT', paused);
    const record = changeFiles(s.dataDir).find((c) => c.id === p.change_id);
    assert.equal(record?.status, 'approved');
    assert.ok(!record?.attempt, 'no attempt on record at the marker INSERT');
    const backup = join(s.projectDir, `backup-${n}`);
    cpSync(s.dataDir, backup, { recursive: true });
    s.proxy!.release('forward');
    assert.equal((await within(20_000, 'the approve response', decided)).status, 303);
    assert.equal((await s.agent.call('status', { change_id: p.change_id })).status, 'applied');
    backups.set(`r${n}`, { changeId: p.change_id, backup });
  }
});

after(async () => {
  if (s?.proxy?.holding()) s.proxy.release('drop');
  s?.proxy?.retarget(s.mysql.socket);
  await s?.stop();
});

const status = (id: string): Promise<any> => s.agent.call('status', { change_id: id });
const proposeT = async (rows: number[], v: string): Promise<any> =>
  s.agent.call('propose', { table: 'app.t', reason: 'Change v.', operations: rows.map((id) => ({ key: { id: String(id) }, set: { v: `${v}${id}` } })) });

/** A change of app.t whose COMMIT reply is lost (drop-after: it committed) or whose COMMIT never arrives (drop-before). */
async function lost(rows: number[], v: string, fault: 'drop-after' | 'drop-before'): Promise<string> {
  const p = await proposeT(rows, v);
  const fired = s.proxy!.arm('COMMIT', fault);
  assert.equal((await within(20_000, 'the approve response', s.browser.decide(p.change_id, 'approve', PASSPHRASE))).status, 303);
  await within(5000, 'the fault', fired);
  const st = await status(p.change_id);
  assert.equal(st.status, 'unknown', st.status_reason);
  return p.change_id;
}

/** Waits for a decision or `rounds` recovery rounds, then a little more, and returns the status. */
async function decided(id: string, rounds = 3): Promise<any> {
  await waitFor('a decision or recovery rounds', async () => {
    const st = await status(id);
    return (st.recovery?.attempts ?? 0) >= rounds || (st.status !== 'unknown' && st.status !== 'approved') ? st : undefined;
  }, 40_000);
  await sleep(600);
  return status(id);
}

/** Recovery rounds for a change in a slice of the writer's log: connections that read its marker row FOR SHARE. */
async function roundsSince(mark: number, id: string): Promise<number> {
  return [...threadsOf((await generalLogOf(s.db, WRITER)).slice(mark)).values()].filter((own) => own.some((e) => isMarkerRead(e.argument, id))).length;
}

// ---- PD-4 ---------------------------------------------------------------------------------

// Fails when: "Chopmark wrote nothing and left that row as it is" stands for a change Chopmark's own apply committed (its marker row is there, the seal changed since): the sentence is true only of recovery's check (marker.rs judge, (false, true)).
test('MY-R4-WORDS-01 (PD-4): a committed change whose marker row lost its seal: unknown, saying what was seen, and not that "Chopmark wrote nothing"', async () => {
  await restartServe(s, SLOW);
  const id = await lost([1], 'x', 'drop-after');
  assert.equal(await s.db.value('SELECT v FROM app.t WHERE id = 1'), 'x1', 'Chopmark\'s apply committed');
  await s.db.exec(`UPDATE chopmark.applied SET mac = REPEAT('0', 64) WHERE change_id = ${hexText(id)}`);
  await restartServe(s, FAST);
  try {
    const st = await decided(id);
    assert.equal(st.status, 'unknown', st.status_reason);
    assert.match(st.status_reason, /seal/i, `it says what was seen: a row for this change without Chopmark's seal: ${st.status_reason}`);
    assertNoUnqualifiedWroteNothing(st.status_reason);
    assert.ok(!(await pageText(s.browser, id)).includes(`${LEFT}.`), `the page says "${LEFT}" of a change Chopmark's apply committed`);
  } finally {
    await restartServe(s, SLOW);
  }
});

// ---- M6-13 --------------------------------------------------------------------------------

/** What M6-13 asks of a "not applied" reached after a lock wait before the marker row. */
async function finalNotApproveAgain(id: string, row: number): Promise<void> {
  const st = await status(id);
  assert.equal(st.status, 'not applied', `${st.status}: ${st.status_reason}`);
  assert.doesNotMatch(st.status_reason, /approve (it |the change |this change )?again/i, `"not applied" is final; a person cannot approve it again: ${st.status_reason}`);
  assert.match(st.status_reason, /lock/i, `the reason says what stopped it: ${st.status_reason}`);
  assert.match(st.status_reason, /holds no marker row/, st.status_reason);
  assert.doesNotMatch(st.status_reason, /Nothing was written/, st.status_reason);
  assert.match(`${st.next_step}`, /propose/i, `the agent is told it may propose the change again: ${st.next_step}`);
  assert.doesNotMatch(`${st.next_step}`, /approve (it |the change )?again/i, st.next_step);
  assert.doesNotMatch(`${st.next_step}`, /Nothing was written/, `not known beyond this attempt (the sentence says "this attempt committed nothing"): ${st.next_step}`);
  const page = await pageText(s.browser, id);
  assert.doesNotMatch(page, /Not applied\. Nothing was written\./, 'the page heads it "Nothing was written", which the sentence below was written to avoid');
  assert.doesNotMatch(page, /approve (it |the change |this change )?again/i, 'the page tells the person to approve again');
  assert.match(page, /propose/i, 'the page says the agent can propose the change again');
  assert.equal(await s.db.value(`SELECT v FROM app.t WHERE id = ${row}`), 'a');
  assert.deepEqual(await markers(s.db, id), []);
}

// Fails when: the sentence for a lock wait before the marker row tells the person to "approve again" (apply.rs:775-779; no way back from "not applied", model.rs:203), or the page heads it "Not applied. Nothing was written." (detail.rs:1107).
test('MY-R4-WORDS-03 (M6-13): the change\'s table held with LOCK TABLES: "not applied" does not say "approve again", the page does not head it "Nothing was written", and the agent is told it may propose again', async () => {
  await restartServe(s, SLOW);
  const p = await proposeT([2], 'x');
  const holder = await s.mysql.root();
  try {
    await holder.exec('LOCK TABLES app.t WRITE');
    assert.equal((await within(40_000, 'the approve response', s.browser.decide(p.change_id, 'approve', PASSPHRASE))).status, 303);
  } finally {
    await holder.exec('UNLOCK TABLES').catch(() => {});
    await holder.end();
  }
  await finalNotApproveAgain(p.change_id, 2);
});

// Fails when: as MY-R4-WORDS-03, for a lock wait at the marker INSERT itself.
test('MY-R4-WORDS-04 (M6-13): the change\'s marker key held by the application: the same', async () => {
  const p = await proposeT([3], 'x');
  const app = await s.mysql.connect({ user: APP_RW, password: APP_RW_PASSWORD, database: 'app', multipleStatements: true });
  try {
    await app.exec('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await app.exec('START TRANSACTION');
    // The change id as a plain literal (a UUID): the read uses the primary key and locks only the gap where the marker row would go.
    assert.match(p.change_id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(await app.rows(`SELECT change_id FROM chopmark.applied WHERE change_id = '${p.change_id}' FOR UPDATE`), []);
    assert.equal((await within(40_000, 'the approve response', s.browser.decide(p.change_id, 'approve', PASSPHRASE))).status, 303);
  } finally {
    await app.exec('ROLLBACK').catch(() => {});
    await app.end();
  }
  await finalNotApproveAgain(p.change_id, 3);
});

// Fails when: the sentence says "Chopmark rolled the transaction back" on the branch where its ROLLBACK got no certain answer (apply.rs:734-749: the connection is destroyed and a KILL tried); here the ROLLBACK never reached MySQL (code review R6b-12).
test('MY-R4-WORDS-14 (R6b-12): a lock wait before the marker row, and the apply\'s ROLLBACK never reaches MySQL: the sentence does not say that Chopmark rolled the transaction back', async () => {
  const p = await proposeT([9], 'x');
  const app = await s.mysql.connect({ user: APP_RW, password: APP_RW_PASSWORD, database: 'app', multipleStatements: true });
  try {
    await app.exec('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await app.exec('START TRANSACTION');
    assert.deepEqual(await app.rows(`SELECT change_id FROM chopmark.applied WHERE change_id = '${p.change_id}' FOR UPDATE`), []);
    // The apply's ROLLBACK, if it sends one, is dropped at the proxy with its connection. (A build that
    // sends none has not rolled the transaction back either: the sentence must not say so in both.)
    const dropped = s.proxy!.arm('ROLLBACK', 'drop-before');
    dropped.catch(() => {});
    assert.equal((await within(40_000, 'the approve response', s.browser.decide(p.change_id, 'approve', PASSPHRASE))).status, 303);
  } finally {
    s.proxy!.disarm();
    await app.exec('ROLLBACK').catch(() => {});
    await app.end();
  }
  const st = await waitFor('a verdict', async () => {
    const x = await status(p.change_id);
    return x.status !== 'unknown' && x.status !== 'approved' ? x : undefined;
  }, 30_000);
  assert.equal(st.status, 'not applied', st.status_reason);
  assert.doesNotMatch(st.status_reason, /Chopmark rolled the transaction back/, `its ROLLBACK never reached MySQL (the proxy dropped it): ${st.status_reason}`);
  assert.doesNotMatch(st.status_reason, /approve (it |the change |this change )?again/i, st.status_reason);
  assert.doesNotMatch(await pageText(s.browser, p.change_id), /Chopmark rolled the transaction back/);
  assert.equal(await s.db.value('SELECT v FROM app.t WHERE id = 9'), 'a');
  assert.deepEqual(await markers(s.db, p.change_id), []);
});

// ---- M6-14 --------------------------------------------------------------------------------

// Fails when: a change whose apply never sent COMMIT is told "The reply was lost" (service.rs:609), "another apply of this change may hold it" (apply.rs:702, impossible under the named lock), that LOCK TABLES is "ALTER TABLE, DROP or RENAME" (apply.rs:843), or that "the database did not answer" (detail.rs:1127).
test('MY-R4-WORDS-05 (M6-14): chopmark.applied held with LOCK TABLES during an apply: none of the four untrue clauses, on the page or to the agent; then "not applied" without "The reply was lost"', async () => {
  await restartServe(s, FAST);
  const p = await proposeT([4], 'x');
  const holder = await s.mysql.root();
  const said: string[] = [];
  const pages: string[] = [];
  try {
    await holder.exec('LOCK TABLES chopmark.applied WRITE');
    assert.equal((await within(40_000, 'the approve response', s.browser.decide(p.change_id, 'approve', PASSPHRASE))).status, 303);
    const until = Date.now() + 2500;
    while (Date.now() < until) {
      const st = await status(p.change_id);
      assert.equal(st.status, 'unknown', `while chopmark.applied is locked: ${st.status}: ${st.status_reason}`);
      said.push(`${st.status_reason} ${st.next_step}`);
      pages.push(await pageText(s.browser, p.change_id));
      await sleep(250);
    }
  } finally {
    await holder.exec('UNLOCK TABLES').catch(() => {});
    await holder.end();
  }
  const end = await waitFor('recovery to decide', async () => {
    const st = await status(p.change_id);
    return st.status !== 'unknown' ? st : undefined;
  }, 40_000);
  said.push(`${end.status_reason} ${end.next_step}`);
  pages.push(await pageText(s.browser, p.change_id));
  for (const text of [...said, ...pages]) {
    assert.doesNotMatch(text, /The reply was lost|reply to COMMIT was lost/i, `no COMMIT was sent, so no reply was lost: ${text.slice(0, 700)}`);
    assert.doesNotMatch(text, /another apply of this change may hold it/, `not possible while this apply holds the change's named lock: ${text.slice(0, 700)}`);
    assert.doesNotMatch(text, /The database did not answer/, `the database answered (a lock wait): ${text.slice(0, 700)}`);
    if (/ALTER TABLE, DROP or RENAME/.test(text)) assert.match(text, /LOCK TABLES/, `the table was held by LOCK TABLES, which the sentence does not name among the holders: ${text.slice(0, 700)}`);
    assert.ok(!text.includes(CANNOT), `said only when Chopmark read the marker row and the rows (M6-16): ${text.slice(0, 700)}`);
  }
  assert.equal(end.status, 'not applied', end.status_reason);
  assert.equal(await s.db.value('SELECT v FROM app.t WHERE id = 4'), 'a');
  assert.deepEqual(await markers(s.db, p.change_id), []);
});

// ---- M6-15 --------------------------------------------------------------------------------

// Fails when: the three-times rule compares the reason's text (engine.rs:229-243): a change whose rows the application keeps writing is retried at the base interval for ever and is said to settle by itself (audit: 25 rounds in 25 s, never "cannot decide").
test('MY-R4-WORDS-06 (M6-15): an unknown change whose reason\'s text changes every round (the application flips a row): the interval still grows and "cannot decide" is reached', async () => {
  await restartServe(s, SLOW);
  const id = await lost([5, 6], 'x', 'drop-after');
  flipped = id;
  const app = await s.mysql.connect({ user: APP_RW, password: APP_RW_PASSWORD, database: 'app' });
  try {
    await app.exec("UPDATE app.t SET v = 'other' WHERE id = 5");
    const mark = (await generalLogOf(s.db, WRITER)).length;
    await restartServe(s, PACED);
    const reasons = new Set<string>();
    let last = (await status(id)).recovery?.attempts ?? 0;
    let flips = 0;
    let cannot = false;
    const until = Date.now() + 22_000;
    while (Date.now() < until) {
      const st = await status(id);
      assert.equal(st.status, 'unknown', st.status_reason);
      cannot ||= JSON.stringify(st).includes(CANNOT);
      const attempts = st.recovery?.attempts ?? 0;
      if (attempts !== last) {
        last = attempts;
        reasons.add(/\(([^()]*(?:\([^()]*\)[^()]*)*)\)\. The rows may have been changed/.exec(`${st.status_reason}`)?.[1] ?? `${st.status_reason}`.slice(0, 200));
        flips++;
        await app.exec(`UPDATE app.t SET v = '${flips % 2 ? 'a' : 'other'}' WHERE id = 5`);
      }
      await sleep(40);
    }
    const rounds = await roundsSince(mark, id);
    assert.ok(rounds >= 4, `recovery kept trying: ${rounds} rounds`);
    assert.ok(flips >= 3, `the application changed the row after each round (${flips} times), so what recovery found differed from round to round: ${[...reasons].join(' / ')}`);
    assert.ok(rounds <= 12, `the interval did not grow while the reason's text changed (${reasons.size} different texts): ${rounds} rounds in 22 s at a 1 s base (a fixed interval gives about 22; doubling after three, about 6)`);
    assert.ok(cannot, `after three rounds with the same kind of verdict the change says "${CANNOT}"; it never did in 22 s`);
    const st = await status(id);
    assert.doesNotMatch(JSON.stringify(st), /status will settle it/i, `the agent is told status will settle a change that never settles: ${st.next_step}`);
    assert.doesNotMatch(await pageText(s.browser, id), /There is nothing to do/, 'the page says there is nothing to do');
  } finally {
    await app.end();
  }
});

// Fails when: the count lives only in memory (engine.rs:189-193): after a restart the page and the agent again say the change will settle by itself, for two rounds.
test('MY-R4-WORDS-07 (M6-15): a restart of serve under a change that said "cannot decide": it still says so from the first moment, and never that status will settle it', async () => {
  assert.ok(flipped, 'the change of MY-R4-WORDS-06');
  // The rows rest now (row 5 holds neither image): the same verdict every round.
  await restartServe(s, PACED);
  await waitFor(`the change to say "${CANNOT}"`, async () => JSON.stringify(await status(flipped)).includes(CANNOT), 40_000, 200);
  await restartServe(s, PACED);
  const wrong: string[] = [];
  const until = Date.now() + 6000;
  let polls = 0;
  while (Date.now() < until) {
    const st = await status(flipped);
    const text = JSON.stringify(st);
    const page = await pageText(s.browser, flipped);
    polls++;
    if (!text.includes(CANNOT)) wrong.push(`+${6000 - (until - Date.now())} ms the agent is not told "${CANNOT}": ${st.status_reason} / ${st.next_step}`);
    if (/status will settle it/i.test(text)) wrong.push(`the agent is told status will settle it: ${st.next_step}`);
    if (/There is nothing to do|marks this change Applied or Not applied/.test(page)) wrong.push('the page says there is nothing to do');
    if (!page.includes(CANNOT)) wrong.push(`the page does not say "${CANNOT}"`);
    await sleep(100);
  }
  assert.ok(polls >= 10);
  assert.deepEqual([...new Set(wrong.map((w) => w.replace(/^\+\d+ ms /, '')))].slice(0, 4), [], `after the restart, in ${polls} looks over 6 s (${wrong.length} wrong things seen)`);
});

// ---- M6-16 --------------------------------------------------------------------------------

/** Watches a change for `ms`: every text the agent and the page were given. */
async function watch(id: string, ms: number): Promise<{ agent: string[]; pages: string[]; last: any }> {
  const agent: string[] = [];
  const pages: string[] = [];
  let last: any = null;
  const until = Date.now() + ms;
  while (Date.now() < until) {
    last = await status(id);
    agent.push(JSON.stringify(last));
    pages.push(await pageText(s.browser, id));
    await sleep(200);
  }
  return { agent, pages, last };
}

function neverCannotDecide(seen: { agent: string[]; pages: string[] }, why: string): void {
  const a = seen.agent.find((x) => x.includes(CANNOT));
  assert.equal(a, undefined, `the agent is told "${CANNOT}" ${why}: ${a?.slice(0, 600)}`);
  const p = seen.pages.find((x) => x.includes(CANNOT) || /asked \S+ the same thing|found the same answer/.test(x));
  assert.equal(p === undefined, true, `the page says Chopmark asked the database and found the same answer ${why}`);
}

// Fails when: three rounds of "could not connect" count as three judgements (engine.rs:229-243): "Chopmark cannot decide this from the database ... A person must look", and the page says Chopmark asked the database the same thing several times; it never reached it.
test('MY-R4-WORDS-08 (M6-16): MySQL out of reach for recovery for more than three rounds: never "cannot decide"; it says it could not reach the database and keeps trying; once back, the change settles', async () => {
  await restartServe(s, FAST);
  const p = await proposeT([7], 'x');
  const nowhere = join(s.mysql.dir, 'nowhere.sock');
  // The COMMIT is held; from that moment new connections of Chopmark's go nowhere; the COMMIT is then dropped.
  const fired = s.proxy!.arm('COMMIT', 'hold').then(() => s.proxy!.retarget(nowhere));
  try {
    const response = s.browser.decide(p.change_id, 'approve', PASSPHRASE);
    await within(20_000, 'the COMMIT to be held', fired);
    s.proxy!.release('drop');
    assert.equal((await within(30_000, 'the approve response', response)).status, 303);
    const seen = await watch(p.change_id, 5000);
    assert.equal(seen.last.status, 'unknown', seen.last.status_reason);
    assert.ok((seen.last.recovery?.attempts ?? 0) >= 3 || seen.agent.length > 0, 'recovery tried');
    neverCannotDecide(seen, 'when Chopmark could not connect to MySQL at all');
    assert.match(seen.last.status_reason, /could not (connect|reach)|cannot (connect|reach)/i, `it says it could not reach the database: ${seen.last.status_reason}`);
    assert.match(`${seen.last.status_reason} ${seen.last.next_step}`, /(try|tries|trying|look|looks|looking) again|keeps? (on )?(trying|looking)/i, `and that it keeps trying: ${seen.last.status_reason} / ${seen.last.next_step}`);
  } finally {
    s.proxy!.retarget(s.mysql.socket);
    if (s.proxy!.holding()) s.proxy!.release('drop');
  }
  const end = await waitFor('the change to settle once MySQL is back', async () => {
    const st = await status(p.change_id);
    return st.status !== 'unknown' ? st : undefined;
  }, 60_000, 200);
  assert.equal(end.status, 'not applied', end.status_reason);
  assert.equal(await s.db.value('SELECT v FROM app.t WHERE id = 7'), 'a');
});

// Fails when: rounds that met a lock (the marker row held by another session) count as judgements: "cannot decide ... A person must look" for a state that passes by itself.
test('MY-R4-WORDS-09 (M6-16): the change\'s marker row locked by another session for more than three rounds: never "cannot decide"; it says what it waits for; once the row is free, the change settles', async () => {
  await restartServe(s, FAST);
  const p = await proposeT([8], 'x');
  const other = await s.mysql.root();
  try {
    await other.exec('START TRANSACTION');
    await other.exec(`INSERT INTO chopmark.applied (change_id, digest, approver, applied_at, mac) VALUES (${hexText(p.change_id)}, ${hexText(p.digest)}, 'another session', UTC_TIMESTAMP(6), NULL)`);
    assert.equal((await within(40_000, 'the approve response', s.browser.decide(p.change_id, 'approve', PASSPHRASE))).status, 303);
    const seen = await watch(p.change_id, 5000);
    assert.equal(seen.last.status, 'unknown', seen.last.status_reason);
    neverCannotDecide(seen, 'when it could not read the marker row (another session holds it)');
    assert.match(seen.last.status_reason, /lock/i, `it says what it waits for: ${seen.last.status_reason}`);
  } finally {
    await other.exec('ROLLBACK').catch(() => {});
    await other.end();
  }
  const end = await waitFor('the change to settle once the row is free', async () => {
    const st = await status(p.change_id);
    return st.status !== 'unknown' ? st : undefined;
  }, 60_000, 200);
  assert.equal(end.status, 'not applied', end.status_reason);
  assert.equal(await s.db.value('SELECT v FROM app.t WHERE id = 8'), 'a');
  assert.deepEqual(await markers(s.db, p.change_id), []);
});

// ---- the restore cases (last) ---------------------------------------------------------------

/** Stops serve, restores a backup of the data directory, runs `damage` as root, starts serve with a short recovery interval. */
async function restore(name: string, damage: string): Promise<string> {
  const c = backups.get(name)!;
  await s.agent.close().catch(() => {});
  await s.server.stop();
  rmSync(s.dataDir, { recursive: true, force: true });
  cpSync(c.backup, s.dataDir, { recursive: true });
  if (damage) await s.db.exec(damage);
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port, env: FAST });
  s.agent = await connectAgent(s.server.base, s.token);
  s.browser = await Browser.unlocked(s.port, PASSPHRASE);
  const record = changeFiles(s.dataDir).find((x) => x.id === c.changeId);
  assert.ok(record && !record.attempt, 'the restored record shows no attempt');
  return c.changeId;
}

const breakSeal = (id: string) => `UPDATE chopmark.applied SET mac = REPEAT('0', 64) WHERE change_id = ${hexText(id)};`;
const rowR = (n: number) => s.db.value(`SELECT v FROM app.r WHERE id = ${n}`);

/** B1: the page says what was read: there is a marker row, and it does not carry Chopmark's seal. */
function pageSaysMarkerWithoutSeal(page: string): void {
  assert.doesNotMatch(page, /found no marker row|holds no marker row/, 'the page says there is no marker row; there is one');
  assert.match(page, /marker row|row for this change/i, 'the page says chopmark.applied holds a row for this change');
  assert.match(page, /seal/i, 'the page says the row does not carry Chopmark\'s seal');
}

// Fails when: "Chopmark wrote nothing and left that row as it is" stands beside a sealed marker row that Chopmark's own apply wrote (the record was restored from before its attempt was saved; marker.rs judge, (true, false)).
test('MY-R4-WORDS-02 (PD-4): a committed change, its sealed marker row there, the record restored with no attempt: unknown, and not "Chopmark wrote nothing"', async () => {
  const id = await restore('r1', '');
  const st = await decided(id);
  assert.equal(st.status, 'unknown', st.status_reason);
  assert.match(st.status_reason, /carries Chopmark's seal/, st.status_reason);
  assertNoUnqualifiedWroteNothing(st.status_reason);
  assert.ok(!(await pageText(s.browser, id)).includes(`${LEFT}.`), `the page says "${LEFT}" of a change Chopmark's apply committed`);
  assert.equal(await rowR(1), 'after1');
});

// Fails when: R3-3 holds only for a missing marker row (marker.rs:406: `confirm` does not know the caller): a marker row that is not Chopmark's proof, no attempt on record, the rows at other values: "not applied ... Nothing was written" for a change that committed.
test('MY-R4-WORDS-10 (B1): restored record with no attempt; the marker row\'s seal broken, the row changed to a third value: unknown, never "not applied"; the page says there is a marker row without Chopmark\'s seal', async () => {
  const id = await restore('r2', `${breakSeal(backups.get('r2')!.changeId)} UPDATE app.r SET v = 'third' WHERE id = 2;`);
  const st = await decided(id);
  assert.notEqual(st.status, 'not applied', `a committed change reported not applied: ${st.status_reason}`);
  assert.equal(st.status, 'unknown', st.status_reason);
  assert.doesNotMatch(st.status_reason, /Nothing was written|never tried/, st.status_reason);
  assertNoUnqualifiedWroteNothing(st.status_reason);
  const page = await pageText(s.browser, id);
  pageSaysMarkerWithoutSeal(page);
  assert.doesNotMatch(page, /rows as they were before/, 'the page says the rows are as they were before; the row holds a third value');
  assert.equal(await rowR(2), 'third', 'recovery wrote nothing');
  assert.equal((await markers(s.db, id)).length, 1, 'the marker row is left as it is');
});

// Fails when: a marker row replaced by another record (another digest, no seal), with the rows at the after image, is taken as "not applied", or the sentence says "Chopmark wrote nothing" of a change Chopmark's apply committed.
test('MY-R4-WORDS-11 (B1): restored record with no attempt; the marker row replaced by a row that is not Chopmark\'s, the row at its after value: unknown', async () => {
  const cid = backups.get('r3')!.changeId;
  const id = await restore('r3', `DELETE FROM chopmark.applied WHERE change_id = ${hexText(cid)}; INSERT INTO chopmark.applied (change_id, digest, approver, applied_at, mac) VALUES (${hexText(cid)}, REPEAT('f', 64), 'someone else', UTC_TIMESTAMP(6), NULL);`);
  const st = await decided(id);
  assert.notEqual(st.status, 'not applied', st.status_reason);
  assert.equal(st.status, 'unknown', st.status_reason);
  assert.doesNotMatch(st.status_reason, /Nothing was written|never tried/, st.status_reason);
  assertNoUnqualifiedWroteNothing(st.status_reason);
  assert.doesNotMatch(await pageText(s.browser, id), /found no marker row|holds no marker row/, 'the page says there is no marker row; there is one');
  assert.equal(await rowR(3), 'after3');
});

// Fails when: the true "not applied" of this state is said with what was not seen: "Chopmark never tried to apply this change before" (it did: the change is unknown because an apply was tried), "Nothing was written", and a page that says "no marker row" (words.rs:167-171 keys the page text on the service's prefix).
test('MY-R4-WORDS-12 (B1): restored record with no attempt; the seal broken, the row put back to its before value: not applied, saying what was seen (a marker row without Chopmark\'s seal, the rows at their before values)', async () => {
  const id = await restore('r4', `${breakSeal(backups.get('r4')!.changeId)} UPDATE app.r SET v = 'a' WHERE id = 4;`);
  const st = await decided(id);
  assert.equal(st.status, 'not applied', st.status_reason);
  assert.deepEqual(statuses(st), ['pending', 'approved', 'unknown', 'not applied']);
  assert.doesNotMatch(st.status_reason, /Nothing was written/, `a "not applied" read from the database says what was seen (R3-5, B1): ${st.status_reason}`);
  assert.doesNotMatch(st.status_reason, /never tried/, `the record shows no attempt; that is not "never tried" (the change was approved and an apply began): ${st.status_reason}`);
  assert.match(st.status_reason, /seal/i, `there is a marker row without Chopmark's seal: ${st.status_reason}`);
  assert.match(st.status_reason, /before/i, `the rows hold their values from before the change: ${st.status_reason}`);
  assert.doesNotMatch(st.status_reason, /holds no marker row/, st.status_reason);
  const page = await pageText(s.browser, id);
  pageSaysMarkerWithoutSeal(page);
  assert.doesNotMatch(page, /Nothing was written/, 'the page says Nothing was written');
  assert.equal(await rowR(4), 'a');
  assert.equal((await markers(s.db, id)).length, 1, 'the marker row is left as it is');
});

// Fails when: rows that cannot be compared (the table's shape changed) beside a marker row that is not proof count as "not applied" (marker.rs not_shown(weak = true)).
test('MY-R4-WORDS-13 (B1): restored record with no attempt; the seal broken, a column added to the table: unknown', async () => {
  const id = await restore('r5', `${breakSeal(backups.get('r5')!.changeId)} ALTER TABLE app.r ADD COLUMN extra INT NULL;`);
  try {
    const st = await decided(id);
    assert.notEqual(st.status, 'not applied', st.status_reason);
    assert.equal(st.status, 'unknown', st.status_reason);
    assert.doesNotMatch(st.status_reason, /Nothing was written|never tried/, st.status_reason);
    assert.equal(await rowR(5), 'after5');
  } finally {
    await s.db.exec('ALTER TABLE app.r DROP COLUMN extra');
  }
});
