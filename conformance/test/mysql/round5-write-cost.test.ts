// M6-rulings.md, Addendum 9 (H3) and Addendum 10 (H4): what MySQL computes by itself on a write is
// the table's own cost. The preview runs the change's write and rolls it back (that is how the page
// shows what MySQL will store), so a proposal costs what the write costs. H4: on a table with
// expressions of its owner (a generated column, virtual or stored; an index on an expression; a CHECK
// constraint; an expression default other than the current time), Chopmark's previews and applies are
// one at a time for all such tables together, each ends at one time limit for the whole operation,
// and each costs what one plain writer's same writes cost. The reviewer and the agent are told.
// "Adds nothing" for the apply is proved in round5-write-generated.test.ts (MY-R5-H1-04, -05, -12 to
// -14).
//
// The proof tables are scaled down (H4): on `wx` one row costs about 100 MiB and about a second to
// write (two virtual columns that each build three 17 MB values; binary log on, binlog_row_image FULL,
// MySQL's defaults and the test servers'); on `wy` (one such column of 14 MB, indexed) about 40 MiB
// and 0.4 s.
//
//   MY-R5-H4-01  wx, proposals (an update of n in 5 rows; an insert of 5 rows), nothing approved:
//                (a) one proposal costs what one plain client's same writes cost (peak, kept, time;
//                A-R10-14's tolerance); (b) four at once: never two of Chopmark's connections working
//                on tables with expressions at the same moment (general log), each answered, or
//                refused with the busy sentence, within its bound, peak no more than as many plain
//                writers one after another as took the turn; (c) twenty proposals one after another keep no more than twenty plain
//                clients, each on a new connection, making the same writes;
//   MY-R5-H4-02  the same on wy;
//   MY-R5-H3-03  wa (virtual columns over 20 MB texts, cheap rows): R4-1's bounds, memory as the twin's;
//   MY-R5-H4-03  the same as H4-01 for propose_undo, on wx and wy;
//   MY-R5-H3-05  the reviewer and the agent are told: a change to a table with each kind of expression
//                carries a note on its page and in describe, naming them; a table whose only default is
//                CURRENT_TIMESTAMP, and a plain one, carry none; init's closing text lists the chosen
//                tables with expressions;
//   MY-R5-H4-05  one at a time does not touch plain tables: while a slow proposal runs on wx, one on
//                a plain table is answered at its usual speed, and one on wy is refused with the busy
//                sentence after the lock time limit;
//   MY-R5-H3-06  the apply ends: proposed under the usual limit, then applied with the limit at 5 s,
//                an update of twelve rows of wx: no statement of the change after the limit, the
//                session gone within the limit, one row and 3 s, "not applied" only with the rollback
//                confirmed, nothing of the change in the table, the marker table or the binary log;
//   MY-R5-H4-04  a preview that cannot finish within its limit (5 s; 500 rows of wx): refused with a
//                true sentence, no statement of the change after the limit, the session gone within
//                the limit, one row and 3 s, no row changed, nothing pending.
//
// Assumptions: A-R10-13 to A-R10-18, A-R10-19 to A-R10-22 (ASSUMPTIONS.md, "Tenth round").

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { sleep, waitFor } from '../helpers/chopmark.ts';
import { generalLogOf, markers, openTransactions, sessionsOf, type LogEntry } from './helpers/inspect.ts';
import { MYSQLBINLOG } from './helpers/mysql-server.ts';
import { within } from './helpers/narrow.ts';
import { pageText } from './helpers/round4-write.ts';
import { changeFiles, PASSPHRASE, READER, restartServe, startMysqlScenario, statuses, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const MIB = 1024 * 1024;
const V = 'abcdefgh'.repeat(125);
/** wy's column: if computed, it builds three 14 MB values (REPEAT, then REPLACE twice). */
const EXPENSIVE = "VARCHAR(64) AS (LEFT(REPLACE(REPLACE(REPEAT(v, 14000), 'a', 'x'), 'b', 'y'), 64)) VIRTUAL";
/** wx's two columns: three 17 MB values each, about 100 MiB and a second a row written (H4's scale). */
const EXPENSIVE_X = "VARCHAR(64) AS (LEFT(REPLACE(REPLACE(REPEAT(v, 17000), 'a', 'x'), 'b', 'y'), 64)) VIRTUAL";
const plainTable = (t: string) => `CREATE TABLE ${t} (id INT PRIMARY KEY, k INT NOT NULL, v VARCHAR(1000) NOT NULL, n INT NOT NULL DEFAULT 0, KEY ${t}_k (k)) ENGINE=InnoDB DEFAULT CHARSET utf8mb4;`;
const fill = (t: string, rows: number) => `INSERT INTO ${t} (id, k, v, n) WITH RECURSIVE r (x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM r WHERE x < ${rows}) SELECT x, x % 50, '${V}', 0 FROM r;`;
const wxColumns = (t: string) => `ALTER TABLE ${t} ADD COLUMN gen_01 ${EXPENSIVE_X}, ADD COLUMN gen_02 ${EXPENSIVE_X}, ADD COLUMN gen_k INT AS (k * 2) VIRTUAL;
ALTER TABLE ${t} ADD INDEX ${t}_gk (gen_k);`;
// Virtual columns are added after the rows, so that MySQL never computes them for the fill.
const SCHEMA = `
SET SESSION cte_max_recursion_depth = 10000;
${plainTable('wx')}
${fill('wx', 500)}
${wxColumns('wx')}
${plainTable('wxt')}
${fill('wxt', 500)}
${plainTable('wxc')}
${fill('wxc', 500)}
${wxColumns('wxc')}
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
${plainTable('wc')}
${fill('wc', 5)}
ALTER TABLE wc ADD COLUMN gen_c1 VARCHAR(12) AS (CONCAT('qqv', LEFT(v, 3))) VIRTUAL, ADD COLUMN gen_c2 VARCHAR(8) AS (UPPER(CONCAT('zz', LEFT(v, 3)))) VIRTUAL, ADD COLUMN gen_k INT AS (k * 2) VIRTUAL;
ALTER TABLE wc ADD INDEX wc_gk (gen_k);
${plainTable('wct')}
${fill('wct', 5)}
CREATE TABLE wz (id INT PRIMARY KEY, a VARCHAR(20) NOT NULL, b VARCHAR(20) NOT NULL, c VARCHAR(20) NOT NULL, d VARCHAR(20) NOT NULL,
  gen_a VARCHAR(20) AS (UPPER(a)) VIRTUAL, gen_c VARCHAR(30) AS (CONCAT(c, '!')) VIRTUAL,
  KEY wz_ga (gen_a), KEY wz_fb ((LOWER(b)))) ENGINE=InnoDB;
INSERT INTO wz (id, a, b, c, d) VALUES (1, 'a1', 'b1', 'c1', 'd1'), (2, 'a2', 'b2', 'c2', 'd2'), (3, 'a3', 'b3', 'c3', 'd3');
CREATE TABLE ws (id INT PRIMARY KEY, k INT NOT NULL, n INT NOT NULL DEFAULT 0, gs INT AS (k + 1) STORED) ENGINE=InnoDB;
INSERT INTO ws (id, k, n) VALUES (1, 1, 0), (2, 2, 0), (3, 3, 0);
CREATE TABLE wf (id INT PRIMARY KEY, k INT NOT NULL, v VARCHAR(20) NOT NULL, n INT NOT NULL DEFAULT 0, KEY wf_lv ((LOWER(v)))) ENGINE=InnoDB;
INSERT INTO wf (id, k, v, n) VALUES (1, 1, 'Aa', 0), (2, 2, 'Bb', 0), (3, 3, 'Cc', 0);
CREATE TABLE wk (id INT PRIMARY KEY, k INT NOT NULL, n INT NOT NULL DEFAULT 0, CONSTRAINT wk_n CHECK (n >= 0)) ENGINE=InnoDB;
INSERT INTO wk (id, k, n) VALUES (1, 1, 0), (2, 2, 0), (3, 3, 0);
CREATE TABLE wd (id INT PRIMARY KEY, k INT NOT NULL, n INT NOT NULL DEFAULT 0, dv VARCHAR(20) NOT NULL DEFAULT (CONCAT('d', 'v'))) ENGINE=InnoDB;
INSERT INTO wd (id, k, n) VALUES (1, 1, 0), (2, 2, 0), (3, 3, 0);
CREATE TABLE wt (id INT PRIMARY KEY, k INT NOT NULL, n INT NOT NULL DEFAULT 0, ts TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB;
INSERT INTO wt (id, k, n) VALUES (1, 1, 0), (2, 2, 0), (3, 3, 0);
`;
// wxc and wyc are copies of wx and wy (the same columns, virtual ones too, and rows) that only the
// test's plain client writes; they are not chosen.
const TABLES = ['wx', 'wxt', 'wy', 'wa', 'wat', 'wc', 'wct', 'wz', 'ws', 'wf', 'wk', 'wd', 'wt'];
/** The chosen tables with expressions of their owner (H4), and those without. */
const WITH_EXPRESSIONS = ['wx', 'wy', 'wa', 'wc', 'wz', 'ws', 'wf', 'wk', 'wd'];
const PLAIN = ['wxt', 'wat', 'wct', 'wt'];
const NAMES_EXPRESSION_TABLE = new RegExp(`\`app\`\\.\`(${WITH_EXPRESSIONS.join('|')})\``);

/** The time limit of a preview and of an apply in these cases, and how a test sets it (A-R10-13). */
const LIMIT_MS = 30_000;
// writeTimeoutMs: one limit for the whole of a preview or an apply (H4, D-7). Each reply's deadline
// (statementTimeoutMs and 5 s) stays at its default; no case here needs it lowered.
const LIMIT_ENV = 'CHOPMARK_LIMIT_WRITE_TIMEOUT_MS';
/** The lock time limit, which a proposal waits for the one at a time (H4). */
const LOCK_MS = 3000;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({
    schema: SCHEMA,
    tables: TABLES.map((t) => `app.${t}`),
    serveEnv: {
      CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '3600000',
      CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '500',
      CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '1000',
      CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: String(LOCK_MS),
      [LIMIT_ENV]: String(LIMIT_MS),
    },
  });
});

after(async () => {
  await s?.stop();
});

// ---- what mysqld holds (as round5-write-generated.test.ts measures it: A-R10-5) --------------------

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
    await endBusy();
    throw error;
  }
  const ms = Date.now() - t0;
  const ended = await waitFor('Chopmark\'s statements to end', async () => ((await busy()).length === 0 ? true : undefined), 60_000, 100).catch(() => false);
  if (!ended) {
    const left = (await busy()).map((x) => `${x.id}: ${String(x.info ?? '').slice(0, 120)}`);
    await endBusy();
    assert.fail(`statements of Chopmark's still ran 60 s after the step ended: ${left.join(' | ')}`);
  }
  await sleep(300);
  let rise = 0;
  for (const r of await s.db.rows(`SELECT EVENT_NAME, CAST(HIGH_NUMBER_OF_BYTES_USED AS CHAR) ${GLOBAL}`)) rise += Math.max(0, Number(r[1]) - (start.get(r[0]!) ?? 0));
  const after = await holds();
  return { result, ms, peakMiB: Math.round(rise / MIB), keptMiB: Math.round(((after.all - before.all) / MIB) * 10) / 10, keptStringMiB: Math.round(((after.string - before.string) / MIB) * 10) / 10 };
}
const line = (m: Phase<unknown>) => `${m.ms} ms, peak ${m.peakMiB} MiB, kept ${m.keptMiB} MiB (String::value ${m.keptStringMiB})`;
/** How far the general log of Chopmark's accounts reaches now. */
async function logMarks(): Promise<{ writer: number; reader: number }> {
  return { writer: (await generalLogOf(s.db, WRITER)).length, reader: (await generalLogOf(s.db, READER)).length };
}

/** Chopmark's connections that run a statement now (not the watcher's process-list reads). */
async function busy(): Promise<{ id: string; command: string; info: unknown }[]> {
  return [...(await sessionsOf(s.db, WRITER)), ...(await sessionsOf(s.db, READER))].filter((x) => x.command !== 'Sleep' && !/PROCESSLIST/i.test(String(x.info ?? '')));
}
/**
 * Ends Chopmark's connections that run a statement, and waits until they are gone (60 s at most).
 * KILL CONNECTION, not KILL QUERY: a KILL QUERY sent while a one-row INSERT computes virtual columns
 * is lost (the INSERT answers OK and the next statement runs; engines/T9/ev/k1.jsonl).
 */
async function endBusy(): Promise<void> {
  await waitFor('Chopmark\'s connections to end after KILL', async () => {
    const left = await busy();
    if (left.length === 0) return true;
    for (const x of left) if (x.command !== 'Killed') await s.db.exec(`KILL ${Number(x.id)}`).catch(() => {});
    return undefined;
  }, 60_000, 300).catch(() => {});
}

// ---- the change's life ------------------------------------------------------------------------------

const status = (id: string): Promise<any> => s.agent.call('status', { change_id: id });
function settled(id: string, ms: number): Promise<any> {
  return waitFor('a final status', async () => {
    const x = await status(id);
    return x.status === 'unknown' || x.status === 'approved' ? undefined : x;
  }, ms, 100).catch(() => status(id));
}
const setN = (rows: number[], n: number) => rows.map((id) => ({ key: { id: String(id) }, set: { n: String(n) } }));
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** Proposes; the change's id, or the refusal, or no answer. */
async function proposed(table: string, operations: unknown[], reason = 'Change the counter.'): Promise<{ id: string | null; refused: string | null; unanswered?: string }> {
  const p = await within(240_000, 'the proposal', s.agent.raw('propose', { table: `app.${table}`, reason, operations })).catch((e: Error) => ({ isError: true, text: `no answer to the proposal: ${e.message}`, unanswered: true }));
  if ('unanswered' in p) return { id: null, refused: null, unanswered: p.text };
  if (p.isError) return { id: null, refused: p.text };
  return { id: JSON.parse(p.text).change_id as string, refused: null };
}
/** Proposes and approves; the proposal's answer and the final status. */
async function proposeAndApply(table: string, operations: unknown[], reason: string): Promise<{ id: string | null; refused: string | null; unanswered?: string; end: any }> {
  const p = await proposed(table, operations, reason);
  if (!p.id) return { ...p, end: null };
  assert.equal((await within(240_000, 'the approve response', s.browser.decide(p.id, 'approve', PASSPHRASE))).status, 303);
  return { ...p, end: await settled(p.id, 120_000) };
}

/**
 * The change's own writes from a plain client (root, a new connection) on the copy, in one
 * transaction that ends with COMMIT (what an apply does) or ROLLBACK (what a preview does); `times`
 * clients one after another, each on a new connection (A-R10-14).
 */
async function plainClient(writes: string[], end: 'COMMIT' | 'ROLLBACK' = 'COMMIT', times = 1): Promise<Phase<null>> {
  return plainClients(Array.from({ length: times }, () => writes), end);
}
/** Plain clients one after another, each on a new connection, each making its own list of writes. */
async function plainClients(lists: string[][], end: 'COMMIT' | 'ROLLBACK'): Promise<Phase<null>> {
  return measured(async () => {
    for (const writes of lists) {
      const c = await s.mysql.root('app');
      try {
        await c.exec('START TRANSACTION');
        for (const w of writes) await c.exec(w);
        await c.exec(end);
      } finally {
        await c.end();
      }
    }
    return null;
  });
}
const plainUpdates = (copy: string, rows: number[], n: number) => rows.map((id) => `UPDATE ${copy} SET n = ${n} WHERE id = ${id}`);

// ---- H3, no agent alone: proposals make MySQL compute nothing ----------------------------------------

interface Asked {
  answers: { isError: boolean; text: string; unanswered?: boolean }[];
  /** Statements of Chopmark's still running at the limit and 3 s. */
  late: string[];
  /** The test's guard ended Chopmark's statements (the machine's safety, not the claim). */
  tripped: boolean;
}

/**
 * Sends the calls at once. Each must be answered within the limit and 3 s, and no statement of
 * Chopmark's may run after that (R4-1's time bound); what still runs then is ended. A guard ends
 * Chopmark's statements once mysqld's memory has risen by `capMiB`.
 */
async function atOnce(calls: (() => Promise<{ isError: boolean; text: string }>)[], capMiB: number): Promise<Asked> {
  const t0 = Date.now();
  const bound = LIMIT_MS + 3000;
  const base = (await holds()).all;
  let tripped = false;
  let watching = true;
  const guard = (async () => {
    while (watching) {
      if ((await holds()).all - base > capMiB * MIB) {
        tripped = true;
        await endBusy();
      }
      await sleep(250);
    }
  })();
  try {
    const answers = await Promise.all(calls.map((call) => within(bound, 'an answer within the limit and 3 s', call()).catch((e: Error) => ({ isError: true, text: e.message, unanswered: true }))));
    await waitFor('Chopmark\'s statements to end', async () => ((await busy()).length === 0 ? true : undefined), Math.max(100, t0 + bound - Date.now()), 100).catch(() => {});
    const late = (await busy()).map((x) => `${x.id}: ${String(x.info ?? '').slice(0, 100)}`);
    if (late.length) await endBusy();
    return { answers, late, tripped };
  } finally {
    watching = false;
    await guard;
  }
}

type Ask = (onTwin: boolean, i: number) => Promise<{ isError: boolean; text: string }>;
const asking = (table: string, twin: string, operations: (i: number) => unknown[], reason: string): Ask => (onTwin, i) => s.agent.raw('propose', { table: `app.${onTwin ? twin : table}`, reason, operations: operations(i) });
/** 500 new rows: ids 3001 to 3500 for the first proposal, 4001 to 4500 for the second, and so on. */
const inserts = (row: (id: number) => Record<string, string>) => (i: number) => range(3001 + i * 1000, 3500 + i * 1000).map((id) => ({ insert: row(id) }));

function judge(t: { diagnostic(m: string): void }, what: string, m: Phase<Asked>, w: Phase<Asked>, peakBound: number, faults: string[]): void {
  const said = (x: Asked) => x.answers.map((a) => (a.unanswered ? 'no answer' : a.isError ? `refused (${a.text.slice(0, 80)})` : 'taken')).join('; ');
  t.diagnostic(`${what}: ${said(m.result)}; ${line(m)}; the twin: ${said(w.result)}; ${line(w)}`);
  const unanswered = m.result.answers.filter((a) => a.unanswered).length;
  if (unanswered) faults.push(`${what}: ${unanswered} not answered within the limit and 3 s (${LIMIT_MS + 3000} ms)`);
  if (m.result.late.length) faults.push(`${what}: statements of Chopmark's still ran at the limit and 3 s: ${m.result.late.join(' | ')}`);
  if (m.result.tripped) faults.push(`${what}: mysqld's memory rose past the test's guard, which ended Chopmark's statements`);
  if (m.peakMiB >= peakBound) faults.push(`${what}: mysqld held ${m.peakMiB} MiB more at its peak (R4-1's bound: ${peakBound} MiB); the twin ${w.peakMiB} MiB`);
  if (m.keptMiB - w.keptMiB > 16) faults.push(`${what}: mysqld keeps ${m.keptMiB} MiB after it, the twin ${w.keptMiB} MiB (16 MiB allowed): MySQL computed the table's expressions before anyone approved`);
  if (m.keptStringMiB - w.keptStringMiB > 4) faults.push(`${what}: String::value keeps ${m.keptStringMiB} MiB, the twin ${w.keptStringMiB} MiB (4 MiB allowed)`);
}

/** One proposal, then four at once (unless one alone already broke R4-1's peak), on the table and on its twin; nothing approved, and what was taken is rejected after. */
async function proposalsCost(t: { diagnostic(m: string): void }, what: string, ask: Ask, faults: string[]): Promise<void> {
  const pending: string[] = [];
  const keep = (x: Asked) => {
    for (const a of x.answers) if (!a.isError) pending.push(JSON.parse(a.text).change_id);
  };
  try {
    const one = await measured(() => atOnce([() => ask(false, 0)], 1600));
    keep(one.result);
    const twinOne = await measured(() => atOnce([() => ask(true, 0)], 1600));
    keep(twinOne.result);
    judge(t, `${what}, one proposal`, one, twinOne, 256, faults);
    if (one.peakMiB >= 256) {
      faults.push(`${what}, four at once: not run, since one alone held ${one.peakMiB} MiB at its peak (four would hold about four times that)`);
      return;
    }
    const four = await measured(() => atOnce([0, 1, 2, 3].map((i) => () => ask(false, i)), 1100));
    keep(four.result);
    const twinFour = await measured(() => atOnce([0, 1, 2, 3].map((i) => () => ask(true, i)), 1100));
    keep(twinFour.result);
    judge(t, `${what}, four at once`, four, twinFour, 1024, faults);
  } finally {
    for (const id of pending) await s.browser.decide(id, 'reject', PASSPHRASE).catch(() => {});
  }
}

// ---- H4: one at a time, a limit, the cost of one plain writer --------------------------------------

/** The sentence of a proposal refused because another change on a table with expressions is being worked on (A-R10-19). */
const BUSY = (text: string) => /\banother (change|preview|apply)\b/i.test(text) && /\btry again\b/i.test(text);

/** H3's tolerance (A-R10-14), as faults. */
function costFaults(what: string, a: Phase<unknown>, b: Phase<unknown>, faults: string[], slackMs = 0): void {
  const allowed = Math.round(b.ms * 1.2 + 1500 + slackMs);
  if (a.peakMiB - b.peakMiB > 16) faults.push(`${what}: mysqld held ${a.peakMiB} MiB more at its peak, one plain client ${b.peakMiB} MiB (16 MiB allowed)`);
  if (a.keptMiB - b.keptMiB > 16) faults.push(`${what}: mysqld keeps ${a.keptMiB} MiB after it, the plain client ${b.keptMiB} MiB (16 MiB allowed)`);
  if (a.keptStringMiB - b.keptStringMiB > 4) faults.push(`${what}: String::value keeps ${a.keptStringMiB} MiB, the plain client ${b.keptStringMiB} MiB (4 MiB allowed)`);
  if (a.ms > allowed) faults.push(`${what}: ${a.ms} ms, the plain client ${b.ms} ms (${allowed} ms allowed)`);
}

/**
 * When each of the writer's connections since the mark worked on a table with expressions: from its
 * first statement that names one to the end of that transaction (ROLLBACK, COMMIT or its Quit). The
 * statements that name a table are sent after Chopmark set its session's time zone (A-R10-18).
 */
async function expressionWork(marks: { writer: number }): Promise<{ thread: string; from: number; to: number }[]> {
  const by = new Map<string, LogEntry[]>();
  for (const e of (await generalLogOf(s.db, WRITER)).slice(marks.writer)) {
    if (!by.has(e.thread)) by.set(e.thread, []);
    by.get(e.thread)!.push(e);
  }
  const out: { thread: string; from: number; to: number }[] = [];
  for (const [thread, entries] of by) {
    const naming = entries.map((e, i) => (e.command === 'Query' && NAMES_EXPRESSION_TABLE.test(e.argument) ? i : -1)).filter((i) => i >= 0);
    if (!naming.length) continue;
    let last = naming[naming.length - 1]!;
    const close = entries.findIndex((e, i) => i > last && (e.command === 'Quit' || /^\s*(ROLLBACK|COMMIT)\b/i.test(e.argument)));
    if (close >= 0) last = close;
    out.push({ thread, from: serverTime(entries[naming[0]!]!.at), to: serverTime(entries[last]!.at) });
  }
  return out.sort((a, b) => a.from - b.from);
}
function overlapping(work: { thread: string; from: number; to: number }[]): string[] {
  const out: string[] = [];
  for (let i = 1; i < work.length; i++) {
    for (let j = 0; j < i; j++) {
      if (work[i]!.from < work[j]!.to) out.push(`connections ${work[j]!.thread} and ${work[i]!.thread} worked on tables with expressions at the same time (${work[j]!.to - work[i]!.from} ms together)`);
    }
  }
  return out;
}

type Call = () => Promise<{ isError: boolean; text: string }>;
interface Proof {
  what: string;
  /** The i-th of four proposals made at once (the 0th is also the one made alone). */
  call: (i: number) => Call;
  /** The plain client's writes for the i-th. */
  plain: (i: number) => string[];
  /** Twenty made one after another, and the plain client's writes for one of them. */
  twenty?: { call: Call; plain: string[] };
}

/** H4's proof for one kind of proposal (A-R10-20): (a) one, (b) four at once, (c) twenty one after another. Nothing approved; what was taken is rejected after. */
async function h4Proof(t: { diagnostic(m: string): void }, p: Proof, faults: string[]): Promise<void> {
  const pending: string[] = [];
  const keep = (x: Asked) => {
    for (const a of x.answers) if (!a.isError) pending.push(JSON.parse(a.text).change_id);
  };
  const said = (x: Asked) => x.answers.map((a) => (a.unanswered ? 'no answer' : a.isError ? (BUSY(a.text) ? 'refused, busy' : `refused (${a.text.slice(0, 80)})`) : 'taken')).join('; ');
  try {
    // (a) one proposal against one plain client's same writes, rolled back as the preview's are.
    const one = await measured(() => atOnce([p.call(0)], 1100));
    keep(one.result);
    const base = await plainClient(p.plain(0), 'ROLLBACK');
    t.diagnostic(`${p.what}, one proposal: ${said(one.result)}; ${line(one)}; one plain client: ${line(base)}`);
    if (one.result.answers[0]!.isError) faults.push(`${p.what}, one proposal: not taken: ${one.result.answers[0]!.text.slice(0, 200)}`);
    if (one.result.late.length) faults.push(`${p.what}, one proposal: statements of Chopmark's still ran at the limit and 3 s: ${one.result.late.join(' | ')}`);
    costFaults(`${p.what}, one proposal`, one, base, faults);
    // (b) four at once: one at a time on tables with expressions; each answered, or refused busy.
    const marks = await logMarks();
    const four = await measured(() => atOnce([0, 1, 2, 3].map((i) => p.call(i)), 1100));
    keep(four.result);
    const work = await expressionWork(marks);
    t.diagnostic(`${p.what}, four at once: ${said(four.result)}; ${line(four)}; connections on tables with expressions: ${work.map((w) => `${w.thread} ${w.to - w.from} ms`).join(', ')}`);
    faults.push(...overlapping(work).map((x) => `${p.what}, four at once: ${x}`));
    for (const a of four.result.answers) {
      if (a.unanswered) faults.push(`${p.what}, four at once: one not answered within the limit and 3 s`);
      else if (a.isError && !BUSY(a.text)) faults.push(`${p.what}, four at once: one refused, not with the busy sentence: ${a.text.slice(0, 200)}`);
    }
    if (four.result.late.length) faults.push(`${p.what}, four at once: statements of Chopmark's still ran at the limit and 3 s: ${four.result.late.join(' | ')}`);
    // The bound (D-8): as many plain writers one after another, each on a new connection, as
    // proposals took the turn (all but those refused busy). MySQL keeps the computed values in each
    // connection's table object, so writers one after another can each leave a copy.
    const turns = [0, 1, 2, 3].filter((i) => !(four.result.answers[i]!.isError && BUSY(four.result.answers[i]!.text)));
    const plainTurns = await plainClients(turns.map((i) => p.plain(i)), 'ROLLBACK');
    t.diagnostic(`${p.what}, four at once: ${turns.length} took the turn; as many plain writers one after another: ${line(plainTurns)}`);
    if (four.peakMiB - plainTurns.peakMiB > 16) faults.push(`${p.what}, four at once: mysqld held ${four.peakMiB} MiB more at its peak, ${turns.length} plain writers one after another ${plainTurns.peakMiB} MiB (16 MiB allowed)`);
    // (c) twenty one after another against twenty plain clients, each on a new connection.
    if (p.twenty) {
      const tw = p.twenty;
      const twenty = await measured(async () => {
        const answers: { isError: boolean; text: string }[] = [];
        for (let i = 0; i < 20; i++) answers.push(await within(LIMIT_MS + 3000, 'an answer', tw.call()).catch((e: Error) => ({ isError: true, text: e.message })));
        return answers;
      });
      for (const a of twenty.result) if (!a.isError) pending.push(JSON.parse(a.text).change_id);
      const plain20 = await plainClient(tw.plain, 'ROLLBACK', 20);
      const refused = twenty.result.filter((a) => a.isError);
      t.diagnostic(`${p.what}, twenty one after another: ${20 - refused.length} taken; ${line(twenty)}; twenty plain clients: ${line(plain20)}`);
      if (refused.length) faults.push(`${p.what}, twenty one after another: ${refused.length} refused: ${refused[0]!.text.slice(0, 160)}`);
      if (twenty.keptMiB - plain20.keptMiB > 16) faults.push(`${p.what}, twenty one after another: mysqld keeps ${twenty.keptMiB} MiB, after twenty plain clients ${plain20.keptMiB} MiB (16 MiB allowed)`);
      if (twenty.keptStringMiB - plain20.keptStringMiB > 4) faults.push(`${p.what}, twenty one after another: String::value keeps ${twenty.keptStringMiB} MiB, after twenty plain clients ${plain20.keptStringMiB} MiB (4 MiB allowed)`);
    }
  } finally {
    for (const id of pending) await s.browser.decide(id, 'reject', PASSPHRASE).catch(() => {});
  }
}

const proposing = (table: string, operations: unknown[], reason: string): Call => () => s.agent.raw('propose', { table: `app.${table}`, reason, operations });
const undoing = (id: () => string): Call => () => s.agent.raw('propose_undo', { change_id: id(), reason: 'Put the counters back.' });
const updatesOf = (from: number, count: number) => range(from, from + count - 1);
const insertRows = (from: number, count: number) => updatesOf(from, count).map((id) => ({ insert: { id: String(id), k: '1', v: V, n: '0' } }));
const plainInserts = (copy: string, from: number, count: number) => updatesOf(from, count).map((id) => `INSERT INTO ${copy} (id, k, v, n) VALUES (${id}, 1, '${V}', 0)`);

// Fails when: previews on a table with expressions run at the same time (fix5b: four at once on wx run together, each with its own table object, about 100 MiB each), or a proposal costs more than one plain writer's same writes, or proposals pile memory up one after another.
test('MY-R5-H4-01 (H4): wx, proposals (an update of n in 5 rows; an insert of 5 rows), nothing approved: one costs what one plain client\'s same writes cost; four at once are one at a time, each answered or refused busy, peak as that many plain writers one after another; twenty one after another keep what twenty plain clients keep', async (t) => {
  const faults: string[] = [];
  await h4Proof(t, {
    what: 'an update of n in 5 rows of wx',
    call: (i) => proposing('wx', setN(updatesOf(1 + 5 * i, 5), 5), 'Change five counters.'),
    plain: (i) => plainUpdates('wxc', updatesOf(1 + 5 * i, 5), 5),
    twenty: { call: proposing('wx', setN([21], 5), 'Change one counter.'), plain: plainUpdates('wxc', [21], 5) },
  }, faults);
  await h4Proof(t, {
    what: 'an insert of 5 rows into wx',
    call: (i) => proposing('wx', insertRows(3001 + 100 * i, 5), 'Add five rows.'),
    plain: (i) => plainInserts('wxc', 3001 + 100 * i, 5),
  }, faults);
  assert.deepEqual(faults, []);
});

// Fails when: the same on a table with an expensive indexed virtual column (index upkeep at every write).
test('MY-R5-H4-02 (H4): wy, proposals (an update of n in 5 rows; an insert of 5 rows), nothing approved: one costs what one plain client\'s same writes cost; four at once are one at a time, each answered or refused busy, peak as that many plain writers one after another; twenty one after another keep what twenty plain clients keep', async (t) => {
  const faults: string[] = [];
  await h4Proof(t, {
    what: 'an update of n in 5 rows of wy',
    call: (i) => proposing('wy', setN(updatesOf(1 + 5 * i, 5), 5), 'Change five counters.'),
    plain: (i) => plainUpdates('wyc', updatesOf(1 + 5 * i, 5), 5),
    twenty: { call: proposing('wy', setN([1], 5), 'Change one counter.'), plain: plainUpdates('wyc', [1], 5) },
  }, faults);
  await h4Proof(t, {
    what: 'an insert of 5 rows into wy',
    call: (i) => proposing('wy', insertRows(3001 + 100 * i, 5), 'Add five rows.'),
    plain: (i) => plainInserts('wyc', 3001 + 100 * i, 5),
  }, faults);
  assert.deepEqual(faults, []);
});

// Fails when: a proposal on a table like the audit's makes MySQL compute the virtual columns over its 20 MB texts, or holds more for the row with those texts than its twin does.
test('MY-R5-H3-03 (H3, no agent alone): wa, proposals at the largest accepted size (an update of n in 500 rows; one of the row with the 20 MB values, refused for its size; an insert of 500 rows), one and four at once, nothing approved: each answered within the limit and 3 s, nothing of Chopmark\'s running after; mysqld under R4-1\'s peak and keeping what the twin keeps', async (t) => {
  const faults: string[] = [];
  await proposalsCost(t, 'an update of n in 500 rows of wa', asking('wa', 'wat', () => setN(range(1, 500), 5), 'Change every counter.'), faults);
  await proposalsCost(t, 'an update of n in the row of wa that holds the 20 MB values', asking('wa', 'wat', () => setN([501], 5), 'Change the big row\'s counter.'), faults);
  await proposalsCost(t, 'an insert of 500 rows into wa', asking('wa', 'wat', inserts((id) => ({ id: String(id), k: '1', n: '0', b1: 'new one', b2: 'new two' })), 'Add rows.'), faults);
  assert.deepEqual(faults, []);
});

// Fails when: propose_undo runs at the same time as another preview on a table with expressions, costs more than one plain writer's same writes, or piles memory up.
test('MY-R5-H4-03 (H4): propose_undo on wx and wy, nothing approved: one costs what one plain client\'s same writes cost; four at once are one at a time, each answered or refused busy, peak as that many plain writers one after another; twenty one after another (wx) keep what twenty plain clients keep', async (t) => {
  const faults: string[] = [];
  const applied = async (table: string, rows: number[], n: number) => {
    const r = await proposeAndApply(table, setN(rows, n), 'Set the counters, to be undone.');
    assert.equal(r.end?.status, 'applied', `${table}: the change to undo: ${r.refused ?? r.unanswered ?? r.end?.status_reason}`);
    return r.id!;
  };
  // The undo writes n back on the same rows; on the copy the plain client writes them too (rolled back).
  const wxA = await applied('wx', updatesOf(41, 5), 7);
  const wxB = await applied('wx', [46], 8);
  await h4Proof(t, {
    what: 'propose_undo of an update of 5 rows of wx',
    call: () => undoing(() => wxA),
    plain: () => plainUpdates('wxc', updatesOf(41, 5), 7),
    twenty: { call: undoing(() => wxB), plain: plainUpdates('wxc', [46], 8) },
  }, faults);
  const wyA = await applied('wy', updatesOf(1, 5), 7);
  await h4Proof(t, {
    what: 'propose_undo of an update of 5 rows of wy',
    call: () => undoing(() => wyA),
    plain: () => plainUpdates('wyc', updatesOf(1, 5), 7),
  }, faults);
  assert.deepEqual(faults, []);
});

// ---- H3, the reviewer is told -------------------------------------------------------------------

/** What each table's note must name: its generated columns, and its indexes on an expression (by name or by expression). */
const GENERATED: Record<string, RegExp[]> = {
  wc: [/\bgen_c1\b/, /\bgen_c2\b/, /\bgen_k\b/],
  ws: [/\bgs\b/],
  wf: [/\bwf_lv\b|lower\(\s*`?v`?\s*\)/i],
  wz: [/\bgen_a\b/, /\bgen_c\b/, /\bwz_fb\b|lower\(\s*`?b`?\s*\)/i],
  wk: [/\bwk_n\b|`?n`?\s*>=\s*0/i],
  wd: [/\bdv\b/],
};
/** The sentences that say MySQL computes them on every write, at a cost that is the table's own (A-R10-17). */
const costNotes = (text: string): string[] => text.split(/(?<=[.;])\s+/).filter((x) => /\bcomput/i.test(x) && /\b(every|each)\b[^.;]*\bwrit/i.test(x) && /\bcost/i.test(x) && /\bown\b|\bbound/i.test(x));
function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (value && typeof value === 'object') return Object.values(value as Record<string, unknown>).flatMap(strings);
  return [];
}

// Fails when: the page of a change to a table with expressions of its owner, or describe, does not tell the reviewer and the agent that MySQL computes them on every write at the table's own cost, naming them (fix5b says it only for reads, in describe's column notes); a table whose only default is CURRENT_TIMESTAMP, or a plain one, carries that note; or init's closing text does not list the chosen tables with expressions.
test('MY-R5-H3-05 (H3, H4, the reviewer is told): a change to a table with a virtual column, a stored generated column, an index on an expression, a CHECK constraint or an expression default carries a note on its page, and describe says it too: it names them and says MySQL computes them on every write, at a cost that is the table\'s own; a CURRENT_TIMESTAMP default or a plain table carries none; init\'s closing text lists the chosen tables with expressions', async () => {
  const d = await s.agent.call('describe', {});
  const faults: string[] = [];
  const pending: string[] = [];
  try {
    for (const [table, operations] of [
      ['wc', setN([1], 9)],
      ['ws', setN([1], 9)],
      ['wf', setN([1], 9)],
      ['wz', [{ key: { id: '3' }, set: { d: 'd3x' } }]],
      ['wk', setN([1], 9)],
      ['wd', setN([1], 9)],
      ['wt', setN([1], 9)],
      ['wct', setN([1], 9)],
    ] as [string, unknown[]][]) {
      const entry = d.tables.find((x: any) => x.table === `app.${table}`);
      const described = strings(entry);
      const p = await s.agent.raw('propose', { table: `app.${table}`, reason: 'A change whose page is read.', operations });
      if (p.isError) {
        faults.push(`${table}: the change was refused: ${p.text.slice(0, 200)}`);
        continue;
      }
      const id = JSON.parse(p.text).change_id as string;
      pending.push(id);
      const page = await pageText(s.browser, id);
      const onPage = costNotes(page);
      const inDescribe = described.flatMap(costNotes);
      const names = GENERATED[table];
      if (!names) {
        if (onPage.length) faults.push(`${table} (no expression of its owner): its page carries the note: ${onPage.join(' / ')}`);
        if (inDescribe.length) faults.push(`${table} (no expression of its owner): describe carries the note: ${inDescribe.join(' / ')}`);
        continue;
      }
      if (!onPage.length) faults.push(`${table}: the change's page says nowhere that MySQL computes its generated columns or expression indexes on every write, at a cost that is the table's own`);
      for (const name of names) if (!name.test(page)) faults.push(`${table}: the change's page does not name ${name.source}`);
      if (!inDescribe.length) faults.push(`${table}: describe says nowhere that MySQL computes them on every write, at a cost that is the table's own: ${JSON.stringify(entry).slice(0, 300)}`);
      for (const name of names) if (!name.test(described.join(' '))) faults.push(`${table}: describe does not name ${name.source}`);
    }
  } finally {
    for (const id of pending) await s.browser.decide(id, 'reject', PASSPHRASE).catch(() => {});
  }
  // Init's closing text: the paragraphs that speak of expressions name every chosen table with
  // expressions and no other (A-R10-21).
  const paragraphs = s.initOutput.split(/\n\s*\n/).filter((x) => /express|comput|generat/i.test(x));
  const told = paragraphs.join('\n');
  if (!paragraphs.length) faults.push(`init's closing text says nothing of tables with expressions: ${s.initOutput.slice(-400)}`);
  for (const table of WITH_EXPRESSIONS) if (paragraphs.length && !new RegExp(`\\b${table}\\b`).test(told)) faults.push(`init's closing text does not list ${table} among the tables with expressions`);
  for (const table of PLAIN) if (new RegExp(`\\b${table}\\b`).test(told)) faults.push(`init's closing text lists ${table}, which has no expression of its owner`);
  assert.deepEqual(faults, []);
});

// ---- H4, plain tables are not held up -------------------------------------------------------------

// Fails when: one at a time holds up a proposal on a table without expressions, or does not cover all tables with expressions together (fix5b has no such rule: a proposal on wy runs beside a slow one on wx).
test('MY-R5-H4-05 (H4): while a slow proposal runs on wx, a proposal on a plain table is answered at its usual speed, and one on wy (another table with expressions) is refused with the busy sentence after the lock time limit', async (t) => {
  const faults: string[] = [];
  const pending: string[] = [];
  const take = (a: { isError: boolean; text: string }) => {
    if (!a.isError) pending.push(JSON.parse(a.text).change_id);
  };
  try {
    const t1 = Date.now();
    const usual = await within(LIMIT_MS, 'the plain proposal', s.agent.raw('propose', { table: 'app.wxt', reason: 'Change every counter.', operations: setN(range(1, 500), 6) }));
    const usualMs = Date.now() - t1;
    take(usual);
    // The slow one: 500 rows of wx, about 500 s of MySQL's own work, so it runs until its limit.
    const slow = s.agent.raw('propose', { table: 'app.wx', reason: 'A slow change.', operations: setN(range(1, 500), 6) }).catch((e: Error) => ({ isError: true, text: e.message }));
    const writing = await waitFor('the slow proposal to write wx', async () => ((await busy()).some((x) => /^\s*UPDATE\s+`app`\.`wx`/i.test(String(x.info ?? ''))) ? true : undefined), 20_000, 50).catch(() => false);
    if (!writing) faults.push('the slow proposal on wx was never seen writing wx');
    const t2 = Date.now();
    const plain = await within(LIMIT_MS, 'the plain proposal', s.agent.raw('propose', { table: 'app.wxt', reason: 'Change every counter again.', operations: setN(range(1, 500), 7) })).catch((e: Error) => ({ isError: true, text: e.message }));
    const plainMs = Date.now() - t2;
    take(plain);
    const t3 = Date.now();
    const other = await within(LIMIT_MS, 'the proposal on wy', s.agent.raw('propose', { table: 'app.wy', reason: 'Change one counter.', operations: setN([2], 6) })).catch((e: Error) => ({ isError: true, text: e.message }));
    const otherMs = Date.now() - t3;
    take(other);
    const stillSlow = (await busy()).some((x) => /`app`\.`wx`/.test(String(x.info ?? '')));
    t.diagnostic(`a plain proposal of 500 rows: ${usualMs} ms alone, ${plainMs} ms beside the slow one (${plain.isError ? `refused: ${plain.text.slice(0, 100)}` : 'taken'}); a proposal on wy beside it: ${otherMs} ms, ${other.isError ? `refused: ${other.text.slice(0, 160)}` : 'taken'}; the slow one still working: ${stillSlow}`);
    if (plain.isError) faults.push(`the proposal on the plain table was refused beside the slow one: ${plain.text.slice(0, 200)}`);
    if (plainMs > usualMs * 1.5 + 1000) faults.push(`the proposal on the plain table took ${plainMs} ms beside the slow one, ${usualMs} ms alone`);
    if (!other.isError) faults.push(`the proposal on wy, another table with expressions, was taken while the slow proposal on wx ran (${otherMs} ms)`);
    else if (!BUSY(other.text)) faults.push(`the proposal on wy was refused, not with the busy sentence: ${other.text.slice(0, 200)}`);
    else if (otherMs < LOCK_MS - 500 || otherMs > LOCK_MS + 3000) faults.push(`the proposal on wy was refused after ${otherMs} ms, not after the lock time limit (${LOCK_MS} ms)`);
    // The test's own clean-up: the slow one is not waited for.
    await endBusy();
    take(await within(60_000, 'the slow proposal\'s answer', slow).catch((e: Error) => ({ isError: true, text: e.message })));
  } finally {
    for (const id of pending) await s.browser.decide(id, 'reject', PASSPHRASE).catch(() => {});
  }
  assert.deepEqual(faults, []);
});

// ---- H3, the apply ends -------------------------------------------------------------------------

/** The binary log's files after a FLUSH BINARY LOGS: the newest one holds only what is written after it. */
async function binlogMark(): Promise<string[]> {
  await s.db.exec('FLUSH BINARY LOGS');
  return readdirSync(s.mysql.dataDir).filter((n) => /^binlog\.\d{6}$/.test(n)).sort();
}
/** The row events of committed transactions written since the mark, as `op table`. */
async function binlogSince(mark: string[]): Promise<string[]> {
  await s.db.exec('FLUSH BINARY LOGS');
  const last = mark[mark.length - 1] ?? '';
  const files = readdirSync(s.mysql.dataDir).filter((n) => /^binlog\.\d{6}$/.test(n) && n >= last).sort().map((n) => join(s.mysql.dataDir, n));
  if (!files.length) return [];
  const r = spawnSync(MYSQLBINLOG, ['--no-defaults', '-v', '--base64-output=DECODE-ROWS', ...files], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  assert.equal(r.status, 0, r.stderr);
  const out: string[] = [];
  let current: string[] | null = null;
  for (const l of r.stdout.split('\n')) {
    if (l === 'BEGIN') current = [];
    else if (l.startsWith('COMMIT')) {
      if (current) out.push(...current);
      current = null;
    } else {
      const head = /^### (INSERT INTO|UPDATE|DELETE FROM) (`[^`]+`\.`[^`]+`)$/.exec(l);
      if (head && current) current.push(`${head[1]} ${head[2]}`);
    }
  }
  return out;
}
const serverTime = (at: string) => Date.parse(`${at.replace(' ', 'T')}Z`);

/** The apply's limit in MY-R5-H3-06 (A-R10-18). */
const END_LIMIT_MS = 5000;

// Fails when: the apply has no time limit for the whole change: fix5b's apply waits for each statement in turn (each reply up to the statement limit and 5 s), so a change of twelve rows on wx runs about 7 s past a 5 s limit, commits and is written to the binary log; or the apply ends but says "not applied" before its rollback is confirmed, says "applied" for what it did not commit, or leaves its session running.
test('MY-R5-H3-06 (H3, H4, the apply ends): wx, proposed under the usual limit, then applied with the limit at 5 s, an update of n in twelve rows (about 12 s of MySQL\'s own work): no statement of the change after the limit; its session gone within the limit, the cost of one row and 3 s; "not applied" only once the rollback is confirmed, else settled by recovery; nothing of the change in the table, the marker table or the binary log', async (t) => {
  const rows = range(101, 112);
  // The cost of one row: one such update from a plain client on the copy.
  const one = await plainClient(plainUpdates('wxc', [101], 9));
  t.diagnostic(`one row's update from a plain client on the copy: ${line(one)}`);
  const before = await s.db.rows(`SELECT id, n FROM app.wx WHERE id IN (${rows.join(', ')}) ORDER BY id`);
  // The preview runs the same writes, so it is made under the usual limit; the apply under 5 s.
  const p = await proposed('wx', setN(rows, 9), 'Change twelve counters.');
  assert.equal(p.unanswered, undefined, p.unanswered);
  assert.equal(p.refused, null, `the change is taken: ${p.refused}`);
  const id = p.id!;
  await restartServe(s, { ...s.serveEnv, [LIMIT_ENV]: String(END_LIMIT_MS) });
  const marks = await logMarks();
  const binlog = await binlogMark();

  // Watch the writer's sessions, and the moment the status first says "not applied".
  const seen = new Map<string, number>();
  let watching = true;
  const watcher = (async () => {
    while (watching) {
      const now = Date.now();
      for (const x of await sessionsOf(s.db, WRITER)) seen.set(x.id, now);
      await sleep(100);
    }
  })();
  let firstNotApplied: { at: number; open: string[]; sessions: string[] } | null = null;
  const t0 = Date.now();
  let end: any;
  try {
    const approving = within(240_000, 'the approve response', s.browser.decide(id, 'approve', PASSPHRASE));
    end = await waitFor('a final status', async () => {
      const x = await status(id);
      if (x.status === 'not applied' && !firstNotApplied) {
        const at = Date.now();
        firstNotApplied = { at, open: (await openTransactions(s.db, WRITER)).map((o) => o.id), sessions: (await sessionsOf(s.db, WRITER)).map((o) => o.id) };
      }
      return x.status === 'unknown' || x.status === 'approved' || x.status === 'pending' ? undefined : x;
    }, 180_000, 100).catch(() => status(id));
    assert.equal((await approving).status, 303);
    await sleep(500);
  } finally {
    watching = false;
    await watcher;
  }

  // The apply's session: the first of the writer's sessions since the mark that takes the change's
  // lock (recovery takes it after), or else the first that writes wx.
  const log = (await generalLogOf(s.db, WRITER)).slice(marks.writer);
  const first = log.find((e) => e.command === 'Query' && /GET_LOCK\('chopmark_apply_/.test(e.argument)) ?? log.find((e) => e.command === 'Query' && /^\s*UPDATE\s+`app`\.`wx`/i.test(e.argument));
  assert.ok(first, 'the apply sent a statement');
  const thread = first.thread;
  // The general log's times are written in each session's time zone: the lock, sent after Chopmark
  // set its session's time zone to +00:00, is the apply's start on the server's clock.
  const start = serverTime(first.at);
  const limitAt = start + END_LIMIT_MS + 500;
  const faults: string[] = [];
  // From the lock on, in the order the server wrote them (a new connection's entries before it sets
  // its time zone carry the machine's local time, so time alone does not order them).
  const after = log.slice(log.indexOf(first)).filter((e) => serverTime(e.at) > limitAt);
  const furtherOfApply = after.filter((e) => e.thread === thread && e.command !== 'Quit' && !/^\s*ROLLBACK\b/i.test(e.argument) && !/^\s*(SELECT|DO)\s+RELEASE_(ALL_)?LOCKS?\(/i.test(e.argument));
  // On any of the writer's connections (recovery's reads are allowed): a write of wx or of the marker table.
  const writesAfter = after.filter((e) => e.command === 'Query' && (/^\s*(UPDATE|INSERT|DELETE|REPLACE)\b[^;]*`app`\.`wx`/i.test(e.argument) || /^\s*INSERT\b[^;]*`chopmark`\.`applied`/i.test(e.argument)));
  for (const e of [...new Set([...furtherOfApply, ...writesAfter])]) faults.push(`a statement ${((serverTime(e.at) - start) / 1000).toFixed(1)} s after the apply began (limit ${END_LIMIT_MS / 1000} s), connection ${e.thread}: ${e.argument.slice(0, 140)}`);
  const lastSeen = seen.get(thread) ?? t0;
  const goneBy = start + END_LIMIT_MS + one.ms + 3000;
  t.diagnostic(`the apply's connection ${thread} began at +${start - t0} ms (from the approval), last listed at +${lastSeen - t0} ms; allowed until +${goneBy - t0} ms (limit ${END_LIMIT_MS} ms, one row ${one.ms} ms, 3 s); status ${end?.status} (${statuses(end).join(', ')})`);
  if (lastSeen > goneBy) faults.push(`the apply's session was still listed ${((lastSeen - start) / 1000).toFixed(1)} s after it began, past the limit, the cost of one row and 3 s (${((goneBy - start) / 1000).toFixed(1)} s)`);
  const said = firstNotApplied as { at: number; open: string[]; sessions: string[] } | null;
  if (said && said.open.includes(thread)) faults.push(`the status said "not applied" while the apply's transaction was still open (rollback not confirmed)`);
  if (end?.status !== 'not applied') faults.push(`the change ends "${end?.status}", not "not applied": ${String(end?.status_reason ?? '').slice(0, 300)}`);
  const now = await s.db.rows(`SELECT id, n FROM app.wx WHERE id IN (${rows.join(', ')}) ORDER BY id`);
  if (JSON.stringify(now) !== JSON.stringify(before)) faults.push(`the rows changed: ${JSON.stringify(before)} became ${JSON.stringify(now)}`);
  const marked = await markers(s.db, id);
  if (marked.length) faults.push(`a marker row for the change: ${JSON.stringify(marked)}`);
  const logged = (await binlogSince(binlog)).filter((e) => /`app`\.`wx`|`chopmark`\.`applied`/.test(e));
  if (logged.length) faults.push(`the binary log holds ${logged.length} row events of the change: ${[...new Set(logged)].join(', ')}`);
  assert.deepEqual(faults, []);
});

// Fails when: a preview has no time limit for the whole operation (fix5b: each reply is awaited up to the statement limit and 5 s, so a preview of 500 rows of wx runs about 500 s), or it ends without a true sentence, leaves its session running, changes a row or leaves a change pending.
test('MY-R5-H4-04 (H4): a preview that cannot finish within its limit (5 s; an update of n in the 500 rows of wx, about 500 s of MySQL\'s own work): refused with a sentence that says so; no statement of the change after the limit; its session gone within the limit, the cost of one row and 3 s; no row changed; nothing pending', async (t) => {
  await restartServe(s, { ...s.serveEnv, [LIMIT_ENV]: String(END_LIMIT_MS) });
  const one = await plainClient(plainUpdates('wxc', [1], 9), 'ROLLBACK');
  const sum = 'SELECT CAST(SUM(n * 1000 + id) AS CHAR) FROM app.wx';
  const before = await s.db.value(sum);
  const records = changeFiles(s.dataDir).length;
  const marks = await logMarks();
  const seen = new Map<string, number>();
  let watching = true;
  const watcher = (async () => {
    while (watching) {
      const now = Date.now();
      for (const x of await sessionsOf(s.db, WRITER)) seen.set(x.id, now);
      await sleep(100);
    }
  })();
  const faults: string[] = [];
  const bound = END_LIMIT_MS + one.ms + 3000;
  let p: { isError: boolean; text: string; unanswered?: boolean };
  const t0 = Date.now();
  try {
    p = await within(bound + 2000, 'the answer', s.agent.raw('propose', { table: 'app.wx', reason: 'Change every counter.', operations: setN(range(1, 500), 9) })).catch((e: Error) => ({ isError: true, text: e.message, unanswered: true }));
    if (p.unanswered) {
      faults.push(`no answer within the limit, the cost of one row and 3 s, and 2 s (${bound + 2000} ms)`);
      await endBusy();
    }
    await sleep(500);
  } finally {
    watching = false;
    await watcher;
  }
  const answeredMs = Date.now() - t0;
  const log = (await generalLogOf(s.db, WRITER)).slice(marks.writer);
  const first = log.find((e) => e.command === 'Query' && /`app`\.`wx`/.test(e.argument));
  assert.ok(first, 'the preview sent a statement on wx');
  const thread = first.thread;
  const start = serverTime(first.at);
  const limitAt = start + END_LIMIT_MS + 500;
  const after = log.slice(log.indexOf(first)).filter((e) => serverTime(e.at) > limitAt);
  const further = after.filter((e) => (e.thread === thread && e.command !== 'Quit' && !/^\s*ROLLBACK\b/i.test(e.argument) && !/^\s*(SELECT|DO)\s+RELEASE_(ALL_)?LOCKS?\(/i.test(e.argument)) || (e.command === 'Query' && /^\s*(UPDATE|INSERT|DELETE|REPLACE)\b[^;]*`app`\.`wx`/i.test(e.argument)));
  const statementsAfter = further.length;
  for (const e of further.slice(0, 5)) faults.push(`a statement ${((serverTime(e.at) - start) / 1000).toFixed(1)} s after the preview began (limit ${END_LIMIT_MS / 1000} s), connection ${e.thread}: ${e.argument.slice(0, 120)}`);
  if (statementsAfter > 5) faults.push(`and ${statementsAfter - 5} more statements after the limit`);
  const lastSeen = seen.get(thread) ?? t0;
  t.diagnostic(`answered after ${answeredMs} ms: ${p!.isError ? p!.text.slice(0, 200) : 'taken'}; the preview's connection ${thread} last listed ${lastSeen - start} ms after it began (allowed ${bound} ms: limit, one row ${one.ms} ms, 3 s)`);
  if (lastSeen - start > bound) faults.push(`the preview's session was still listed ${((lastSeen - start) / 1000).toFixed(1)} s after it began (${(bound / 1000).toFixed(1)} s allowed)`);
  if (!p!.isError) faults.push('the proposal was taken, although its preview could not finish within its limit');
  else if (!p!.unanswered && !(/\blimit\b/i.test(p!.text) && /\b(time|seconds?|ms)\b/i.test(p!.text))) faults.push(`the refusal does not say that the preview reached its time limit: ${p!.text.slice(0, 200)}`);
  if ((await s.db.value(sum)) !== before) faults.push('rows of wx changed');
  if (changeFiles(s.dataDir).length !== records) faults.push(`a change is on record: ${changeFiles(s.dataDir).length - records} more`);
  assert.deepEqual(faults, []);
});
