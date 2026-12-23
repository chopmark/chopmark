// What one read costs the server, measured from outside (ruling R4-1, fix round 4: "proof duty, at the
// maximum"). The audit's method (M6, section R): mysqld's memory for the read is read from
// performance_schema: per thread, as the sum of the high-water marks of all its memory events
// (polled), and server-wide, as the rise of every memory event to its high-water mark after a
// TRUNCATE (which also counts a thread that ended between two polls); the larger counts. The
// read's server thread is "gone" when no thread of the reader runs a statement on the proof's tables.
//
//   bound, memory   256 MiB for one read; four times that for four reads at once;
//   bound, time     no thread of the read left the time limit plus the margin after the read began.
//
// The margin is 3 s. MySQL cannot be stopped inside one comparison, so a read that compares or
// selects a 20 MB value ends only when MySQL is done with that value, and how long that takes is a
// matter of the machine. The 3 s was set on a machine whose MySQL makes the reference comparison
// (below) in 1.1 s. For those reads, and only for them (`largeValue`, given at the call), the margin
// is stated in this machine's speed: 3 s times R / 1.1 s, never less than 3 s, where R is this
// machine's own time for the reference comparison, measured on the test's own server before the
// first such read starts. Every other read keeps the flat 3 s. Nothing outside the measurement
// changes the margin. R is the fastest of three runs, so that other work on the machine at that moment
// widens the margin as little as it can; it is still taken while other test files run, and a machine
// that measures 1.1 s when idle can measure more in a run beside other work.

import assert from 'node:assert/strict';
import { sleep } from '../../helpers/chopmark.ts';
import { generalLogOf, sessionsOf } from './inspect.ts';
import { REFUSED_PREFIX, statementsOf } from './narrow.ts';
import type { MysqlServer } from './mysql-server.ts';
import { READER, type MysqlScenario } from './scenario.ts';

export const MIB = 1024 * 1024;
export const MEMORY_BOUND = 256 * MIB;
/** The margin past the time limit: on the reference machine, and on every machine for a read that touches no 20 MB value. */
export const MARGIN_MS = 3000;
/** The reference machine's time for the reference comparison (docs/NOTES.md, "Stated limits of the narrow read"). */
export const REFERENCE_MS = 1100;

/** How far past its time limit a read's thread may be, and why. */
export interface Margin {
  ms: number;
  /** This machine's time for the reference comparison, when the margin was taken from it; null: the flat margin. */
  measuredMs: number | null;
}
export const FLAT_MARGIN: Margin = { ms: MARGIN_MS, measuredMs: null };

/** The margin for a read over a 20 MB value on a machine that makes the reference comparison in `measuredMs`: never less than MARGIN_MS. */
export function marginFor(measuredMs: number): number {
  if (!Number.isFinite(measuredMs) || measuredMs <= 0) throw new Error(`The time of the reference comparison must be a positive number of ms, not ${measuredMs}.`);
  return Math.round(MARGIN_MS * Math.max(1, measuredMs / REFERENCE_MS));
}

/** The margin in words, for a failed bound: the number used, and the measurement behind it if there is one. */
export function marginWords(margin: Margin): string {
  if (margin.measuredMs === null) return `${margin.ms} ms`;
  return `${margin.ms} ms, the margin for a read over a 20 MB value on this machine: its MySQL makes the reference comparison in ${Math.round(margin.measuredMs)} ms, the reference machine in ${REFERENCE_MS} ms with a margin of ${MARGIN_MS} ms`;
}

const REFERENCE_SCHEMA = 'margin_reference';

/**
 * This machine's time (ms) for the reference comparison: a 16-character "contains" that nearly
 * matches everywhere, on one value of 20,000,000 characters; the fastest of three runs after one
 * that is not timed. The fastest, because other work on the machine can only make a run slower: the
 * fastest run is the nearest to the machine's own speed, and gives the tightest margin. It runs as
 * root in a schema of its own, which Chopmark's accounts are not granted, on a connection of its own. The schema and the connection's thread are gone when it
 * returns, so nothing of it is in what a read is measured by afterwards.
 */
async function referenceTime(mysql: MysqlServer, watcher: MysqlScenario['db']): Promise<number> {
  const root = await mysql.root();
  try {
    await root.exec('SET SESSION sql_log_bin = 0');
    await root.exec(`CREATE DATABASE ${REFERENCE_SCHEMA}`);
    try {
      await root.exec(`CREATE TABLE ${REFERENCE_SCHEMA}.one (id INT PRIMARY KEY, body LONGTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci) ENGINE=InnoDB`);
      await root.exec(`INSERT INTO ${REFERENCE_SCHEMA}.one VALUES (1, REPEAT('a', 20000000))`);
      const times: number[] = [];
      for (let run = 0; run < 4; run++) {
        const started = performance.now();
        const found = await root.value(`SELECT COUNT(*) FROM ${REFERENCE_SCHEMA}.one WHERE body LIKE '%${'a'.repeat(15)}b%'`);
        if (run > 0) times.push(performance.now() - started);
        assert.equal(found, '0', 'the reference comparison matches nothing');
      }
      return Math.min(...times);
    } finally {
      await root.exec(`DROP DATABASE ${REFERENCE_SCHEMA}`);
    }
  } finally {
    await root.end();
    // The thread's memory is given back when it ends; a read measured before that would look smaller than it is.
    const deadline = Date.now() + 10_000;
    while ((await watcher.value(`SELECT CAST(COUNT(*) AS CHAR) FROM performance_schema.threads WHERE PROCESSLIST_ID = ${root.id}`)) !== '0') {
      if (Date.now() > deadline) throw new Error('The connection of the reference comparison was still on the server 10 s after it was closed.');
      await sleep(25);
    }
  }
}

const measured = new WeakMap<MysqlServer, Promise<Margin>>();

/** The margin for reads over a 20 MB value on this machine. Measured once for each server (so once in a test file), at the first call; call it before the read starts. */
export function largeValueMargin(s: MysqlScenario): Promise<Margin> {
  let margin = measured.get(s.mysql);
  if (!margin) {
    margin = referenceTime(s.mysql, s.db).then((measuredMs) => {
      const ms = marginFor(measuredMs);
      const n = (x: number) => Math.round(x).toLocaleString('en-US');
      console.log(`This machine makes the reference comparison on a 20 MB value in ${n(measuredMs)} ms (reference: ${n(REFERENCE_MS)} ms); the margin for reads over a 20 MB value is ${n(ms)} ms.`);
      return { ms, measuredMs };
    });
    measured.set(s.mysql, margin);
  }
  return margin;
}

/** Whether a read compares or selects a column that holds a 20 MB value (its margin is then this machine's); left out, it does not. */
export interface ReadKind {
  largeValue?: boolean;
}

export interface Cost {
  answers: { isError: boolean; text: string }[];
  /** ms from the reads' start until no reader thread ran a statement on the proof's tables (-1: still there a minute later). */
  goneAfter: number;
  /**
   * The larger of: the highest sum, over the reader's threads, of each thread's memory high-water marks,
   * polled; and the rise of the server's own memory events to their high-water marks while the read ran
   * (performance_schema's own tables left out). Bytes.
   */
  memory: number;
  /** The margin past the time limit these reads are held to. */
  margin: Margin;
  /** How many of the reads' statements reached the server (the reader's general log). */
  reached: number;
}

/** The reader's threads that run a statement on one of `tables` (not the watcher's process-list read). */
async function running(s: MysqlScenario, tables: RegExp): Promise<number> {
  return (await sessionsOf(s.db, READER)).filter((x) => tables.test(x.info ?? '') && !/PROCESSLIST/i.test(x.info ?? '')).length;
}

async function readerMemory(s: MysqlScenario): Promise<number> {
  return Number(
    await s.db.value(
      `SELECT CAST(COALESCE(SUM(m.HIGH_NUMBER_OF_BYTES_USED), 0) AS CHAR) FROM performance_schema.memory_summary_by_thread_by_event_name m
       JOIN performance_schema.threads t ON t.THREAD_ID = m.THREAD_ID WHERE t.PROCESSLIST_USER = '${READER}'`,
    ),
  );
}

const GLOBAL_EVENTS = "FROM performance_schema.memory_summary_global_by_event_name WHERE EVENT_NAME NOT LIKE 'memory/performance_schema/%'";

/** Resets the server-wide high-water marks and returns what each memory event holds now. */
async function globalStart(s: MysqlScenario): Promise<Map<string, number>> {
  await s.db.exec('TRUNCATE TABLE performance_schema.memory_summary_global_by_event_name');
  return new Map((await s.db.rows(`SELECT EVENT_NAME, CAST(CURRENT_NUMBER_OF_BYTES_USED AS CHAR) ${GLOBAL_EVENTS}`)).map((r) => [r[0]!, Number(r[1])]));
}

/** What the server's memory events rose by since `start`, each at its own high-water mark (bytes). A thread that is gone still counts here. */
async function globalRise(s: MysqlScenario, start: Map<string, number>): Promise<number> {
  let sum = 0;
  for (const r of await s.db.rows(`SELECT EVENT_NAME, CAST(HIGH_NUMBER_OF_BYTES_USED AS CHAR) ${GLOBAL_EVENTS}`)) sum += Math.max(0, Number(r[1]) - (start.get(r[0]!) ?? 0));
  return sum;
}

/** Sends `sql` as `count` reads at once and watches the server until they are gone. `tables`: a pattern for the tables the read names, as Chopmark writes them. */
export async function cost(s: MysqlScenario, sql: string, tables: RegExp, limitMs: number, count = 1, kind: ReadKind = {}): Promise<Cost> {
  assert.ok([...sql].length <= 4000, `the read is ${[...sql].length} characters long; the read takes 4,000`);
  const margin = kind.largeValue ? await largeValueMargin(s) : FLAT_MARGIN;
  const mark = (await generalLogOf(s.db, READER)).length;
  const before = await globalStart(s);
  const started = Date.now();
  let answered = 0;
  const replies = Array.from({ length: count }, () => s.agent.raw('read', { sql }).finally(() => answered++));
  let memory = 0;
  let goneAfter = -1;
  const giveUp = started + limitMs + margin.ms + 60_000;
  for (;;) {
    memory = Math.max(memory, await readerMemory(s));
    if (answered === count && (await running(s, tables)) === 0) {
      goneAfter = Date.now() - started;
      break;
    }
    if (Date.now() > giveUp) break;
    await sleep(25);
  }
  // A read that ends between two polls takes its thread's marks with it; the server-wide marks stay.
  memory = Math.max(memory, await globalRise(s, before));
  const answers = await Promise.all(replies.map((r) => Promise.race([r, sleep(90_000).then(() => ({ isError: true, text: 'no answer within 90 s' }))])));
  const reached = statementsOf((await generalLogOf(s.db, READER)).slice(mark)).filter((e) => /MAX_EXECUTION_TIME/.test(e.argument) && tables.test(e.argument)).length;
  return { answers, goneAfter, memory, margin, reached };
}

export function timedOut(limitMs: number): RegExp {
  return new RegExp(`^The read did not finish within its time limit of ${limitMs} ms \\(readTimeoutMs\\)`);
}

/** The two bounds of ruling R4-1 for `count` reads at once, with the margin the reads were measured under. */
export function assertBounded(c: Cost, limitMs: number, count: number, what: string): void {
  assert.ok(
    c.goneAfter >= 0 && c.goneAfter <= limitMs + c.margin.ms,
    `${what}: a thread of the read was still on the server ${c.goneAfter < 0 ? 'more than a minute' : c.goneAfter + ' ms'} after it began (time limit ${limitMs} ms + ${marginWords(c.margin)})`,
  );
  assert.ok(c.memory < MEMORY_BOUND * count, `${what}: mysqld held ${Math.round(c.memory / MIB)} MiB for ${count === 1 ? 'the read' : `the ${count} reads`} (bound ${(MEMORY_BOUND * count) / MIB} MiB)`);
}

/**
 * A read the rulings accept, at the maximum of one of their dimensions: it reaches the server, the
 * agent gets the rows or the time-limit sentence, and both bounds hold.
 */
export async function acceptedAndBounded(s: MysqlScenario, sql: string, tables: RegExp, limitMs: number, options: ReadKind & { count?: number; what: string; mustRunOut?: boolean }): Promise<Cost> {
  const count = options.count ?? 1;
  const c = await cost(s, sql, tables, limitMs, count, options);
  assert.equal(c.reached, count, `${options.what}: the rulings accept this read, but it did not reach the server: ${c.answers[0]!.text.slice(0, 300)}`);
  for (const a of c.answers) {
    if (a.isError) assert.match(a.text, timedOut(limitMs), `${options.what}: neither rows nor the time-limit sentence: ${a.text.slice(0, 300)}`);
    else assert.ok(!options.mustRunOut, `${options.what}: the read finished inside ${limitMs} ms; this case needs it to meet its limit`);
  }
  assertBounded(c, limitMs, count, options.what);
  return c;
}

/**
 * A read the rulings accept that broke a bound when it was measured (TESTCASES.md, "Seventh round",
 * "The rulings are not enough"). The ruling's own rule for it: "A read that the grammar accepts and
 * that breaks these bounds is a product defect; the grammar is cut until none exists." So either
 * Chopmark refuses it before any connection, or it reaches the server and both bounds hold. A run
 * past a bound is never tolerated.
 */
export async function cutOrBounded(s: MysqlScenario, sql: string, tables: RegExp, limitMs: number, options: ReadKind & { count?: number; what: string }): Promise<Cost> {
  const count = options.count ?? 1;
  const c = await cost(s, sql, tables, limitMs, count, options);
  if (c.reached === 0) {
    for (const a of c.answers) {
      assert.ok(a.isError, `${options.what}: answered without a statement in the reader's log`);
      assert.match(a.text, REFUSED_PREFIX, `${options.what}: ${a.text.slice(0, 300)}`);
    }
    return c;
  }
  assertBounded(c, limitMs, count, options.what);
  return c;
}
