// M6-rulings.md, Addendum 12 (fix round 6, after the audit of round 5: M8-mysql-round5-audit.md):
// K2, K3 and K4. K1, K5 and the note M8-6 are in round6-audit.test.ts.
//
// K2 (M8-2): a cell the change names is always compared. W1 left out of recovery's comparison every
// column MySQL sets by itself (ON UPDATE CURRENT_TIMESTAMP, generated); a change that names only such
// a column then compared no cell, its rows were "Same", and after a lost or undelivered COMMIT it
// stayed unknown for ever, with the false sentence "the change sets every value to what it already
// was" (A8-T1, A8-T5). K2: only the columns the change does not name are left out.
// K3 (M8-3): whether an index part is a column or an expression is taken from the catalog's own
// field, never from the look of a name. A virtual generated column named `(v)` is a column, and
// what it is computed from counts as part of an index (H1), as on the twin whose column is `v`.
// K4 (M8-4): where recovery found a row for the change without Chopmark's seal, the "not applied"
// sentences (the time limit's, and the older lost, lock-wait and deadlock ones) say that, and do not
// say that chopmark.applied holds no marker row, nor a bare "Nothing was written.".
//
// K2's two worlds, as A8 built them: committed (the proxy forwards COMMIT and drops its reply) and
// never delivered (the proxy drops COMMIT before MySQL sees it; both sides closed, so MySQL rolls the
// transaction back).
//
// Ruling R12 of the owner's decisions (21 December 2026; audit M7): on MySQL a marker row is no proof
// after an unknown COMMIT, so the committed world now ends "cannot decide", with what R12 says was
// found, never "applied" (before R12: "applied"). K2's point stays: no sentence says the change sets
// every value to what it already was, nor that its cells do not hold the after values.
//
//   MY-R6-K2-01  a change whose set names only an ON UPDATE CURRENT_TIMESTAMP column, committed:
//                "cannot decide" (R12); one write of the change in the binary log; no sentence says the
//                change sets every value to what it already was;
//   MY-R6-K2-02  the same change, never delivered: "not applied"; nothing of it in the binary log;
//   MY-R6-K2-03  that column beside an ordinary column set to the value it holds, committed: "cannot
//                decide" (R12);
//   MY-R6-K2-04  the same, never delivered: "not applied";
//   MY-R6-K2-05  that column beside an ordinary column that changes, both worlds (a guard: K2 must not
//                break what W1 settled);
//   MY-R6-K2-06  an insert that gives values for a column with a DEFAULT and for one with DEFAULT and
//                ON UPDATE CURRENT_TIMESTAMP, both worlds (a guard: a named cell is compared as MySQL
//                stored it, as the preview showed it);
//   MY-R6-K2-07  the undo of a change that names only the ON UPDATE column, committed: "cannot decide"
//                (R12);
//   MY-R6-K3-01  a virtual column named `(v)`, indexed, computed from `first`: an update of `first` is
//                refused naming the index exactly as on the twin whose column is `v`; `n` (feeds no
//                index) stays writable; describe and the writer's UPDATE grant as on the twin;
//   MY-R6-K3-02  the same for names that look like expressions in other ways: "(`n`)" (backticks,
//                naming the free column), "('n')" (a quote), "(v" (a leading bracket only);
//   MY-R6-K4-01  the apply reaches its time limit while its marker INSERT waits on another session's
//                unsealed row, committed before recovery reads (A8-T2): the "not applied" sentence
//                says a row without Chopmark's seal was found;
//   MY-R6-K4-02  the same row makes the marker INSERT end after a lock wait: the same;
//   MY-R6-K4-03  the same row, and a deadlock that MySQL ends by rolling the apply back: the same;
//   MY-R6-K4-04  the connection is lost at the marker INSERT, and the row is committed before
//                recovery reads: the same.
//
// Assumptions: A-R12-8 to A-R12-16 (ASSUMPTIONS.md, "Twelfth round").

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { waitFor } from '../helpers/chopmark.ts';
import { dataLocks, hexText, markers } from './helpers/inspect.ts';
import { MYSQLBINLOG, type TextConnection } from './helpers/mysql-server.ts';
import { within } from './helpers/narrow.ts';
import { pageText } from './helpers/round4-write.ts';
import { CANNOT, NO_PROOF, SEALED } from './helpers/no-witness.ts';
import { PASSPHRASE, restartServe, startMysqlScenario, statuses, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const BEFORE = '2020-01-01 00:00:00.000000';
const SCHEMA = `
CREATE TABLE mt (id INT PRIMARY KEY, label VARCHAR(60) NOT NULL,
  changed TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)) ENGINE=InnoDB;
INSERT INTO mt (id, label, changed) VALUES ${Array.from({ length: 10 }, (_, i) => `(${i + 1}, 'a', '${BEFORE}')`).join(', ')};
CREATE TABLE md (id INT PRIMARY KEY, label VARCHAR(60) NOT NULL DEFAULT 'none', hits INT NOT NULL DEFAULT 0,
  stamp TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)) ENGINE=InnoDB;
INSERT INTO md (id, stamp) VALUES (1, '${BEFORE}');
CREATE TABLE pl (id INT PRIMARY KEY, label VARCHAR(60) NOT NULL) ENGINE=InnoDB;
INSERT INTO pl (id, label) VALUES (1, 'a'), (2, 'a'), (3, 'a'), (4, 'a'), (5, 'a'), (6, 'a');
CREATE TABLE filler (id INT AUTO_INCREMENT PRIMARY KEY, n INT NOT NULL) ENGINE=InnoDB;
CREATE TABLE kv (id INT PRIMARY KEY, first INT NOT NULL, n INT NOT NULL DEFAULT 0, v INT AS (first * 2) VIRTUAL, KEY kv_v (v)) ENGINE=InnoDB;
CREATE TABLE kp (id INT PRIMARY KEY, first INT NOT NULL, n INT NOT NULL DEFAULT 0, \`(v)\` INT AS (first * 2) VIRTUAL, KEY kp_v (\`(v)\`)) ENGINE=InnoDB;
CREATE TABLE kq (id INT PRIMARY KEY, first INT NOT NULL, n INT NOT NULL DEFAULT 0, \`(\`\`n\`\`)\` INT AS (first * 2) VIRTUAL, KEY kq_v (\`(\`\`n\`\`)\`)) ENGINE=InnoDB;
CREATE TABLE kr (id INT PRIMARY KEY, first INT NOT NULL, n INT NOT NULL DEFAULT 0, \`('n')\` INT AS (first * 2) VIRTUAL, KEY kr_v (\`('n')\`)) ENGINE=InnoDB;
CREATE TABLE ks (id INT PRIMARY KEY, first INT NOT NULL, n INT NOT NULL DEFAULT 0, \`(v\` INT AS (first * 2) VIRTUAL, KEY ks_v (\`(v\`)) ENGINE=InnoDB;
INSERT INTO kv (id, first) VALUES (1, 1), (2, 2);
INSERT INTO kp (id, first) VALUES (1, 1), (2, 2);
INSERT INTO kq (id, first) VALUES (1, 1), (2, 2);
INSERT INTO kr (id, first) VALUES (1, 1), (2, 2);
INSERT INTO ks (id, first) VALUES (1, 1), (2, 2);
`;
const TABLES = ['mt', 'md', 'pl', 'kv', 'kp', 'kq', 'kr', 'ks'];
// Chopmark waits for a reply for statementTimeoutMs + 5 s: 6 s here. Recovery every half second at first.
const ENV = {
  CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '500',
  CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '1000',
  CHOPMARK_LIMIT_STATEMENT_TIMEOUT_MS: '1000',
  CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '1000',
  CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '3600000',
};

let s: MysqlScenario;
const sessions: TextConnection[] = [];

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: TABLES.map((t) => `app.${t}`), viaProxy: true, serveEnv: ENV });
  assert.equal(await s.db.value('SELECT @@global.log_bin'), '1', 'the server keeps a binary log (MySQL\'s default)');
});

after(async () => {
  s?.proxy?.disarm();
  if (s?.proxy?.holding()) s.proxy.release('drop');
  for (const c of sessions) {
    await c.exec('ROLLBACK').catch(() => {});
    await c.end().catch(() => {});
  }
  await s?.stop();
});

const status = (id: string): Promise<any> => s.agent.call('status', { change_id: id });
async function propose(table: string, operations: unknown[], reason = 'Change a row.'): Promise<{ change_id: string; digest: string }> {
  const p = await within(30_000, `the proposal on ${table}`, s.agent.raw('propose', { table: `app.${table}`, reason, operations }));
  assert.ok(!p.isError, `the change on ${table} is proposed: ${p.text.slice(0, 300)}`);
  return JSON.parse(p.text);
}
/** Waits for a final status (not unknown, not approved), or for "cannot decide" (ruling R12); after `ms`, the status as it is. */
function settled(id: string, ms: number): Promise<any> {
  return waitFor('a final status, or "cannot decide"', async () => {
    const x = await status(id);
    if (x.status === 'unknown' && String(x.status_reason).includes(CANNOT)) return x;
    return x.status === 'unknown' || x.status === 'approved' ? undefined : x;
  }, ms, 100).catch(() => status(id));
}
const reject = (id: string) => s.browser.decide(id, 'reject', PASSPHRASE).catch(() => {});

// ---- K2 ------------------------------------------------------------------------------------------------

interface RowEvent {
  op: 'INSERT' | 'UPDATE' | 'DELETE';
  table: string;
  where: string[];
  set: string[];
}

/** The committed transactions in the binary log, in commit order, each a list of its row events (as round5-cells.test.ts reads them). */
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

/** What the committed transactions after the first `from` hold of a change: inserts of its marker row; writes of row `id` of `table` (an UPDATE of that row, or its INSERT); both in one transaction. */
async function written(from: number, changeId: string, table: string, id: number): Promise<{ markerInserts: number; rowWrites: number; together: number }> {
  const txs = (await committedTransactions()).slice(from);
  const marker = (t: RowEvent[]) => t.some((e) => e.op === 'INSERT' && e.table === '`chopmark`.`applied`' && e.set[0] === `@1='${changeId}'`);
  const row = (t: RowEvent[]) => t.some((e) => e.table === `\`app\`.\`${table}\`` && ((e.op === 'UPDATE' && e.where[0] === `@1=${id}`) || (e.op === 'INSERT' && e.set[0] === `@1=${id}`)));
  return { markerInserts: txs.filter(marker).length, rowWrites: txs.filter(row).length, together: txs.filter((t) => marker(t) && row(t)).length };
}

/** The false sentence of M8-2, in any form (A-R12-9). */
const ALREADY = /every value to what it already/i;

/**
 * Approves with the reply to COMMIT lost: `committed` forwards COMMIT and drops its reply;
 * `never` drops COMMIT before MySQL sees it. Checks that the world was built (the change's marker
 * row is there, or is not). Returns how many committed transactions the binary log held before.
 */
async function approveIn(world: 'committed' | 'never', id: string): Promise<number> {
  const from = (await committedTransactions()).length;
  const fired = s.proxy!.arm('COMMIT', world === 'committed' ? 'drop-after' : 'drop-before');
  try {
    assert.equal((await within(30_000, 'the approve response', s.browser.decide(id, 'approve', PASSPHRASE))).status, 303);
    await within(10_000, 'the fault at COMMIT', fired);
  } finally {
    s.proxy!.disarm();
  }
  const marked = await markers(s.db, id);
  if (world === 'committed') assert.equal(marked.length, 1, 'not built: COMMIT reached MySQL, so the change\'s marker row must be there');
  else assert.deepEqual(marked, [], 'not built: COMMIT never reached MySQL, so no marker row may be there');
  return from;
}

const timeOf = (table: string, column: string, id: number) => s.db.value(`SELECT CAST(\`${column}\` AS CHAR) FROM app.${table} WHERE id = ${id}`);

/** K2's facts for one world (A-R12-8, A-R12-9). */
async function k2World(world: 'committed' | 'never', table: string, row: number, change: { change_id: string }, t: { diagnostic(m: string): void }): Promise<string[]> {
  const faults: string[] = [];
  const id = change.change_id;
  const from = await approveIn(world, id);
  const end = await settled(id, 20_000);
  t.diagnostic(`${world}: ${end.status} (${statuses(end).join(', ')}): ${String(end.status_reason).slice(0, 400)}`);
  // R12: the committed world is "cannot decide" (unknown, saying so); before R12 it was "applied".
  const want = world === 'committed' ? 'unknown' : 'not applied';
  if (end.status !== want) faults.push(`${world}: the change ends "${end.status}", not "${want}": ${String(end.status_reason).slice(0, 400)}`);
  if (statuses(end).includes('applied') || (world === 'committed' && statuses(end).includes('not applied'))) faults.push(`${world}: a false verdict on the way: ${statuses(end).join(', ')}`);
  if (world === 'committed') {
    const reason = String(end.status_reason);
    for (const words of [CANNOT, SEALED, NO_PROOF]) if (!reason.includes(words)) faults.push(`committed: "${words}" is not in what Chopmark found: ${reason.slice(0, 400)}`);
    if (/do not hold the after values/.test(reason)) faults.push(`committed: the reason says the cells do not hold the after values, though they do (K2): ${reason.slice(0, 400)}`);
  }
  const w = await written(from, id, table, row);
  const expected = world === 'committed' ? { markerInserts: 1, rowWrites: 1, together: 1 } : { markerInserts: 0, rowWrites: 0, together: 0 };
  if (JSON.stringify(w) !== JSON.stringify(expected)) faults.push(`${world}: the binary log since the approval holds ${JSON.stringify(w)}, not ${JSON.stringify(expected)}`);
  const page = await pageText(s.browser, id);
  for (const [where, text] of [['the status', JSON.stringify(end)], ['the page', page]] as const) {
    const m = ALREADY.exec(text);
    if (m) faults.push(`${world}: ${where} says the change sets every value to what it already was: "${text.slice(Math.max(0, m.index - 120), m.index + 60)}"`);
  }
  return faults;
}

const update = (row: number, set: Record<string, string>) => [{ key: { id: String(row) }, set }];

// Fails when: recovery leaves out a column the change names because MySQL also sets it by itself (fix5c, marker.rs `by_itself`: an ON UPDATE CURRENT_TIMESTAMP column in the set is skipped, no cell is compared, the row is "Same"), so the change stays unknown for ever beside its own sealed marker row, with "the change sets every value to what it already was" (M8-2, A8-T1).
// Ruling R12: before it, the committed world expected "applied".
test('MY-R6-K2-01 (K2, R12): a change whose set names only an ON UPDATE CURRENT_TIMESTAMP column, COMMIT committed and its reply lost: "cannot decide", never applied, one write in the binary log; no sentence says it sets every value to what it already was', async (t) => {
  const p = await propose('mt', update(1, { changed: '2021-02-03 04:05:06.000000' }), 'Set the time.');
  const faults = await k2World('committed', 'mt', 1, p, t);
  if ((await timeOf('mt', 'changed', 1)) === BEFORE) faults.push('the row\'s time is as before: the committed world was not built');
  assert.deepEqual(faults, []);
});

// Fails when: the same change, its COMMIT never delivered (no marker row, the row as before), stays unknown for ever ("Recovery cannot decide: chopmark.applied holds no marker row for this change, but the change sets every value to what it already was", A8-T5), instead of "not applied".
test('MY-R6-K2-02 (K2): the same change, COMMIT never delivered: "not applied", nothing of it in the binary log; no sentence says it sets every value to what it already was', async (t) => {
  const p = await propose('mt', update(2, { changed: '2021-02-03 04:05:06.000000' }), 'Set the time.');
  const faults = await k2World('never', 'mt', 2, p, t);
  if ((await timeOf('mt', 'changed', 2)) !== BEFORE) faults.push('the row\'s time moved: the never-delivered world was not built');
  assert.deepEqual(faults, []);
});

// Fails when: with an ordinary column set to the value it already holds beside the ON UPDATE column, only the ordinary column is compared (fix5c), so its cell is the same before and after, the row is "Same", and the change never settles.
// Ruling R12: before it, this case expected "applied".
test('MY-R6-K2-03 (K2, R12): the ON UPDATE column beside an ordinary column set to the value it holds, committed: "cannot decide", never applied, one write', async (t) => {
  const p = await propose('mt', update(3, { label: 'a', changed: '2021-03-04 05:06:07.000000' }), 'Set the time, keep the label.');
  const faults = await k2World('committed', 'mt', 3, p, t);
  assert.deepEqual(faults, []);
});

// Fails when: the same change, never delivered, stays unknown for ever (fix5c: "Same").
test('MY-R6-K2-04 (K2): the same, COMMIT never delivered: "not applied", nothing written', async (t) => {
  const p = await propose('mt', update(4, { label: 'a', changed: '2021-03-04 05:06:07.000000' }), 'Set the time, keep the label.');
  const faults = await k2World('never', 'mt', 4, p, t);
  assert.deepEqual(faults, []);
});

// Fails when: K2's comparison of the ON UPDATE column breaks what W1 settled: the named time cell is compared as given rather than as MySQL stored it (the preview's after image), so a change that also changes an ordinary column no longer settles; or a verdict is false. (Green on fix5c: its ordinary cell decides.)
// Ruling R12: before it, the committed half expected "applied".
test('MY-R6-K2-05 (K2, a guard, R12): the ON UPDATE column beside an ordinary column that changes: committed "cannot decide", never delivered "not applied"', async (t) => {
  const a = await propose('mt', update(5, { label: 'k2-05', changed: '2021-04-05 06:07:08' }), 'Set the time and the label.');
  const faults = await k2World('committed', 'mt', 5, a, t);
  const b = await propose('mt', update(6, { label: 'k2-05', changed: '2021-04-05 06:07:08' }), 'Set the time and the label.');
  faults.push(...(await k2World('never', 'mt', 6, b, t)));
  assert.deepEqual(faults, []);
});

// Fails when: K2 compares an insert's named DEFAULT cells as given (a TIMESTAMP(6) given without its fraction, stored with it) instead of as MySQL stored them, so the insert never settles; or a verdict is false. (Green on fix5c: the inserted row's existence decides.)
// Ruling R12: before it, the committed half expected "applied".
test('MY-R6-K2-06 (K2, a guard, R12): an insert that gives values for a column with a DEFAULT and for one with DEFAULT and ON UPDATE CURRENT_TIMESTAMP: committed "cannot decide", never delivered "not applied"', async (t) => {
  const a = await propose('md', [{ insert: { id: '101', hits: '7', stamp: '2021-05-06 07:08:09' } }], 'Add a row.');
  const faults = await k2World('committed', 'md', 101, a, t);
  const b = await propose('md', [{ insert: { id: '102', hits: '7', stamp: '2021-05-06 07:08:09' } }], 'Add a row.');
  faults.push(...(await k2World('never', 'md', 102, b, t)));
  assert.deepEqual(faults, []);
});

// Fails when: the undo of such a change, whose set names only the ON UPDATE column too, is compared on no cell (fix5c), so after a lost reply it stays unknown for ever.
// Ruling R12: before it, this case expected "applied".
test('MY-R6-K2-07 (K2, R12): the undo of a change that names only the ON UPDATE column, committed and its reply lost: "cannot decide", never applied, one write; the time back as before', async (t) => {
  const p = await propose('mt', update(7, { changed: '2021-06-07 08:09:10.000000' }), 'Set the time.');
  assert.equal((await s.browser.decide(p.change_id, 'approve', PASSPHRASE)).status, 303);
  const done = await settled(p.change_id, 20_000);
  assert.equal(done.status, 'applied', `the change to undo: ${done.status_reason}`);
  const u = await s.agent.call('propose_undo', { change_id: p.change_id, reason: 'Put the time back.' });
  assert.equal(u.status, 'pending', JSON.stringify(u).slice(0, 300));
  const faults = await k2World('committed', 'mt', 7, u, t);
  if ((await timeOf('mt', 'changed', 7)) !== BEFORE) faults.push(`the time is not back as before: ${await timeOf('mt', 'changed', 7)}`);
  assert.deepEqual(faults, []);
});

// ---- K3 ------------------------------------------------------------------------------------------------

/** The writer's UPDATE column privileges on one table, as the server keeps them. */
async function updateGrant(table: string): Promise<string[]> {
  return (await s.db.rows(`SELECT column_name FROM information_schema.COLUMN_PRIVILEGES WHERE grantee = '''${WRITER}''@''localhost''' AND table_schema = 'app' AND table_name = '${table}' AND privilege_type = 'UPDATE' ORDER BY column_name`)).map((r) => r[0]!);
}

/** A refusal with the table's and its index's names made the same, to compare with the twin's. */
const plain = (text: string, table: string) => text.replaceAll(`${table}_v`, 'T_v').replaceAll(`app.${table}`, 'app.T');

/** What one table with an indexed virtual column computed from `first` must show (A-R12-12). */
async function asTheTwin(table: string, twin: { first: string; grant: string[] }, describe: any, faults: string[], pending: string[], t: { diagnostic(m: string): void }): Promise<void> {
  const first = await s.agent.raw('propose', { table: `app.${table}`, reason: 'Change first.', operations: update(1, { first: '5' }) });
  t.diagnostic(`${table}, an update of first: ${first.text.slice(0, 300)}`);
  if (!first.isError) {
    faults.push(`${table}: an update of first (read by the indexed virtual column) was taken`);
    pending.push(JSON.parse(first.text).change_id);
  } else if (plain(first.text, table) !== plain(twin.first, 'kv')) faults.push(`${table}: the update of first is refused otherwise than on the twin: "${first.text.slice(0, 300)}" (the twin: "${twin.first.slice(0, 300)}")`);
  const n = await s.agent.raw('propose', { table: `app.${table}`, reason: 'Change n.', operations: update(1, { n: '5' }) });
  if (n.isError) faults.push(`${table}: an update of n (it feeds no index) was refused: ${n.text.slice(0, 300)}`);
  else pending.push(JSON.parse(n.text).change_id);
  const entry = describe.tables.find((x: any) => x.table === `app.${table}`);
  const column = (name: string) => entry?.columns?.find((c: any) => c.name === name);
  if (column('first')?.changeable !== false) faults.push(`${table}: describe says first is changeable: ${JSON.stringify(column('first'))}`);
  else if (!/\bindex/i.test(String(column('first')?.note ?? ''))) faults.push(`${table}: describe's note for first does not name the index as the reason: ${JSON.stringify(column('first'))}`);
  if (column('n')?.changeable !== true) faults.push(`${table}: describe says n is not changeable: ${JSON.stringify(column('n'))}`);
  const grant = await updateGrant(table);
  if (JSON.stringify(grant) !== JSON.stringify(twin.grant)) faults.push(`${table}: the writer may UPDATE ${JSON.stringify(grant)}, on the twin ${JSON.stringify(twin.grant)}`);
}

async function twinFacts(): Promise<{ first: string; grant: string[] }> {
  const first = await s.agent.raw('propose', { table: 'app.kv', reason: 'Change first.', operations: update(1, { first: '5' }) });
  assert.ok(first.isError, `the twin: an update of first is refused: ${first.text.slice(0, 300)}`);
  assert.match(first.text, /^Operation 1: column "first" cannot be changed: .*\bindex\b/, 'the twin\'s refusal names the index (A-R10-7)');
  const grant = await updateGrant('kv');
  assert.deepEqual(grant, ['n'], 'the twin: the writer may UPDATE n only');
  return { first: first.text, grant };
}

// Fails when: an index part is taken for an expression because its column's name starts with "(" and ends with ")" (fix5c, catalog.rs: the part `(v)` is read as the expression `v`, which names no column), so `first`, which the indexed virtual column is computed from, is changeable: proposed, granted UPDATE and applied (M8-3, A8-T4).
test('MY-R6-K3-01 (K3): a virtual column named "(v)", indexed, computed from first: an update of first is refused naming the index, exactly as on the twin whose column is v; n stays writable; describe and the writer\'s UPDATE grant as on the twin', async (t) => {
  const twin = await twinFacts();
  const d = await s.agent.call('describe', {});
  const faults: string[] = [];
  const pending: string[] = [];
  try {
    await asTheTwin('kp', twin, d, faults, pending, t);
  } finally {
    for (const id of pending) await reject(id);
  }
  assert.deepEqual(faults, []);
});

// Fails when: a name read for its look: "(`n`)" taken for the expression `n` (fix5c: n counted as part of an index, first not), "('n')" taken for a text (fix5c: first not counted), or "(v" taken for anything but a column.
test('MY-R6-K3-02 (K3): virtual columns named "(`n`)", "(\'n\')" and "(v", indexed, computed from first: the same as the twin', async (t) => {
  const twin = await twinFacts();
  const d = await s.agent.call('describe', {});
  const faults: string[] = [];
  const pending: string[] = [];
  try {
    for (const table of ['kq', 'kr', 'ks']) await asTheTwin(table, twin, d, faults, pending, t);
  } finally {
    for (const id of pending) await reject(id);
  }
  assert.deepEqual(faults, []);
});

// ---- K4 ------------------------------------------------------------------------------------------------

/** A FOR SHARE read of chopmark.applied that carries the change's id (as text or hex): recovery's. */
function markerRead(id: string): RegExp {
  const hex = Buffer.from(id, 'utf8').toString('hex');
  return new RegExp(`chopmark\`?\\.\`?applied\`?[\\s\\S]*(${id}|${hex})[\\s\\S]*\\bFOR\\s+SHARE\\b`, 'i');
}

/** Root's session, in a transaction that holds an unsealed row for the change in chopmark.applied (not committed). */
async function unsealedRow(id: string, digest: string, filler = 0): Promise<TextConnection> {
  const other = await s.mysql.root();
  sessions.push(other);
  await other.exec('SET SESSION innodb_lock_wait_timeout = 50');
  await other.exec('START TRANSACTION');
  if (filler > 0) await other.exec(`INSERT INTO app.filler (n) WITH RECURSIVE r (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM r WHERE i < ${filler}) SELECT i FROM r`);
  await other.exec(`INSERT INTO chopmark.applied (change_id, digest, approver, applied_at, mac) VALUES (${hexText(id)}, ${hexText(digest)}, 'someone', UTC_TIMESTAMP(6), NULL)`);
  return other;
}

/** K4's facts in the "not applied" sentence (A-R12-15). */
async function k4Words(id: string, end: any, why: RegExp, faults: string[]): Promise<void> {
  const reason = String(end.status_reason ?? '');
  if (end.status !== 'not applied') faults.push(`the change ends "${end.status}", not "not applied" (this attempt sent no COMMIT): ${reason.slice(0, 400)}`);
  if (!why.test(reason)) faults.push(`the sentence does not say why the apply stopped (${why.source}): ${reason.slice(0, 400)}`);
  if (/\bno marker row\b/i.test(reason)) faults.push(`the sentence says chopmark.applied holds no marker row for the change, beside the row it found: ${reason.slice(0, 500)}`);
  if (/(^|\. )Nothing was written\./.test(reason)) faults.push(`the sentence says a bare "Nothing was written.", beside a row for the change that is not Chopmark's: ${reason.slice(0, 500)}`);
  if (!/\b(does not carry|without|not)\b[^.]*\bseal/i.test(reason)) faults.push(`the sentence does not say that a row without Chopmark's seal was found: ${reason.slice(0, 500)}`);
  const page = await pageText(s.browser, id);
  if (/\bno marker row\b/i.test(page)) faults.push('the change\'s page says chopmark.applied holds no marker row for the change');
  const rows = await s.db.rows(`SELECT approver, CAST(mac IS NULL AS CHAR) FROM chopmark.applied WHERE change_id = ${hexText(id)}`);
  assert.deepEqual(rows, [['someone', '1']], 'not built: the row for the change in chopmark.applied is the other session\'s, unsealed');
}

/**
 * Approves while `other` holds an unsealed row for the change; recovery's FOR SHARE read of the
 * change's marker row is held at the proxy until `other` has committed (A8-T2). `between` runs after
 * the approval is sent and before that read (the deadlock's second half, which commits `other`
 * itself; the COMMIT here is then a statement with nothing to commit). Returns the final status.
 */
async function approveBesideUnsealed(id: string, other: TextConnection, between?: () => Promise<void>): Promise<any> {
  const held = s.proxy!.arm(markerRead(id), 'pause');
  const deciding = s.browser.decide(id, 'approve', PASSPHRASE);
  deciding.catch(() => {});
  try {
    if (between) await between();
    const first = await within(40_000, 'recovery\'s read of the marker row, or the answer', Promise.race([held.then(() => 'held'), deciding.then(() => 'decided')]));
    assert.equal(first, 'held', 'not built: the approval was answered before recovery read the marker row');
    await other.exec('COMMIT');
    s.proxy!.release('forward');
    assert.equal((await within(40_000, 'the approve response', deciding)).status, 303);
  } finally {
    if (s.proxy!.holding()) s.proxy!.release('forward');
    s.proxy!.disarm();
    await other.exec('ROLLBACK').catch(() => {});
  }
  return settled(id, 20_000);
}

// Fails when: the lost-connection sentence says chopmark.applied holds no marker row, and "Nothing was written.", whatever recovery found (fix5c, apply.rs lost_before_commit: "found no marker row for this change in chopmark.applied ... Nothing was written."), beside the unsealed row it read (M8-4, reasoned in the audit).
test('MY-R6-K4-04 (K4): the connection is lost at the marker INSERT, and another session\'s unsealed row for the change is committed before recovery reads: "not applied", and the sentence says a row without Chopmark\'s seal was found, not that there is no marker row, nor a bare "Nothing was written."', async (t) => {
  const p = await propose('pl', update(4, { label: 'k4-04' }));
  const other = await unsealedRow(p.change_id, p.digest);
  const dropped = s.proxy!.arm(/^\s*INSERT\s+INTO\s+`?chopmark`?\.`?applied`?/i, 'drop-before');
  try {
    const deciding = s.browser.decide(p.change_id, 'approve', PASSPHRASE);
    deciding.catch(() => {});
    await within(30_000, 'the marker INSERT to be dropped', dropped);
    // Recovery's FOR SHARE read waits for this commit, or comes after it.
    await other.exec('COMMIT');
    assert.equal((await within(40_000, 'the approve response', deciding)).status, 303);
  } finally {
    s.proxy!.disarm();
    await other.exec('ROLLBACK').catch(() => {});
  }
  const end = await settled(p.change_id, 20_000);
  t.diagnostic(`${end.status}: ${String(end.status_reason)}`);
  const faults: string[] = [];
  await k4Words(p.change_id, end, /\blost\b/i, faults);
  assert.deepEqual(await s.db.rows('SELECT label FROM app.pl WHERE id = 4'), [['a']]);
  assert.deepEqual(faults, []);
});

// Fails when: the lock wait's sentence says chopmark.applied holds no marker row (fix5c, apply.rs waited_before_commit: "it holds no marker row for this change, so this attempt committed nothing"), beside the unsealed row recovery read.
test('MY-R6-K4-02 (K4): the marker INSERT ends after a lock wait on another session\'s unsealed row, committed before recovery reads: "not applied", and the sentence says a row without Chopmark\'s seal was found', async (t) => {
  await restartServe(s, { ...ENV, CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '2000' });
  const p = await propose('pl', update(2, { label: 'k4-02' }));
  const other = await unsealedRow(p.change_id, p.digest);
  const end = await approveBesideUnsealed(p.change_id, other);
  t.diagnostic(`${end.status}: ${String(end.status_reason)}`);
  const faults: string[] = [];
  await k4Words(p.change_id, end, /\block wait\b/i, faults);
  assert.deepEqual(await s.db.rows('SELECT label FROM app.pl WHERE id = 2'), [['a']]);
  assert.deepEqual(faults, []);
});

// Fails when: the deadlock's sentence says Chopmark "found no marker row for this change ... Nothing was written." (fix5c, apply.rs deadlock_before_commit), beside the unsealed row recovery read.
test('MY-R6-K4-03 (K4): MySQL ends a deadlock between the apply and another session (which holds an unsealed row for the change) by rolling the apply back; that row is committed before recovery reads: "not applied", and the sentence says a row without Chopmark\'s seal was found', async (t) => {
  await restartServe(s, { ...ENV, CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '5000' });
  const p = await propose('pl', update(3, { label: 'k4-03' }));
  // The other session is the heavier one (200 rows written first), so InnoDB picks the apply as the
  // victim (as MY-LOCK-05 does).
  const other = await unsealedRow(p.change_id, p.digest, 200);
  let crossed = '';
  const end = await approveBesideUnsealed(p.change_id, other, async () => {
    // The apply holds a record lock in chopmark.applied (the mark, read FOR SHARE) and waits on the
    // other session's row; the other session then asks for the record the apply holds.
    const held = await waitFor('the apply to hold a record of chopmark.applied and wait on the other row', async () => {
      const locks = await dataLocks(s.db, WRITER);
      const waiting = locks.some((l) => l.table === 'chopmark.applied' && l.status === 'WAITING');
      const granted = locks.find((l) => l.table === 'chopmark.applied' && l.type === 'RECORD' && l.status === 'GRANTED' && /mark-/.test(String(l.data ?? '')));
      return waiting && granted ? String(granted.data) : undefined;
    }, 20_000, 50).catch(() => '');
    assert.ok(held, `not built: the apply did not hold a record of chopmark.applied while it waited: ${JSON.stringify(await dataLocks(s.db, WRITER))}`);
    const markId = held.replace(/^'|'$/g, '');
    const t0 = Date.now();
    try {
      await other.rows(`SELECT change_id FROM chopmark.applied WHERE change_id = ${hexText(markId)} FOR UPDATE`);
      crossed = `the other session got the record after ${Date.now() - t0} ms`;
    } catch (e) {
      assert.fail(`not built: the other session was refused instead of the apply: ${(e as Error).message}`);
    }
    // The deadlock is over. Recovery reads the mark FOR SHARE before the marker row, so the other
    // session lets go of the mark's record now: it commits (its unsealed row with it). Recovery's
    // read of the mark waits for this commit or comes after it; its read of the marker row is held.
    await other.exec('COMMIT');
  });
  t.diagnostic(`${crossed}; ${end.status}: ${String(end.status_reason)}`);
  const faults: string[] = [];
  await k4Words(p.change_id, end, /\bdeadlock\b/i, faults);
  assert.deepEqual(await s.db.rows('SELECT label FROM app.pl WHERE id = 3'), [['a']]);
  assert.deepEqual(faults, []);
});

// Fails when: the time limit's "not applied" sentence says chopmark.applied "holds no marker row for this change ... Nothing was written." whatever recovery read (fix5c, apply.rs past_time_limit turns every NotApplied into that sentence: M8-4, A8-T2).
test('MY-R6-K4-01 (K4): the apply reaches its time limit while its marker INSERT waits on another session\'s unsealed row, committed before recovery reads: "not applied", and the sentence says a row without Chopmark\'s seal was found', async (t) => {
  await restartServe(s, { ...ENV, CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '3000', CHOPMARK_LIMIT_WRITE_TIMEOUT_MS: '2000' });
  const p = await propose('pl', update(1, { label: 'k4-01' }));
  const other = await unsealedRow(p.change_id, p.digest);
  const end = await approveBesideUnsealed(p.change_id, other);
  t.diagnostic(`${end.status}: ${String(end.status_reason)}`);
  const faults: string[] = [];
  await k4Words(p.change_id, end, /\btime limit\b/i, faults);
  assert.deepEqual(await s.db.rows('SELECT label FROM app.pl WHERE id = 1'), [['a']]);
  assert.deepEqual(faults, []);
});
