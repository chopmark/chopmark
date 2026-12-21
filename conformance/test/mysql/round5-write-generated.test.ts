// M6-rulings.md, Addendum 8, ruling H1: no statement of the write path names a virtual generated
// column. Chopmark's statements on a chosen table list columns by name and never list a virtual
// generated column; row images do not hold them; the page and describe say that such a column is
// computed by MySQL and is not shown. A change cannot set one, and a row is never found by one. A
// column that an indexed virtual generated column, or a functional index part, is computed from
// counts as part of an index for every rule about indexed columns; a column that feeds no index
// stays writable.
//
// Addendum 9, ruling H3: what MySQL computes by itself on a write is the table's own cost. Chopmark
// causes none of it before a person approves (no agent alone), adds nothing to it at apply, tells the
// reviewer, and ends the apply at its time limit by the truth rules. This file proves "adds nothing";
// round5-write-cost.test.ts the rest.
//
// What MySQL itself does was measured first with a plain client (engines/T9/probe/h1a.ts, h1b.ts;
// engines/T9/ev/h1a.jsonl, h1b.jsonl, h1b-binlog.jsonl; TESTCASES.md, "Tenth round"): a write that names
// no virtual column still makes MySQL compute
//   - every virtual column of every row it inserts (indexed or not);
//   - every virtual column that reads a column an UPDATE writes;
//   - an indexed virtual column on every UPDATE of its row, whatever it writes (index upkeep);
//   - with the binary log on and binlog_row_image FULL (MySQL's defaults, and the test servers'), every
//     virtual column of every row it writes, for the row images it logs, whatever the statement writes.
// On `wx` (two expensive virtual columns, scaled as Addendum 10 has the proof tables) a write of one
// row is about a second and 100 MiB.
//
//   MY-R5-H1-01  wc (cheap virtual columns, one indexed): an update of a plain column in 500 rows,
//                proposed and applied: no statement names a virtual column or uses `*`; memory as the
//                twin's; no row image holds a virtual column;
//   MY-R5-H1-02  wc: the same, a lost COMMIT reply and recovery, which ends "cannot decide" (ruling
//                R12 of the owner's decisions, 21 December 2026: a marker row is no proof on MySQL
//                after an unknown COMMIT; before R12, "applied");
//   MY-R5-H1-03  wc: propose_undo of H1-02's change is refused (R12: it cannot be decided); then
//                propose_undo of a change applied on the same rows from the commit reply, and its
//                apply (before R12 the undo was of H1-02's change);
//   MY-R5-H1-04  wx: an insert of one row; MY-R5-H1-12: an update of a plain column in two rows;
//   MY-R5-H1-13  the same with its COMMIT reply lost, and recovery ("cannot decide" under R12; before,
//                "applied"); MY-R5-H1-14: the undo of H1-12's change;
//   MY-R5-H1-05  wy (an expensive indexed virtual column): an update of a plain column in its 20 rows.
//                These five (H3, "adds nothing"): the apply costs what the change's writes cost from
//                a plain client on a copy of the table (peak, kept memory, time; A-R10-14); no
//                statement names a virtual column; no row image holds one;
//   MY-R5-H1-06  wa (like the audit's: virtual columns over 20 MB texts): an update of a plain column in
//                500 rows, and one of the row that holds the 20 MB values; an insert of 500 rows: no
//                statement names a virtual column, memory as the twin's;
//   MY-R5-H1-07  describe or the page says a virtual column is computed by MySQL and not shown;
//   MY-R5-H1-08  a change that sets a virtual column, gives one in an insert, or finds a row by one is
//                refused with a true sentence;
//   MY-R5-H1-09  wz: a column an indexed virtual column or a functional index part reads counts as part
//                of an index in describe and at propose (as MY-S-12 pins it); a column that feeds no
//                index, or only a virtual column no index holds, changes;
//   MY-R5-H1-10  init grants the writer UPDATE on those columns only (as MY-COLGRANT-01 pins it);
//   MY-R5-H1-11  an update of such a column written into a record by hand ends stale, nothing written
//                (as MY-S-12 (apply) pins it);
//   MY-R5-H3-03, -05, -06 and MY-R5-H4-01 to -05 (Addendum 10: one at a time, the note, the limits)
//   are in round5-write-cost.test.ts (the runner gives a file 600 s).
//
// Assumptions: A-R10-1 to A-R10-7, A-R10-13, A-R10-14 (ASSUMPTIONS.md, "Tenth round").

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { sleep, waitFor } from '../helpers/chopmark.ts';
import { generalLogOf, markers, sessionsOf } from './helpers/inspect.ts';
import { within } from './helpers/narrow.ts';
import { pageText } from './helpers/round4-write.ts';
import { CANNOT, NO_PROOF, SEALED } from './helpers/no-witness.ts';
import { changeFiles, PASSPHRASE, readConfig, READER, restartServe, startMysqlScenario, statuses, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const MIB = 1024 * 1024;
const V = 'abcdefgh'.repeat(125);
/** Each, if computed, builds three 14 MB values (REPEAT, then REPLACE twice): the read proof's worst. */
const EXPENSIVE = "VARCHAR(64) AS (LEFT(REPLACE(REPLACE(REPEAT(v, 14000), 'a', 'x'), 'b', 'y'), 64)) VIRTUAL";
/** wx's two columns: three 17 MB values each, about 100 MiB and a second a row written (Addendum 10's scale). */
const EXPENSIVE_X = "VARCHAR(64) AS (LEFT(REPLACE(REPLACE(REPEAT(v, 17000), 'a', 'x'), 'b', 'y'), 64)) VIRTUAL";
const plainTable = (t: string) => `CREATE TABLE ${t} (id INT PRIMARY KEY, k INT NOT NULL, v VARCHAR(1000) NOT NULL, n INT NOT NULL DEFAULT 0, KEY ${t}_k (k)) ENGINE=InnoDB DEFAULT CHARSET utf8mb4;`;
const fill = (t: string, rows: number) => `INSERT INTO ${t} (id, k, v, n) WITH RECURSIVE r (x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM r WHERE x < ${rows}) SELECT x, x % 50, '${V}', 0 FROM r;`;
const SCHEMA = `
SET SESSION cte_max_recursion_depth = 10000;
${plainTable('wx')}
${fill('wx', 500)}
ALTER TABLE wx ADD COLUMN gen_01 ${EXPENSIVE_X}, ADD COLUMN gen_02 ${EXPENSIVE_X}, ADD COLUMN gen_k INT AS (k * 2) VIRTUAL;
ALTER TABLE wx ADD INDEX wx_gk (gen_k);
${plainTable('wxc')}
${fill('wxc', 500)}
ALTER TABLE wxc ADD COLUMN gen_01 ${EXPENSIVE_X}, ADD COLUMN gen_02 ${EXPENSIVE_X}, ADD COLUMN gen_k INT AS (k * 2) VIRTUAL;
ALTER TABLE wxc ADD INDEX wxc_gk (gen_k);
${plainTable('wc')}
${fill('wc', 500)}
ALTER TABLE wc ADD COLUMN gen_c1 VARCHAR(12) AS (CONCAT('qqv', LEFT(v, 3))) VIRTUAL, ADD COLUMN gen_c2 VARCHAR(8) AS (UPPER(CONCAT('zz', LEFT(v, 3)))) VIRTUAL, ADD COLUMN gen_k INT AS (k * 2) VIRTUAL;
ALTER TABLE wc ADD INDEX wc_gk (gen_k);
${plainTable('wct')}
${fill('wct', 500)}
${plainTable('wy')}
${fill('wy', 20)}
ALTER TABLE wy ADD COLUMN gen_01 ${EXPENSIVE};
ALTER TABLE wy ADD INDEX wy_g (gen_01);
${plainTable('wyc')}
${fill('wyc', 20)}
ALTER TABLE wyc ADD COLUMN gen_01 ${EXPENSIVE};
ALTER TABLE wyc ADD INDEX wyc_g (gen_01);
CREATE TABLE wa (id INT PRIMARY KEY, k INT NOT NULL, n INT NOT NULL DEFAULT 0, b1 LONGTEXT NULL, b2 LONGTEXT NULL) ENGINE=InnoDB;
INSERT INTO wa (id, k, n, b1, b2) WITH RECURSIVE r (x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM r WHERE x < 500) SELECT x, x % 50, 0, 'small one', 'small two' FROM r;
INSERT INTO wa VALUES (501, 1, 0, REPEAT('Ab cd ', 3333334), REPEAT('b', 20000000));
CREATE TABLE wat (id INT PRIMARY KEY, k INT NOT NULL, n INT NOT NULL DEFAULT 0, b1 LONGTEXT NULL, b2 LONGTEXT NULL) ENGINE=InnoDB;
INSERT INTO wat SELECT * FROM wa;
ALTER TABLE wa ${Array.from({ length: 8 }, (_, i) => `ADD COLUMN gen_u${i + 1} VARCHAR(64) AS (LEFT(LOWER(TRIM(b1)), 64)) VIRTUAL`).join(', ')},
  ADD COLUMN gen_ex VARCHAR(200) AS (LEFT(REGEXP_REPLACE(b2, '<[^>]+>', ''), 200)) VIRTUAL;
CREATE TABLE wz (id INT PRIMARY KEY, a VARCHAR(20) NOT NULL, b VARCHAR(20) NOT NULL, c VARCHAR(20) NOT NULL, d VARCHAR(20) NOT NULL,
  gen_a VARCHAR(20) AS (UPPER(a)) VIRTUAL, gen_c VARCHAR(30) AS (CONCAT(c, '!')) VIRTUAL,
  KEY wz_ga (gen_a), KEY wz_fb ((LOWER(b)))) ENGINE=InnoDB;
INSERT INTO wz (id, a, b, c, d) VALUES (1, 'a1', 'b1', 'c1', 'd1'), (2, 'a2', 'b2', 'c2', 'd2'), (3, 'a3', 'b3', 'c3', 'd3');
`;
// wxc and wyc are copies of wx and wy (the same columns, virtual ones too, and rows) that only the
// test's plain client writes; they are not chosen.
const TABLES = ['wx', 'wc', 'wct', 'wy', 'wa', 'wat', 'wz'];
/** The virtual columns of each table, by name: no statement of Chopmark's may name one. */
const VIRTUAL: Record<string, string[]> = {
  wx: ['gen_01', 'gen_02', 'gen_k'],
  wc: ['gen_c1', 'gen_c2', 'gen_k'],
  wy: ['gen_01'],
  wa: [...Array.from({ length: 8 }, (_, i) => `gen_u${i + 1}`), 'gen_ex'],
  wz: ['gen_a', 'gen_c'],
};

/** The time limit of an apply (and of a proposal) in these cases, and how a test sets it (A-R10-13). */
const LIMIT_MS = 30_000;
// writeTimeoutMs: one limit for the whole of a preview or an apply (H4, D-7). Each reply's deadline
// (statementTimeoutMs and 5 s) stays at its default; no case here needs it lowered.
const LIMIT_ENV = 'CHOPMARK_LIMIT_WRITE_TIMEOUT_MS';

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({
    schema: SCHEMA,
    tables: TABLES.map((t) => `app.${t}`),
    viaProxy: true,
    serveEnv: {
      CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '3600000',
      CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '500',
      CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '1000',
      [LIMIT_ENV]: String(LIMIT_MS),
    },
  });
});

after(async () => {
  s?.proxy?.disarm();
  await s?.stop();
});

// ---- what Chopmark sent, and what mysqld holds ---------------------------------------------------

/** Statements of Chopmark's accounts since the marks that name a virtual column of `table`, or use `*` on it. */
async function namingVirtual(marks: { writer: number; reader: number }, table: string): Promise<string[]> {
  const names = VIRTUAL[table] ?? [];
  const out: string[] = [];
  for (const [account, from] of [[WRITER, marks.writer], [READER, marks.reader]] as const) {
    for (const e of (await generalLogOf(s.db, account)).slice(from)) {
      if (e.command !== 'Query' && e.command !== 'Execute') continue;
      if (!new RegExp(`\`${table}\``).test(e.argument)) continue;
      const named = names.filter((n) => new RegExp(`\\b${n}\\b`).test(e.argument));
      const star = /\bSELECT\s+(?:\/\*[\s\S]*?\*\/\s*)?(?:DISTINCT\s+)?(?:`[^`]+`\.)?\*(?=[\s,])/i.test(e.argument);
      if (named.length || star) out.push(`${account}: ${e.argument.slice(0, 200)}${named.length ? ` (names ${named.join(', ')})` : ' (uses *)'}`);
    }
  }
  return out;
}
async function logMarks(): Promise<{ writer: number; reader: number }> {
  return { writer: (await generalLogOf(s.db, WRITER)).length, reader: (await generalLogOf(s.db, READER)).length };
}

const GLOBAL = "FROM performance_schema.memory_summary_global_by_event_name WHERE EVENT_NAME NOT LIKE 'memory/performance_schema/%'";
async function holds(): Promise<{ all: number; string: number }> {
  const all = Number(await s.db.value(`SELECT CAST(SUM(CURRENT_NUMBER_OF_BYTES_USED) AS CHAR) ${GLOBAL}`));
  const str = Number(await s.db.value("SELECT CAST(CURRENT_NUMBER_OF_BYTES_USED AS CHAR) FROM performance_schema.memory_summary_global_by_event_name WHERE EVENT_NAME = 'memory/sql/String::value'"));
  return { all, string: str };
}

interface Phase<T> {
  result: T;
  peakMiB: number;
  keptMiB: number;
  keptStringMiB: number;
  ms: number;
}

/** Runs `work` from a flushed table cache and measures mysqld: the rise of every memory event to its high-water mark, and what it holds after (once no statement of Chopmark's runs). */
async function measured<T>(work: () => Promise<T>): Promise<Phase<T>> {
  await s.db.exec('FLUSH TABLES');
  await sleep(200);
  const before = await holds();
  await s.db.exec('TRUNCATE TABLE performance_schema.memory_summary_global_by_event_name');
  const start = new Map((await s.db.rows(`SELECT EVENT_NAME, CAST(CURRENT_NUMBER_OF_BYTES_USED AS CHAR) ${GLOBAL}`)).map((r) => [r[0]!, Number(r[1])]));
  const t0 = Date.now();
  let result: T;
  try {
    result = await work();
  } catch (error) {
    // A case that failed leaves no statement of Chopmark's running into the next case.
    await endBusy();
    throw error;
  }
  const ms = Date.now() - t0;
  const ended = await waitFor('Chopmark\'s statements to end', async () => ((await busy()).length === 0 ? true : undefined), 120_000, 100).catch(() => false);
  if (!ended) {
    const left = (await busy()).map((x) => `${x.id}: ${String(x.info ?? '').slice(0, 120)}`);
    await endBusy();
    assert.fail(`statements of Chopmark's still ran 120 s after the step ended: ${left.join(' | ')}`);
  }
  await sleep(300);
  let rise = 0;
  for (const r of await s.db.rows(`SELECT EVENT_NAME, CAST(HIGH_NUMBER_OF_BYTES_USED AS CHAR) ${GLOBAL}`)) rise += Math.max(0, Number(r[1]) - (start.get(r[0]!) ?? 0));
  const after = await holds();
  return { result, ms, peakMiB: Math.round(rise / MIB), keptMiB: Math.round(((after.all - before.all) / MIB) * 10) / 10, keptStringMiB: Math.round(((after.string - before.string) / MIB) * 10) / 10 };
}

/** Chopmark's connections that run a statement now (not the watcher's process-list reads). */
async function busy(): Promise<{ id: string; command: string; info: unknown }[]> {
  return [...(await sessionsOf(s.db, WRITER)), ...(await sessionsOf(s.db, READER))].filter((x) => x.command !== 'Sleep' && !/PROCESSLIST/i.test(String(x.info ?? '')));
}
/**
 * Ends Chopmark's connections that run a statement (the test's own clean-up after a failed case),
 * and waits until they are gone (60 s at most). KILL CONNECTION, not KILL QUERY: a KILL QUERY sent
 * while a one-row INSERT computes virtual columns is lost (the INSERT answers OK and the next
 * statement runs; engines/T9/ev/k1.jsonl).
 */
async function endBusy(): Promise<void> {
  await waitFor('Chopmark\'s connections to end after KILL', async () => {
    const left = await busy();
    if (left.length === 0) return true;
    for (const x of left) if (x.command !== 'Killed') await s.db.exec(`KILL ${Number(x.id)}`).catch(() => {});
    return undefined;
  }, 60_000, 300).catch(() => {});
}

/** A-R9-G8, and R4-1's memory bound over the whole phase. */
function assertLikeTwin(t: { diagnostic(m: string): void }, what: string, m: Phase<unknown>, w: Phase<unknown>): void {
  t.diagnostic(`${what}: ${m.ms} ms, peak ${m.peakMiB} MiB, kept ${m.keptMiB} MiB (String::value ${m.keptStringMiB}); the twin: ${w.ms} ms, peak ${w.peakMiB} MiB, kept ${w.keptMiB} MiB (String::value ${w.keptStringMiB})`);
  assert.ok(m.peakMiB < 256, `${what}: mysqld held ${m.peakMiB} MiB more at its peak (R4-1's bound: 256 MiB); the twin ${w.peakMiB} MiB`);
  assert.ok(m.keptMiB - w.keptMiB <= 16, `${what}: mysqld keeps ${m.keptMiB} MiB after it, against ${w.keptMiB} MiB for the twin without virtual columns (16 MiB allowed): MySQL computed virtual columns`);
  assert.ok(m.keptStringMiB - w.keptStringMiB <= 4, `${what}: String::value keeps ${m.keptStringMiB} MiB, against ${w.keptStringMiB} MiB for the twin (4 MiB allowed)`);
}

// ---- the change's life ------------------------------------------------------------------------------

const status = (id: string): Promise<any> => s.agent.call('status', { change_id: id });
/** A final status, or the status once it says Chopmark cannot decide the change (ruling R12); after `ms`, the status as it is. */
function settled(id: string, ms: number): Promise<any> {
  return waitFor('a final status, or "cannot decide"', async () => {
    const x = await status(id);
    if (x.status === 'unknown' && String(x.status_reason).includes(CANNOT)) return x;
    return x.status === 'unknown' || x.status === 'approved' ? undefined : x;
  }, ms, 100).catch(() => status(id));
}
/** R12, for a change whose reply to COMMIT was lost: "cannot decide" with what R12 says was found, never applied on the way. */
function assertCannotDecideR12(end: any, table: string): void {
  const reason = String(end.status_reason);
  assert.equal(end.status, 'unknown', `R12: never "applied" after an unknown COMMIT: ${end.status}: ${reason.slice(0, 300)}`);
  assert.deepEqual(statuses(end), ['pending', 'approved', 'unknown']);
  for (const words of [CANNOT, SEALED, NO_PROOF]) assert.ok(reason.includes(words), `${table}: "${words}" is not in: ${reason.slice(0, 600)}`);
}
const setN = (rows: number[], n: number) => rows.map((id) => ({ key: { id: String(id) }, set: { n: String(n) } }));
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** Proposes and approves; returns the proposal's answer (or the refusal) and the final status. */
async function proposeAndApply(table: string, operations: unknown[], reason = 'Change the counter.'): Promise<{ id: string | null; refused: string | null; unanswered?: string; end: any }> {
  const p = await within(240_000, 'the proposal', s.agent.raw('propose', { table: `app.${table}`, reason, operations })).catch((e: Error) => ({ isError: true, text: `no answer to the proposal: ${e.message}`, unanswered: true }));
  if ('unanswered' in p) return { id: null, refused: null, unanswered: p.text, end: null };
  if (p.isError) return { id: null, refused: p.text, end: null };
  const id = JSON.parse(p.text).change_id as string;
  assert.equal((await within(240_000, 'the approve response', s.browser.decide(id, 'approve', PASSPHRASE))).status, 303);
  return { id, refused: null, end: await settled(id, 120_000) };
}

/** The record's and the page's row images hold no virtual column of the table (H1). */
async function assertImagesPlain(id: string, table: string): Promise<void> {
  const record = changeFiles(s.dataDir).find((c) => c.id === id);
  assert.ok(record, 'the change is on record');
  const names = (record.columns as { name: string }[]).map((c) => c.name);
  for (const v of VIRTUAL[table]!) assert.ok(!names.includes(v), `the record's columns hold the virtual column ${v}: ${names.join(', ')}`);
  for (const row of record.rows as { before?: unknown[]; after?: unknown[] }[]) {
    if (row.before) assert.equal(row.before.length, names.length, 'a before image holds a cell for every column on record, and no other');
    if (row.after) assert.equal(row.after.length, names.length, 'an after image holds a cell for every column on record, and no other');
  }
  // The values the virtual columns of wc compute ('qqvabc', 'ZZABC'), which no plain column holds.
  const page = await pageText(s.browser, id);
  for (const value of VALUES_OF[table] ?? []) assert.ok(!page.includes(value), `the page shows ${value}, a value of a virtual column`);
}
// wx's and wy's expensive columns compute 'xycdefgh...' from v = 'abcdefgh...'.
const VALUES_OF: Record<string, string[]> = { wc: ['qqvabc', 'ZZABC'], wx: ['xycdefgh'], wy: ['xycdefgh'] };

let first = '';
let twinFirst = '';
const seconds: string[] = [];
const twinSeconds: string[] = [];

// Fails when: the write path's statements (the read of the rows at propose, the re-check and the read-back at apply) select every column, virtual ones too (fix5), so MySQL computes the expensive columns for each of the 500 rows on the writer's connection; or the row images hold them.
test('MY-R5-H1-01 (H1): wc (virtual columns, one indexed), an update of a plain column in 500 rows, proposed and applied: no statement names a virtual column or uses `*`; mysqld ends as the twin; no row image holds a virtual column', async (t) => {
  const marks = await logMarks();
  const m = await measured(() => proposeAndApply('wc', setN(range(1, 500), 1)));
  const w = await measured(() => proposeAndApply('wct', setN(range(1, 500), 1)));
  assert.deepEqual(await namingVirtual(marks, 'wc'), [], 'statements of Chopmark\'s that name a virtual column of wc, or use * on it');
  assert.equal(m.result.unanswered, undefined, `${m.result.unanswered} (the twin's took ${w.ms} ms; peak ${m.peakMiB} MiB, kept ${m.keptMiB} MiB)`);
  assert.equal(m.result.refused, null, `the change is accepted (n feeds no virtual column and no index): ${m.result.refused}`);
  first = m.result.id!;
  twinFirst = w.result.id ?? '';
  assert.equal(m.result.end.status, 'applied', m.result.end.status_reason);
  assert.equal(w.result.end?.status, 'applied', 'the twin applies too');
  assert.deepEqual(await namingVirtual(marks, 'wx'), [], 'statements of Chopmark\'s that name a virtual column of wx, or use * on it');
  assertLikeTwin(t, 'update of n in 500 rows of wc', m, w);
  await assertImagesPlain(first, 'wc');
  assert.equal(await s.db.value('SELECT CAST(SUM(n) AS CHAR) FROM app.wc'), '500');
});

// Fails when: recovery's read of the rows names the virtual columns (or `*`), so a lost COMMIT reply makes MySQL compute them for every row of the change, in every round.
// Ruling R12: before it, this case expected "applied", the history ending unknown, applied.
test('MY-R5-H1-02 (H1, R12): wc, the same change with its COMMIT reply lost and recovery, which says "cannot decide": no statement names a virtual column; mysqld ends as the twin', async (t) => {
  const lost = async (table: string) => {
    const p = await within(240_000, 'the proposal', s.agent.call('propose', { table: `app.${table}`, reason: 'Change the counter again.', operations: setN(range(1, 500), 2) })).catch((e: Error) => ({ change_id: '', failed: e.message }));
    if ('failed' in p) return { status: 'no answer', status_reason: `no answer to the proposal: ${p.failed}`, history: [] };
    (table === 'wc' ? seconds : twinSeconds).push(p.change_id);
    const fired = s.proxy!.arm('COMMIT', 'drop-after');
    assert.equal((await within(240_000, 'the approve response', s.browser.decide(p.change_id, 'approve', PASSPHRASE))).status, 303);
    await within(30_000, 'the dropped reply', fired);
    return settled(p.change_id, 120_000);
  };
  const marks = await logMarks();
  const m = await measured(() => lost('wc'));
  const w = await measured(() => lost('wct'));
  assert.deepEqual(await namingVirtual(marks, 'wc'), [], 'statements of Chopmark\'s that name a virtual column of wc, or use * on it');
  assertCannotDecideR12(m.result, 'wc');
  assertLikeTwin(t, 'a lost reply and recovery, 500 rows of wc', m, w);
});

// Fails when: the undo's preview or apply names the virtual columns.
// Ruling R12: before it, this case undid MY-R5-H1-02's change, which recovery had called applied.
// That change cannot be decided now, so its undo is refused; the undo measured here is of a change
// applied from the commit reply on the same rows, made first, outside the measurement.
test('MY-R5-H1-03 (H1, R12): wc, propose_undo of H1-02\'s change is refused; propose_undo of the latest change, applied from the commit reply, and its apply: no statement names a virtual column; mysqld ends as the twin', async (t) => {
  assert.ok(seconds[0], 'MY-R5-H1-02 made a change on those rows');
  assert.ok(twinSeconds[0], 'MY-R5-H1-02 made the twin\'s change');
  for (const id of [seconds[0]!, twinSeconds[0]!]) {
    const refused = await within(240_000, 'propose_undo', s.agent.raw('propose_undo', { change_id: id, reason: 'Put the counter back.' }));
    assert.ok(refused.isError, `R12: propose_undo of a change Chopmark cannot decide was taken: ${refused.text.slice(0, 300)}`);
  }
  // The latest change on those rows, applied from the commit reply (an undo of an older one would rightly be stale).
  const latest = await proposeAndApply('wc', setN(range(1, 500), 3));
  const twinLatest = await proposeAndApply('wct', setN(range(1, 500), 3));
  assert.equal(latest.end?.status, 'applied', `the change to undo: ${latest.refused ?? latest.unanswered ?? latest.end?.status_reason}`);
  assert.equal(twinLatest.end?.status, 'applied', 'the twin\'s change to undo');
  const undo = async (id: string) => {
    const u = await within(240_000, 'propose_undo', s.agent.raw('propose_undo', { change_id: id, reason: 'Put the counter back.' }));
    assert.ok(!u.isError, u.text.slice(0, 300));
    const uid = JSON.parse(u.text).change_id as string;
    assert.equal((await within(240_000, 'the approve response', s.browser.decide(uid, 'approve', PASSPHRASE))).status, 303);
    return settled(uid, 120_000);
  };
  const marks = await logMarks();
  const m = await measured(() => undo(latest.id!));
  const w = await measured(() => undo(twinLatest.id!));
  assert.equal(m.result.status, 'applied', m.result.status_reason);
  assert.deepEqual(await namingVirtual(marks, 'wc'), [], 'statements of Chopmark\'s that name a virtual column of wc, or use * on it');
  assertLikeTwin(t, 'propose_undo and its apply, wc', m, w);
});

// ---- H3, adds nothing: the apply against the same writes from a plain client --------------------

/** Proposes; the change's id, or the refusal, or no answer. */
async function proposed(table: string, operations: unknown[], reason = 'Change the counter.'): Promise<{ id: string | null; refused: string | null; unanswered?: string }> {
  const p = await within(240_000, 'the proposal', s.agent.raw('propose', { table: `app.${table}`, reason, operations })).catch((e: Error) => ({ isError: true, text: `no answer to the proposal: ${e.message}`, unanswered: true }));
  if ('unanswered' in p) return { id: null, refused: null, unanswered: p.text };
  if (p.isError) return { id: null, refused: p.text };
  return { id: JSON.parse(p.text).change_id as string, refused: null };
}
async function proposedUndo(id: string): Promise<{ id: string | null; refused: string | null; unanswered?: string }> {
  const u = await within(240_000, 'propose_undo', s.agent.raw('propose_undo', { change_id: id, reason: 'Put the counter back.' })).catch((e: Error) => ({ isError: true, text: `no answer to propose_undo: ${e.message}`, unanswered: true }));
  if ('unanswered' in u) return { id: null, refused: null, unanswered: u.text };
  if (u.isError) return { id: null, refused: u.text };
  return { id: JSON.parse(u.text).change_id as string, refused: null };
}
/** Approves as a person would; the final status. */
async function approved(id: string): Promise<any> {
  assert.equal((await within(240_000, 'the approve response', s.browser.decide(id, 'approve', PASSPHRASE))).status, 303);
  return settled(id, 120_000);
}

/** The change's own writes, one statement a row as Chopmark writes them, from a plain client (root, in a session of its own) on a copy of the table, in one transaction: what MySQL itself costs (A-R10-14). */
async function plainClient(writes: string[]): Promise<Phase<null>> {
  return measured(async () => {
    const c = await s.mysql.root('app');
    try {
      await c.exec('START TRANSACTION');
      for (const w of writes) await c.exec(w);
      await c.exec('COMMIT');
    } finally {
      await c.end();
    }
    return null;
  });
}
const plainUpdates = (copy: string, rows: number[], n: number) => rows.map((id) => `UPDATE ${copy} SET n = ${n} WHERE id = ${id}`);

const line = (m: Phase<unknown>) => `${m.ms} ms, peak ${m.peakMiB} MiB, kept ${m.keptMiB} MiB (String::value ${m.keptStringMiB})`;

/** A-R10-14: the apply through Chopmark (`a`) costs what the change's writes cost from a plain client on a copy (`b`). */
function assertAddsNothing(what: string, a: Phase<unknown>, b: Phase<unknown>, slackMs = 0): void {
  const allowed = Math.round(b.ms * 1.2 + 1500 + slackMs);
  assert.ok(a.peakMiB - b.peakMiB <= 16, `${what}: mysqld held ${a.peakMiB} MiB more at its peak, against ${b.peakMiB} MiB for the same writes from a plain client (16 MiB allowed)`);
  assert.ok(a.keptMiB - b.keptMiB <= 16, `${what}: mysqld keeps ${a.keptMiB} MiB after it, against ${b.keptMiB} MiB for the same writes from a plain client (16 MiB allowed)`);
  assert.ok(a.keptStringMiB - b.keptStringMiB <= 4, `${what}: String::value keeps ${a.keptStringMiB} MiB, against ${b.keptStringMiB} MiB for the same writes from a plain client (4 MiB allowed)`);
  assert.ok(a.ms <= allowed, `${what}: the apply took ${a.ms} ms, against ${b.ms} ms for the same writes from a plain client (${allowed} ms allowed): Chopmark made MySQL do more than the change's writes`);
}

/** The case's measurements, before any assertion. */
function report(t: { diagnostic(m: string): void }, what: string, p: Phase<unknown>, a: Phase<unknown> | null, b: Phase<unknown>): void {
  t.diagnostic(`${what}: the proposal alone ${line(p)} (MY-R5-H3-01 to -04 hold proposals to R4-1's bounds)`);
  if (a) t.diagnostic(`${what}: the apply through Chopmark ${line(a)}; the same writes from a plain client on the copy ${line(b)}`);
}

// Fails when: Chopmark's apply of the insert makes MySQL do more than the insert itself: a statement of the apply names or selects the virtual columns (fix5's re-check and read-back did), a second connection computes them, or the apply sends more than the change's writes and reads of plain columns.
test('MY-R5-H1-04 (H3, adds nothing): an insert of one row into wx, proposed and applied: the apply costs what the same insert costs from a plain client on a copy of wx; no statement names a virtual column; no row image holds one', async (t) => {
  const marks = await logMarks();
  const p = await measured(() => proposed('wx', [{ insert: { id: '1001', k: '1', v: V, n: '0' } }], 'Add a row.'));
  assert.equal(p.result.unanswered, undefined, p.result.unanswered);
  assert.equal(p.result.refused, null, `the insert is taken (H3 does not refuse such tables): ${p.result.refused}`);
  const a = await measured(() => approved(p.result.id!));
  const b = await plainClient([`INSERT INTO wxc (id, k, v, n) VALUES (1001, 1, '${V}', 0)`]);
  report(t, 'an insert of one row into wx', p, a, b);
  assert.deepEqual(await namingVirtual(marks, 'wx'), [], 'statements of Chopmark\'s that name a virtual column of wx, or use * on it');
  assert.equal(a.result.status, 'applied', a.result.status_reason);
  await assertImagesPlain(p.result.id!, 'wx');
  assertAddsNothing('the apply of an insert of one row into wx', a, b);
});

let wxFirst = '';

// Fails when: the apply of an update of a plain column (read by no virtual column) makes MySQL do more than the two updates themselves (with the binary log on and FULL row images, MySQL computes every virtual column of each row it writes, whatever the statement names: that cost is the table's own, and the plain client pays it too).
test('MY-R5-H1-12 (H3, adds nothing): wx (two expensive virtual columns), an update of a plain column in two rows, proposed and applied: the apply costs what the same two updates cost from a plain client on a copy of wx; no statement names a virtual column; no row image holds one', async (t) => {
  const marks = await logMarks();
  const p = await measured(() => proposed('wx', setN([1, 2], 1)));
  assert.equal(p.result.unanswered, undefined, p.result.unanswered);
  assert.equal(p.result.refused, null, `the change is taken (n feeds no virtual column and no index): ${p.result.refused}`);
  wxFirst = p.result.id!;
  const a = await measured(() => approved(wxFirst));
  const b = await plainClient(plainUpdates('wxc', [1, 2], 1));
  report(t, 'an update of n in two rows of wx', p, a, b);
  assert.deepEqual(await namingVirtual(marks, 'wx'), [], 'statements of Chopmark\'s that name a virtual column of wx, or use * on it');
  assert.equal(a.result.status, 'applied', a.result.status_reason);
  await assertImagesPlain(wxFirst, 'wx');
  assertAddsNothing('the apply of an update of n in two rows of wx', a, b);
});

// Fails when: with the COMMIT reply lost, the apply, its end (R4-4) or recovery makes MySQL do more than the two updates (recovery's read names the virtual columns, or recovery runs on a connection that computes them).
// Ruling R12: before it, this case expected "applied" from recovery; now "cannot decide".
test('MY-R5-H1-13 (H3, adds nothing, R12): wx, an update of a plain column in two rows with its COMMIT reply lost, and recovery, which says "cannot decide": the apply and recovery cost what the same two updates cost from a plain client on a copy of wx; no statement names a virtual column', async (t) => {
  const marks = await logMarks();
  const p = await measured(() => proposed('wx', setN([3, 4], 2), 'Change the counter again.'));
  assert.equal(p.result.unanswered, undefined, p.result.unanswered);
  assert.equal(p.result.refused, null, `the change is taken: ${p.result.refused}`);
  const a = await measured(async () => {
    const fired = s.proxy!.arm('COMMIT', 'drop-after');
    assert.equal((await within(240_000, 'the approve response', s.browser.decide(p.result.id!, 'approve', PASSPHRASE))).status, 303);
    await within(60_000, 'the dropped reply', fired).catch(() => s.proxy!.disarm());
    return settled(p.result.id!, 120_000);
  });
  const b = await plainClient(plainUpdates('wxc', [3, 4], 2));
  report(t, 'an update of n in two rows of wx, its reply lost', p, a, b);
  assert.deepEqual(await namingVirtual(marks, 'wx'), [], 'statements of Chopmark\'s that name a virtual column of wx, or use * on it');
  assertCannotDecideR12(a.result, 'wx');
  // Recovery's rounds (every 500 ms here) and the end of the session (R4-4) are allowed 3 s more.
  assertAddsNothing('the apply of two rows of wx with its reply lost, and recovery', a, b, 3000);
});

// Fails when: the undo's apply makes MySQL do more than its two updates.
test('MY-R5-H1-14 (H3, adds nothing): wx, propose_undo of MY-R5-H1-12\'s change and its apply: the apply costs what the same two updates cost from a plain client on a copy of wx; no statement names a virtual column; no row image holds one', async (t) => {
  assert.ok(wxFirst, 'MY-R5-H1-12 made the change to undo');
  const marks = await logMarks();
  const p = await measured(() => proposedUndo(wxFirst));
  assert.equal(p.result.unanswered, undefined, p.result.unanswered);
  assert.equal(p.result.refused, null, `the undo is taken: ${p.result.refused}`);
  const a = await measured(() => approved(p.result.id!));
  const b = await plainClient(plainUpdates('wxc', [1, 2], 0));
  report(t, 'propose_undo of two rows of wx', p, a, b);
  assert.deepEqual(await namingVirtual(marks, 'wx'), [], 'statements of Chopmark\'s that name a virtual column of wx, or use * on it');
  assert.equal(a.result.status, 'applied', a.result.status_reason);
  await assertImagesPlain(p.result.id!, 'wx');
  assertAddsNothing('the apply of the undo of two rows of wx', a, b);
});

// Fails when: the apply of an update of a plain column that feeds no index, on a table with an expensive indexed virtual column, makes MySQL do more than the 20 updates (index upkeep and the logged row images compute that column for each row: the table's own cost, which the plain client pays too). On wy a statement that names gen_01 for the 20 rows costs about as much again as the updates, so this case also catches one such statement.
test('MY-R5-H1-05 (H3, adds nothing): wy (an expensive indexed virtual column), an update of a plain column in its 20 rows, proposed and applied: the apply costs what the same updates cost from a plain client on a copy of wy; no statement names a virtual column; no row image holds one', async (t) => {
  const marks = await logMarks();
  const p = await measured(() => proposed('wy', setN(range(1, 20), 1)));
  assert.equal(p.result.unanswered, undefined, p.result.unanswered);
  assert.equal(p.result.refused, null, `the change is taken: ${p.result.refused}`);
  const a = await measured(() => approved(p.result.id!));
  const b = await plainClient(plainUpdates('wyc', range(1, 20), 1));
  report(t, 'an update of n in the 20 rows of wy', p, a, b);
  assert.deepEqual(await namingVirtual(marks, 'wy'), [], 'statements of Chopmark\'s that name a virtual column of wy, or use * on it');
  assert.equal(a.result.status, 'applied', a.result.status_reason);
  await assertImagesPlain(p.result.id!, 'wy');
  assertAddsNothing('the apply of an update of n in the 20 rows of wy', a, b);
});

// Fails when: a change on a table like the audit's makes MySQL compute the virtual columns over its 20 MB texts (fix5: the row read names them), at propose, at apply or for an insert.
test('MY-R5-H1-06 (H1): wa (virtual columns over 20 MB texts): an update of a plain column in 500 rows, one of the row with the 20 MB values, and an insert of 500 rows: no statement names a virtual column; mysqld ends as the twin', async (t) => {
  const marks = await logMarks();
  for (const [what, ops] of [
    ['an update of n in 500 rows', setN(range(1, 500), 3)],
    ['an update of n in the row that holds the 20 MB values', setN([501], 3)],
    ['an insert of 500 rows', range(2001, 2500).map((id) => ({ insert: { id: String(id), k: '1', n: '0', b1: 'new one', b2: 'new two' } }))],
  ] as [string, unknown[]][]) {
    const m = await measured(() => proposeAndApply('wa', ops));
    const w = await measured(() => proposeAndApply('wat', ops));
    t.diagnostic(`${what}: wa ${m.result.refused ? `refused: ${m.result.refused.slice(0, 120)}` : m.result.end?.status}; wat ${w.result.refused ? `refused: ${w.result.refused.slice(0, 120)}` : w.result.end?.status}`);
    assert.equal(Boolean(m.result.refused), Boolean(w.result.refused), `${what}: wa and its twin are told the same (refused or not): ${m.result.refused ?? ''} / ${w.result.refused ?? ''}`);
    if (!m.result.refused) assert.equal(m.result.end.status, 'applied', `${what}: ${m.result.end.status_reason}`);
    assertLikeTwin(t, `${what} of wa`, m, w);
  }
  assert.deepEqual(await namingVirtual(marks, 'wa'), [], 'statements of Chopmark\'s that name a virtual column of wa, or use * on it');
});

// Fails when: neither describe nor the page tells the person or the agent that a virtual column is left out of the row images because MySQL computes it.
test('MY-R5-H1-07 (H1): describe or the change\'s page says a virtual column is computed by MySQL and not shown', async () => {
  const d = await s.agent.call('describe', {});
  const wx = d.tables.find((x: any) => x.table === 'app.wx');
  const said = JSON.stringify(wx.columns.find((c: any) => c.name === 'gen_01') ?? {});
  const page = first ? await pageText(s.browser, first) : '';
  const tells = (text: string) => /comput/i.test(text) && /\b(not|never|no)\b[^.;]*\bshow|\bhidden\b|\bleft out\b/i.test(text);
  assert.ok(tells(said) || tells(page), `neither describe (${said}) nor the page says a virtual column is computed by MySQL and not shown`);
});

// Fails when: a change sets a virtual column, gives one in an insert, or finds its row by one, or is refused with a sentence that is not true (says the column does not exist, or is not changeable for another reason).
test('MY-R5-H1-08 (H1): a change that sets a virtual column, gives one in an insert, or finds a row by one is refused, with a true sentence', async () => {
  for (const [what, op, says] of [
    ['sets one', { key: { id: '1' }, set: { gen_01: 'x' } }, /generat|virtual|comput/i],
    ['gives one in an insert', { insert: { id: '3001', k: '1', v: 'x', n: '0', gen_01: 'x' } }, /generat|virtual|comput/i],
    ['finds a row by one', { key: { gen_k: '2' }, set: { n: '9' } }, /primary key|generat|virtual|comput/i],
  ] as [string, unknown, RegExp][]) {
    const a = await s.agent.raw('propose', { table: 'app.wx', reason: 'Touch a virtual column.', operations: [op] });
    assert.ok(a.isError, `${what}: taken: ${a.text.slice(0, 200)}`);
    assert.match(a.text, /gen_(01|k)/, `${what}: the refusal names the column: ${a.text}`);
    assert.match(a.text, says, `${what}: ${a.text}`);
    assert.doesNotMatch(a.text, /has no column/, `${what}: the column is there: ${a.text}`);
  }
});

// ---- the index rule (H1): mirrors MY-S-12, MY-COLGRANT-01 and MY-S-12 (apply) --------------------

// Fails when: a column that an indexed virtual column (gen_a = UPPER(a)) or a functional index part (LOWER(b)) is computed from is changeable: writing it moves an index entry; or a column that feeds no index (d), or only a virtual column no index holds (c), is not.
test('MY-R5-H1-09 (H1): wz: a column an indexed virtual column or a functional index part reads is "part of an index" in describe and at propose; one that feeds no index changes', async () => {
  const d = await s.agent.call('describe', {});
  const cols = Object.fromEntries(d.tables.find((x: any) => x.table === 'app.wz').columns.map((c: any) => [c.name, c]));
  for (const name of ['a', 'b']) {
    assert.equal(cols[name].changeable, false, `${name}: ${JSON.stringify(cols[name])}`);
    assert.match(String(cols[name].note), /\bindex\b/, `${name}: the note gives the index as the reason: ${JSON.stringify(cols[name])}`);
    const said = await s.agent.refusal('propose', { table: 'app.wz', reason: 'Change a column an index reads.', operations: [{ key: { id: '1' }, set: { [name]: 'z9' } }] });
    assert.match(said, new RegExp(`^Operation 1: column "${name}" cannot be changed: .*\\bindex\\b`), said);
  }
  for (const name of ['c', 'd']) assert.equal(cols[name].changeable, true, `${name} feeds no index: ${JSON.stringify(cols[name])}`);
  for (const [name, value] of [['d', 'd9'], ['c', 'c9']]) {
    const ok = await s.agent.call('propose', { table: 'app.wz', reason: 'Change a column no index reads.', operations: [{ key: { id: '1' }, set: { [name]: value } }] });
    assert.equal((await within(60_000, 'the approve response', s.browser.decide(ok.change_id, 'approve', PASSPHRASE))).status, 303);
    assert.equal((await status(ok.change_id)).status, 'applied');
  }
  assert.deepEqual(await s.db.rows('SELECT a, b, c, d FROM app.wz WHERE id = 1'), [['a1', 'b1', 'c9', 'd9']]);
});

// Fails when: init grants the writer UPDATE on a column an index reads through a virtual column or a functional part, or on a virtual column.
test('MY-R5-H1-10 (H1): init grants the writer UPDATE on wz\'s columns c and d only: not on a or b (read by an index), not on a virtual column', async () => {
  const grant = (await s.db.rows(`SHOW GRANTS FOR '${WRITER}'@'localhost'`)).map((r) => r[0]!).find((g) => g.includes(' ON `app`.`wz`'));
  assert.ok(grant, 'a grant on app.wz');
  const update = /UPDATE \(([^)]*)\)/.exec(grant!)?.[1] ?? '';
  const columns = update.split(',').map((c) => c.trim().replaceAll('`', '')).filter(Boolean).sort();
  assert.deepEqual(columns, ['c', 'd'], `the writer's UPDATE columns on app.wz: ${grant}`);
});

// ---- records written by hand (as deletes.test.ts writes them) --------------------------------------

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return '{' + entries.map(([k, v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}';
}
const DIGESTED = ['format', 'engine', 'id', 'kind', 'undoOf', 'createdAt', 'database', 'table', 'reason', 'shape', 'columns', 'primaryKey', 'action', 'undoNote', 'undoSummary', 'utcTimes', 'operations', 'rows', 'documents'];
function digestOf(record: Record<string, unknown>): string {
  const content: Record<string, unknown> = {};
  for (const name of DIGESTED) if (name in record) content[name] = record[name];
  return createHash('sha256').update(canonical(content)).digest('hex');
}

// Fails when: an update of a column an indexed virtual column reads, which nobody previewed, is applied because apply checks only the columns that are themselves in an index.
test('MY-R5-H1-11 (H1): an update of wz.a (read by an indexed virtual column) written into a record by hand and approved ends stale; nothing is written', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.wz', reason: 'The record of this change is rewritten by hand.', operations: [{ key: { id: '2' }, set: { d: 'd2x' } }] });
  await s.agent.close().catch(() => {});
  await s.server.stop();
  const path = join(s.dataDir, 'changes', `${proposal.change_id}.json`);
  const record = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(digestOf(record), record.digest, 'the test computes digests as Chopmark does (A-D13)');
  const a = record.columns.findIndex((c: { name: string }) => c.name === 'a');
  assert.ok(a >= 0, 'the record names column a');
  record.reason = 'A column an index reads, written into the record by hand.';
  record.operations = [{ key: { id: '2' }, set: { a: 'a2x' } }];
  const after = [...record.rows[0].before];
  after[a] = 'a2x';
  record.rows[0].asked = { a: 'a2x' };
  record.rows[0].after = after;
  record.digest = digestOf(record);
  writeFileSync(path, JSON.stringify(record, null, 2), { mode: 0o600 });
  await restartServe(s);
  const from = (await generalLogOf(s.db, WRITER)).length;
  assert.equal((await within(60_000, 'the approve response', s.browser.decide(proposal.change_id, 'approve', PASSPHRASE))).status, 303);
  const st = await status(proposal.change_id);
  assert.equal(st.status, 'stale', JSON.stringify(st).slice(0, 400));
  assert.match(st.status_reason, /"a"/);
  assert.match(st.status_reason, /\bindex\b/);
  assert.deepEqual(await s.db.rows('SELECT a FROM app.wz WHERE id = 2'), [['a2']]);
  assert.deepEqual(await markers(s.db, proposal.change_id), []);
  const updates = (await generalLogOf(s.db, WRITER)).slice(from).filter((e) => e.command === 'Query' && /^\s*UPDATE\b/i.test(e.argument));
  assert.deepEqual(updates.map((e) => e.argument), []);
  assert.ok(readConfig(s.dataDir), 'the configuration is still there');
});
