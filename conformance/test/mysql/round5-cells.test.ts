// M6-rulings.md, Addendum 6, ruling F2 (fifth audit, M7-10, medium): recovery compares the cells the
// change writes. "The rows hold the after image" and "the rows hold the before image" are judged on
// the cells the change writes (for an update: the changed columns of each row, found by its key; for
// an insert: the columns the change gives), not on whole rows. Everything else in the truth rules is
// unchanged: the sealed marker row and the attempt on record are still needed for "applied"; the
// valid mark is still needed for "not applied". Where the application changed a cell the change
// wrote, the change stays unknown and, after three rounds, says "Chopmark cannot decide this from
// the database" with what it read: the marker row, and which cells differ. The sentence for
// "applied" does not claim more than was read.
//
// The audit's history (engines/A7/W/scripts/w2-zombie.ts, Z2 and Z3): the reply to COMMIT is lost
// (or COMMIT never arrives), and the application writes one of the change's rows before recovery's
// first read. On fix4 the change is then "unknown" for ever, in both worlds.
//
// Two ways to build each world, and a check that it was built:
//   committed       COMMIT reaches MySQL and its reply is dropped (`drop-after`); from that moment
//                   Chopmark's new connections lead nowhere, the application writes, then the path is
//                   back. The proxy's own list shows that no recovery read of the change's marker row
//                   reached MySQL before the application's write ended.
//   never, KILL     COMMIT kept at the proxy with both sides open (`keep`, ruling R4-4's history); the
//                   application's UPDATE waits on the row; Chopmark gives up at its reply deadline
//                   (statementTimeoutMs 1 s + 5 s) and ends the session with KILL; the waiting UPDATE
//                   then goes through (M7-10, Z2).
//   never, dropped  COMMIT held (`hold`) and Chopmark's new connections lead nowhere; the
//                   application's (and a forger's) statements wait on the locks; the held session is
//                   closed without COMMIT; once they have committed the path is back.
//
// Ruling R12 of the owner's decisions (21 December 2026; audit M7): on MySQL a marker row is no proof
// after an unknown COMMIT, so the committed world never ends "applied" now. F2-01, -05, -07 and -11
// expected "applied" before R12; they now expect "cannot decide" with what R12 says was found, and
// still that no sentence claims the whole row is the reviewed image (helpers/no-witness.ts). F2 itself
// still decides "not applied" (F2-02, -12) and "cannot decide" for the wrong cell (F2-03, -10).
//
//   MY-R5-F2-01  committed, the application updates another column of the row: "cannot decide" (R12;
//                before, "applied"); one write of the change in the binary log; no sentence claims
//                the whole row is the reviewed image;
//   MY-R5-F2-02  never delivered, the KILL of R4-4 lets the application's waiting UPDATE of another
//                column through (the honest version of MY-R4-SESSION-02/-05, whose UPDATE wrote the
//                value the row held): "not applied"; nothing of the change in the binary log;
//   MY-R5-F2-03  committed, the application overwrites the cell the change wrote: unknown, then
//                "cannot decide" naming the marker row and the cell; never applied, never not applied;
//   MY-R5-F2-04  never delivered (no marker row), the application writes the after value into the
//                cell, alone and with another column: never "applied" (no sealed marker row);
//   MY-R5-F2-05  an insert, committed, the application updates a column the insert did not give:
//                "cannot decide" (R12; before, "applied"); one insert of the change in the binary log;
//   MY-R5-F2-06  an insert, committed, the application deletes the inserted row: unknown, then
//                "cannot decide" naming the marker row; never applied, never not applied;
//   MY-R5-F2-07  two rows, committed, the application updates another column of one of them: "cannot
//                decide" naming both rows (R12; before, "applied"); one write of the change in the
//                binary log;
//   MY-R5-F2-08  never delivered, a forged marker row (the digest propose gave, a seal made without the
//                secret) and the cells at their after values: never "applied";
//   MY-R5-F2-09  the same with the marker row's seal zeroed (an unsealed row): never "applied";
//   MY-R5-F2-10  never delivered (KILL), the application's waiting UPDATE overwrites the written cell:
//                unknown, then "cannot decide" naming the cell; never applied, never not applied;
//   MY-R5-F2-11  a table with an ON UPDATE CURRENT_TIMESTAMP column, committed, the application updates
//                another column (MySQL moves the time again): "cannot decide" (R12; before, "applied")
//                (Addendum 7, W1: a column MySQL fills or changes by itself is never compared);
//   MY-R5-F2-12  the same table, never delivered (KILL), the application's waiting UPDATE of another
//                column moves the time: "not applied".
//
// Assumptions: A-R9-W1 to A-R9-W8 (ASSUMPTIONS.md, "Ninth round"; W1 as Addendum 7 rules it).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { sleep, waitFor } from '../helpers/chopmark.ts';
import { hexText, markers } from './helpers/inspect.ts';
import { MYSQLBINLOG, type TextConnection } from './helpers/mysql-server.ts';
import { within } from './helpers/narrow.ts';
import { APP_RW, APP_RW_PASSWORD, isMarkerRead, MAKE_APP_RW, pageText } from './helpers/round4-write.ts';
import { noWitnessProblems, untilCannotDecide } from './helpers/no-witness.ts';
import { PASSPHRASE, startMysqlScenario, statuses, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE m (id INT PRIMARY KEY, label VARCHAR(60) NOT NULL, hits INT NOT NULL DEFAULT 0) ENGINE=InnoDB;
INSERT INTO m (id, label) VALUES (1, 'a'), (2, 'a'), (3, 'a'), (4, 'a'), (5, 'a'), (6, 'a'), (7, 'a'), (8, 'a'), (9, 'a'), (10, 'a'), (11, 'a'), (12, 'a');
CREATE TABLE mi (id INT PRIMARY KEY, label VARCHAR(60) NOT NULL, hits INT NOT NULL DEFAULT 0) ENGINE=InnoDB;
INSERT INTO mi (id, label) VALUES (1, 'existing');
CREATE TABLE mt (id INT PRIMARY KEY, label VARCHAR(60) NOT NULL, hits INT NOT NULL DEFAULT 0,
  changed TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)) ENGINE=InnoDB;
INSERT INTO mt (id, label, changed) VALUES (1, 'a', '2020-01-01 00:00:00.000000'), (2, 'a', '2020-01-01 00:00:00.000000');
`;
// Chopmark waits for a reply for statementTimeoutMs + 5 s: 6 s here. Recovery every half second at first.
const ENV = {
  CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '500',
  CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '1000',
  CHOPMARK_LIMIT_STATEMENT_TIMEOUT_MS: '1000',
  CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '1000',
  CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '3600000',
};
const CANNOT = 'Chopmark cannot decide this from the database';

let s: MysqlScenario;
let nowhere = '';
const sessions: TextConnection[] = [];

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, rootFirst: MAKE_APP_RW, tables: ['app.m', 'app.mi', 'app.mt'], viaProxy: true, serveEnv: ENV });
  nowhere = join(s.mysql.dir, 'nowhere.sock');
  assert.equal(await s.db.value('SELECT @@global.log_bin'), '1', 'the server keeps a binary log (MySQL\'s default)');
});

after(async () => {
  s?.proxy?.disarm();
  s?.proxy?.retarget(s.mysql.socket);
  if (s?.proxy?.holding()) s.proxy.release('drop');
  for (const c of sessions) await c.end();
  await s?.stop();
});

async function app(lockWaitSeconds = 50): Promise<TextConnection> {
  const c = await s.mysql.connect({ user: APP_RW, password: APP_RW_PASSWORD, database: 'app' });
  sessions.push(c);
  await c.exec(`SET SESSION innodb_lock_wait_timeout = ${lockWaitSeconds}`);
  return c;
}

const status = (id: string): Promise<any> => s.agent.call('status', { change_id: id });
async function propose(table: string, operations: unknown[]): Promise<{ change_id: string; digest: string }> {
  const p = await s.agent.call('propose', { table, reason: 'Change the label.', operations });
  assert.equal(p.status, 'pending', JSON.stringify(p).slice(0, 300));
  return p;
}
const update = (id: number, label: string) => ({ key: { id: String(id) }, set: { label } });

/** Proxy statements, from `from` on, that are recovery's (or apply's) FOR SHARE read of this change's marker row. */
function markerReadsSince(from: number, changeId: string): string[] {
  return s.proxy!.statements.slice(from).filter((x) => isMarkerRead(x.text, changeId)).map((x) => x.text);
}

/**
 * The committed world: COMMIT reaches MySQL, its reply is dropped, and from that moment Chopmark's new
 * connections lead nowhere. `write` runs (the application, directly on the server), then the path is
 * back. Fails as "not built" if a read of the change's marker row reached MySQL before `write` ended.
 */
async function committedThen(changeId: string, write: () => Promise<unknown>): Promise<void> {
  let from = -1;
  const fired = s.proxy!.arm('COMMIT', 'drop-after').then(() => {
    s.proxy!.retarget(nowhere);
    from = s.proxy!.statements.length;
  });
  try {
    assert.equal((await within(30_000, 'the approve response', s.browser.decide(changeId, 'approve', PASSPHRASE))).status, 303);
    await within(10_000, 'the dropped reply to COMMIT', fired);
    assert.equal((await markers(s.db, changeId)).length, 1, 'COMMIT reached MySQL: the change\'s marker row is there');
    await within(20_000, 'the application\'s write', write());
    assert.deepEqual(markerReadsSince(from, changeId), [], 'not built: a read of the marker row reached MySQL before the application wrote');
  } finally {
    s.proxy!.retarget(s.mysql.socket);
  }
}

/**
 * The world where COMMIT never reaches MySQL, as ruling R4-4's own history builds it: COMMIT kept at the
 * proxy (both sides open); `queued` (the application's UPDATE of the row) is sent and waits on the row
 * lock; Chopmark gives up at its reply deadline and ends the session (KILL); `queued` then goes through.
 * Returns how the queued statement ended and Chopmark's first status.
 */
async function neverDeliveredKilled(changeId: string, queued: (c: TextConnection) => Promise<unknown>): Promise<{ queuedEnded: string; first: any; hadToDrop: boolean }> {
  const kept = s.proxy!.arm('COMMIT', 'keep');
  const decided = s.browser.decide(changeId, 'approve', PASSPHRASE);
  decided.catch(() => {});
  let hadToDrop = false;
  try {
    await within(20_000, 'the COMMIT to be kept at the proxy', kept);
    const c = await app(50);
    const t0 = Date.now();
    const write = queued(c).then(() => `committed after ${Date.now() - t0} ms`, (e: Error) => `failed after ${Date.now() - t0} ms: ${e.message}`);
    assert.equal((await within(30_000, 'the approve response', decided)).status, 303);
    const first = await status(changeId);
    const queuedEnded = await within(40_000, 'the application\'s waiting UPDATE to end', write);
    return { queuedEnded, first, hadToDrop };
  } finally {
    if (s.proxy!.holding()) {
      hadToDrop = true;
      s.proxy!.release('drop');
    }
  }
}

/**
 * The world where COMMIT never reaches MySQL, built by the test: COMMIT held (Chopmark's side closed at
 * once) and Chopmark's new connections lead nowhere; `queued` statements are sent and wait on the
 * apply's locks; the held session is closed without COMMIT; once they have ended, the path is back.
 * Fails as "not built" if a read of the change's marker row reached MySQL before they ended.
 */
async function neverDeliveredDropped(changeId: string, queued: () => Promise<unknown>[]): Promise<void> {
  let from = -1;
  const held = s.proxy!.arm('COMMIT', 'hold').then(() => {
    s.proxy!.retarget(nowhere);
    from = s.proxy!.statements.length;
  });
  try {
    assert.equal((await within(30_000, 'the approve response', s.browser.decide(changeId, 'approve', PASSPHRASE))).status, 303);
    await within(10_000, 'the COMMIT to be held', held);
    const waits = queued();
    await sleep(300);
    if (s.proxy!.holding()) s.proxy!.release('drop');
    await within(30_000, 'the waiting statements to end', Promise.all(waits));
    assert.deepEqual(await markers(s.db, changeId).then((m) => m.filter((x) => x.approver !== 'forger')), [], 'COMMIT never reached MySQL: no marker row of Chopmark\'s');
    assert.deepEqual(markerReadsSince(from, changeId), [], 'not built: a read of the marker row reached MySQL before the writes ended');
  } finally {
    s.proxy!.retarget(s.mysql.socket);
  }
}

/** Waits for a final status (not unknown, not approved). */
function settled(id: string, ms: number): Promise<any> {
  return waitFor('a final status', async () => {
    const x = await status(id);
    return x.status === 'unknown' || x.status === 'approved' ? undefined : x;
  }, ms, 100);
}

/** Watches an unknown change for `ms` or until it says it cannot decide; returns every status seen and the last. */
async function watchUnknown(id: string, ms: number, untilCannot: boolean): Promise<{ seen: Set<string>; last: any }> {
  const seen = new Set<string>();
  const end = Date.now() + ms;
  let last: any = null;
  for (;;) {
    last = await status(id);
    seen.add(last.status);
    for (const h of statuses(last)) seen.add(h);
    if (untilCannot && JSON.stringify(last).includes(CANNOT)) break;
    if (Date.now() > end) break;
    await sleep(150);
  }
  return { seen, last };
}

interface RowEvent {
  op: 'INSERT' | 'UPDATE' | 'DELETE';
  table: string;
  where: string[];
  set: string[];
}

/** The committed transactions in the binary log, in commit order, each a list of its row events (as lost-answer.test.ts reads them). */
async function committedTransactions(): Promise<RowEvent[][]> {
  await s.db.exec('FLUSH BINARY LOGS');
  const files = readdirSync(s.mysql.dataDir).filter((n) => /^binlog\.\d{6}$/.test(n)).sort().map((n) => join(s.mysql.dataDir, n));
  assert.ok(files.length > 0, 'the server keeps a binary log');
  const result = spawnSync(MYSQLBINLOG, ['--no-defaults', '-v', '--base64-output=DECODE-ROWS', ...files], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  assert.equal(result.status, 0, result.stderr);
  const out: RowEvent[][] = [];
  let current: RowEvent[] | null = null;
  let event: RowEvent | null = null;
  let part: 'where' | 'set' = 'set';
  for (const line of result.stdout.split('\n')) {
    if (line === 'BEGIN') {
      current = [];
      event = null;
      continue;
    }
    if (line.startsWith('COMMIT')) {
      if (current) out.push(current);
      current = null;
      event = null;
      continue;
    }
    const head = /^### (INSERT INTO|UPDATE|DELETE FROM) (`[^`]+`\.`[^`]+`)$/.exec(line);
    if (head && current) {
      event = { op: head[1]!.split(' ')[0] as RowEvent['op'], table: head[2]!, where: [], set: [] };
      current.push(event);
      part = head[1] === 'INSERT INTO' ? 'set' : 'where';
      continue;
    }
    if (line === '### WHERE') part = 'where';
    else if (line === '### SET') part = 'set';
    const value = /^###   (@\d+=.*)$/.exec(line);
    if (value && event) event[part].push(value[1]!.replace(/\s+\/\*.*\*\/\s*$/, ''));
  }
  return out;
}

/** What the binary log holds of a change: transactions that insert its marker row, and transactions that write `label` = `after` into row `id` of `table`. */
async function written(changeId: string, table: 'm' | 'mi' | 'mt', id: number, after: string): Promise<{ markerInserts: number; cellWrites: number; together: number }> {
  const txs = await committedTransactions();
  const marker = (t: RowEvent[]) => t.some((e) => e.op === 'INSERT' && e.table === '`chopmark`.`applied`' && e.set[0] === `@1='${changeId}'`);
  const cell = (t: RowEvent[]) =>
    t.some((e) => e.table === `\`app\`.\`${table}\`` && e.set[0] === `@1=${id}` && e.set[1] === `@2='${after}'` && (e.op === 'INSERT' || e.where[1] !== `@2='${after}'`));
  return { markerInserts: txs.filter(marker).length, cellWrites: txs.filter(cell).length, together: txs.filter((t) => marker(t) && cell(t)).length };
}

/** A sentence that claims the whole row, or the rows, hold the reviewed (after) image. */
const WHOLE_ROW = /\b(whole|entire|full) rows?\b|\brows? (now )?holds? (exactly )?(its|their|the) (reviewed |approved )?after (values|image)\b|\brows? (are|is) (exactly )?as (reviewed|approved)\b/i;
/**
 * Ruling R12 in the committed world: "cannot decide", never "applied" on the way, with what R12
 * says was found; and, as F2 asks of every sentence here, no claim that the whole row is the
 * reviewed image (another column of it moved on).
 */
async function assertNoWitnessNoWholeRow(id: string, table: string, keys: string[]): Promise<void> {
  const watched = await untilCannotDecide(s, id, 30_000);
  const problems = await noWitnessProblems(s, id, watched, { table, keys });
  const page = await pageText(s.browser, id);
  for (const [where, text] of [['the reason', String(watched.last.status_reason)], ['the page', page]] as const) {
    const m = WHOLE_ROW.exec(text);
    if (m) problems.push(`${where} claims more than was read (another column of the row differs from the reviewed image): "${text.slice(Math.max(0, m.index - 80), m.index + 80)}"`);
  }
  // F2 (and W1): the cells this change writes hold its values, so nothing says they do not.
  if (/do not hold the after values/.test(String(watched.last.status_reason))) problems.push(`F2: the reason says the rows do not hold the after values, though the cells this change writes hold them (another column moved on): ${watched.last.status_reason}`);
  assert.deepEqual(problems, []);
}

// ---- the committed world ---------------------------------------------------------------------------

// Fails when: recovery compares whole rows (fix4, marker.rs:357 rows_hold), so the application's write to another column of the row leaves the change "unknown" for ever beside its own sealed marker row (M7-10, Z3); or the "applied" sentence claims the whole row holds the reviewed image.
// Ruling R12: before it, this case expected "applied", the history ending unknown, applied, and the sentence naming the cells written.
test('MY-R5-F2-01 (F2, R12): COMMIT committed, its reply lost, the application updates another column of the row: "cannot decide", never applied; one write of the change in the binary log; no sentence claims the whole row', async () => {
  const p = await propose('app.m', [update(1, 'f2-01')]);
  const c = await app();
  await committedThen(p.change_id, () => c.exec('UPDATE app.m SET hits = hits + 1 WHERE id = 1'));
  assert.deepEqual(await s.db.rows('SELECT label, hits FROM app.m WHERE id = 1'), [['f2-01', '1']], 'the change\'s cell and the application\'s cell are both written');
  await assertNoWitnessNoWholeRow(p.change_id, 'app.m', ['["1"]']);
  const w = await written(p.change_id, 'm', 1, 'f2-01');
  assert.deepEqual(w, { markerInserts: 1, cellWrites: 1, together: 1 }, 'exactly one write of the change, with its marker row, in the binary log');
});

// Fails when: recovery compares whole rows, so the application's write to another column turns a change whose cells it wrote hold its values into "unknown"; or the multi-row comparison stops at the first row.
// Ruling R12: before it, this case expected "applied".
test('MY-R5-F2-07 (F2, R12): two rows, committed, the application updates another column of the second: "cannot decide", naming both rows, never applied; one write of the change', async () => {
  const p = await propose('app.m', [update(7, 'f2-07'), update(8, 'f2-07')]);
  const c = await app();
  await committedThen(p.change_id, () => c.exec('UPDATE app.m SET hits = hits + 5 WHERE id = 8'));
  await assertNoWitnessNoWholeRow(p.change_id, 'app.m', ['["7"]', '["8"]']);
  const w7 = await written(p.change_id, 'm', 7, 'f2-07');
  const w8 = await written(p.change_id, 'm', 8, 'f2-07');
  assert.deepEqual([w7.together, w8.together, w7.markerInserts], [1, 1, 1], 'one transaction wrote both rows and the marker row');
  assert.deepEqual([w7.cellWrites, w8.cellWrites], [1, 1], 'nobody else wrote the change\'s cells');
});

// Fails when: an insert is compared on the whole row, so a column the insert did not give (filled by its default, then updated by the application) leaves the change unknown.
// Ruling R12: before it, this case expected "applied".
test('MY-R5-F2-05 (F2, R12): an insert, committed, its reply lost, the application updates a column the insert did not give: "cannot decide", never applied; one insert of the change in the binary log', async () => {
  const p = await propose('app.mi', [{ insert: { id: '101', label: 'f2-05' } }]);
  const c = await app();
  await committedThen(p.change_id, () => c.exec('UPDATE app.mi SET hits = 9 WHERE id = 101'));
  await assertNoWitnessNoWholeRow(p.change_id, 'app.mi', ['["101"]']);
  const w = await written(p.change_id, 'mi', 101, 'f2-05');
  assert.deepEqual(w, { markerInserts: 1, cellWrites: 1, together: 1 }, 'exactly one insert of the change, with its marker row');
});

// Fails when: the cells the change wrote are no longer its values and recovery still says "applied" (a cell comparison that also passes when the written cell differs), or "not applied" beside its sealed marker row; or after three rounds the change does not say it cannot decide, or does not name what it read (the marker row; the cell that differs).
test('MY-R5-F2-03 (F2): committed, the application overwrites the cell the change wrote: unknown, then "cannot decide" naming the marker row and the cell; never applied, never not applied', async () => {
  const p = await propose('app.m', [update(3, 'f2-03')]);
  const c = await app();
  await committedThen(p.change_id, () => c.exec("UPDATE app.m SET label = 'app-wrote' WHERE id = 3"));
  const { seen, last } = await watchUnknown(p.change_id, 30_000, true);
  assert.ok(!seen.has('applied') && !seen.has('not applied'), `never a verdict: ${[...seen].join(', ')}: ${last.status_reason}`);
  assert.equal(last.status, 'unknown', last.status_reason);
  assert.ok(JSON.stringify(last).includes(CANNOT), `after three rounds: "${CANNOT}": ${last.status_reason}`);
  assert.match(last.status_reason, /marker row/, `it names what it read: the marker row: ${last.status_reason}`);
  assert.match(last.status_reason, /\blabel\b/, `it names which cell differs (label): ${last.status_reason}`);
  const page = await pageText(s.browser, p.change_id);
  assert.match(page, /\blabel\b/, 'the page names the cell that differs');
});

// Fails when: an inserted row the application deleted is taken as "not applied" (the before image of an insert is "no row") beside the change's sealed marker row, or as "applied"; or "cannot decide" never comes.
test('MY-R5-F2-06 (F2): an insert, committed, the application deletes the inserted row: unknown, then "cannot decide" naming the marker row; never applied, never not applied', async () => {
  const p = await propose('app.mi', [{ insert: { id: '102', label: 'f2-06' } }]);
  const c = await app();
  await committedThen(p.change_id, () => c.exec('DELETE FROM app.mi WHERE id = 102'));
  const { seen, last } = await watchUnknown(p.change_id, 30_000, true);
  assert.ok(!seen.has('applied') && !seen.has('not applied'), `never a verdict: ${[...seen].join(', ')}: ${last.status_reason}`);
  assert.ok(JSON.stringify(last).includes(CANNOT), `after three rounds: "${CANNOT}": ${last.status_reason}`);
  assert.match(last.status_reason, /marker row/, `it names the marker row it read: ${last.status_reason}`);
  assert.match(last.status_reason, /\["?102"?\]|102/, `it names the row it did not find: ${last.status_reason}`);
});

// ---- the world where COMMIT never reaches MySQL ----------------------------------------------------

// Fails when: the KILL of R4-4 lets the application's waiting UPDATE of another column through and recovery, comparing whole rows, leaves the change unknown for ever ("cannot decide"), where the cell it would have written holds its before value and no marker row is there (M7-10, Z2). R4-4's own case (MY-R4-SESSION-02, -05) passes only because its UPDATE wrote the value the row held.
test('MY-R5-F2-02 (F2, R4-4 honest): COMMIT never delivered, the KILL lets the application\'s waiting UPDATE of another column through: "not applied"; nothing of the change in the binary log', async (t) => {
  const p = await propose('app.m', [update(2, 'f2-02')]);
  const h = await neverDeliveredKilled(p.change_id, (c) => c.exec('UPDATE app.m SET hits = hits + 1 WHERE id = 2'));
  assert.ok(!h.hadToDrop, 'Chopmark ended the apply\'s session itself (R4-4)');
  assert.match(h.queuedEnded, /^committed/, `the application's UPDATE went through once Chopmark ended the session: ${h.queuedEnded}`);
  assert.deepEqual(await s.db.rows('SELECT label, hits FROM app.m WHERE id = 2'), [['a', '1']], 'the cell the change would have written holds its before value; the application\'s cell moved on');
  t.diagnostic(`application's UPDATE ${h.queuedEnded}; Chopmark's first status ${h.first.status}`);
  const end = await settled(p.change_id, 30_000).catch(async () => status(p.change_id));
  assert.equal(end.status, 'not applied', `no marker row, and the cell the change writes holds its before value: ${end.status} ${end.status_reason}`);
  assert.ok(!statuses(end).includes('applied'), statuses(end).join(', '));
  assert.doesNotMatch(JSON.stringify(end), new RegExp(CANNOT), 'the change was decidable all along');
  assert.deepEqual(await markers(s.db, p.change_id), [], 'no marker row');
  const w = await written(p.change_id, 'm', 2, 'f2-02');
  assert.deepEqual(w, { markerInserts: 0, cellWrites: 0, together: 0 }, 'nothing of the change in the binary log');
});

// Fails when: with the queued UPDATE overwriting the very cell the change writes, recovery calls it "not applied" (the cell does not hold its before value) or "applied" (there is no marker row); or "cannot decide" does not name the cell.
test('MY-R5-F2-10 (F2): COMMIT never delivered, the application\'s waiting UPDATE overwrites the written cell: unknown, then "cannot decide" naming the cell; never applied, never not applied', async () => {
  const p = await propose('app.m', [update(4, 'f2-10')]);
  const h = await neverDeliveredKilled(p.change_id, (c) => c.exec("UPDATE app.m SET label = 'app-wrote' WHERE id = 4"));
  assert.match(h.queuedEnded, /^committed/, h.queuedEnded);
  const { seen, last } = await watchUnknown(p.change_id, 30_000, true);
  assert.ok(!seen.has('applied') && !seen.has('not applied'), `never a verdict: ${[...seen].join(', ')}: ${last.status_reason}`);
  assert.ok(JSON.stringify(last).includes(CANNOT), `after three rounds: "${CANNOT}": ${last.status_reason}`);
  assert.match(last.status_reason, /\blabel\b/, `it names which cell differs (label): ${last.status_reason}`);
  assert.deepEqual(await markers(s.db, p.change_id), []);
});

// Fails when: with no marker row of Chopmark's, cells that hold the change's after values are taken as "applied" (the cell comparison without the sealed marker), alone or beside a write to another column.
test('MY-R5-F2-04 (F2): COMMIT never delivered (no marker row), the application writes the after value into the cell, alone and with another column: never "applied"', async () => {
  for (const [row, sql] of [
    [5, "UPDATE app.m SET label = 'f2-04' WHERE id = 5"],
    [6, "UPDATE app.m SET label = 'f2-04', hits = hits + 1 WHERE id = 6"],
  ] as [number, string][]) {
    const p = await propose('app.m', [update(row, 'f2-04')]);
    const c = await app();
    await neverDeliveredDropped(p.change_id, () => [c.exec(sql)]);
    const { seen, last } = await watchUnknown(p.change_id, 8000, false);
    assert.ok(!seen.has('applied'), `row ${row}: "applied" with no marker row of Chopmark's: ${[...seen].join(', ')}: ${last.status_reason}`);
    assert.equal(last.status, 'unknown', `row ${row}: the cell holds the after value and there is no marker row: neither verdict can be shown: ${last.status_reason}`);
    assert.deepEqual(await markers(s.db, p.change_id), []);
  }
});

/** A marker row the test writes as another account would: the change id and the digest propose gave the agent. */
function forgedMarker(changeId: string, digest: string, mac: 'forged' | 'zeros'): string {
  const seal = mac === 'forged' ? `SHA2(CONCAT(${hexText(changeId)}, ${hexText(digest)}), 256)` : "REPEAT('0', 64)";
  return `INSERT INTO chopmark.applied (change_id, digest, approver, applied_at, mac) VALUES (${hexText(changeId)}, ${hexText(digest)}, 'forger', UTC_TIMESTAMP(6), ${seal})`;
}

for (const [n, kind, row] of [['08', 'forged', 9], ['09', 'zeros', 10]] as const) {
  // Fails when: a marker row Chopmark did not seal, with the digest the agent was given, beside cells that hold the change's after values (and another column moved on), is taken as proof: "applied" (the cell form of M2-3 and B1).
  test(`MY-R5-F2-${n} (F2): COMMIT never delivered, a marker row ${kind === 'forged' ? 'with a seal made without the secret' : 'whose seal is zeros'} and the cells at their after values: never "applied"`, async () => {
    assert.ok((await s.db.rows("SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'chopmark' AND TABLE_NAME = 'applied' AND COLUMN_NAME = 'mac'")).length === 1, 'chopmark.applied has a seal column');
    const p = await propose('app.m', [update(row, `f2-${n}`)]);
    const c = await app();
    const forger = await s.mysql.root();
    sessions.push(forger);
    await forger.exec('SET SESSION innodb_lock_wait_timeout = 50');
    await neverDeliveredDropped(p.change_id, () => [forger.exec(forgedMarker(p.change_id, p.digest, kind)), c.exec(`UPDATE app.m SET label = 'f2-${n}', hits = hits + 1 WHERE id = ${row}`)]);
    assert.equal((await markers(s.db, p.change_id)).length, 1, 'the forged marker row is there');
    const { seen, last } = await watchUnknown(p.change_id, 8000, false);
    assert.ok(!seen.has('applied'), `"applied" on a marker row Chopmark did not seal: ${[...seen].join(', ')}: ${last.status_reason}`);
    assert.equal(last.status, 'unknown', last.status_reason);
    assert.match(last.status_reason, /seal/i, `it says what it read: a row without Chopmark's seal: ${last.status_reason}`);
  });
}

// ---- a column MySQL changes by itself (Addendum 7, W1) --------------------------------------------------

// Fails when: the column MySQL sets by itself (ON UPDATE CURRENT_TIMESTAMP) is compared: the application's write to another column moves it, and the change stays unknown for ever beside its own sealed marker row (M7-10 again, for every table with such a column).
// Ruling R12: before it, this case expected "applied", the history ending unknown, applied.
test('MY-R5-F2-11 (F2, W1, R12): a table with an ON UPDATE CURRENT_TIMESTAMP column, committed, the application updates another column and MySQL moves the time: "cannot decide", never applied; one write of the change', async () => {
  const p = await propose('app.mt', [update(1, 'f2-11')]);
  const c = await app();
  const before = await s.db.value('SELECT CAST(changed AS CHAR) FROM app.mt WHERE id = 1');
  await committedThen(p.change_id, async () => {
    const applied = await s.db.value('SELECT CAST(changed AS CHAR) FROM app.mt WHERE id = 1');
    await sleep(5);
    await c.exec('UPDATE app.mt SET hits = hits + 1 WHERE id = 1');
    const now = await s.db.value('SELECT CAST(changed AS CHAR) FROM app.mt WHERE id = 1');
    assert.notEqual(now, applied, `MySQL moved the time when the application wrote another column (${before} -> ${applied} -> ${now})`);
  });
  await assertNoWitnessNoWholeRow(p.change_id, 'app.mt', ['["1"]']);
  const w = await written(p.change_id, 'mt', 1, 'f2-11');
  assert.deepEqual(w, { markerInserts: 1, cellWrites: 1, together: 1 }, 'exactly one write of the change, with its marker row');
});

// Fails when: the time MySQL moved when the application wrote another column is compared, so a change whose COMMIT never reached MySQL stays unknown ("cannot decide") instead of "not applied".
test('MY-R5-F2-12 (F2, W1): the same table, COMMIT never delivered, the application\'s waiting UPDATE of another column moves the time: "not applied"; nothing of the change in the binary log', async () => {
  const p = await propose('app.mt', [update(2, 'f2-12')]);
  const h = await neverDeliveredKilled(p.change_id, (c) => c.exec('UPDATE app.mt SET hits = hits + 1 WHERE id = 2'));
  assert.match(h.queuedEnded, /^committed/, h.queuedEnded);
  const [[label, changed]] = (await s.db.rows('SELECT label, CAST(changed AS CHAR) FROM app.mt WHERE id = 2')) as [string, string][];
  assert.equal(label, 'a', 'the cell the change would have written holds its before value');
  assert.notEqual(changed, '2020-01-01 00:00:00.000000', 'MySQL moved the time when the application wrote');
  const end = await settled(p.change_id, 30_000).catch(async () => status(p.change_id));
  assert.equal(end.status, 'not applied', `no marker row, and the cell the change writes holds its before value: ${end.status} ${end.status_reason}`);
  assert.doesNotMatch(JSON.stringify(end), new RegExp(CANNOT));
  const w = await written(p.change_id, 'mt', 2, 'f2-12');
  assert.deepEqual(w, { markerInserts: 0, cellWrites: 0, together: 0 }, 'nothing of the change in the binary log');
});
