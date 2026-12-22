// What one read costs the server, measured from outside (ruling R4-1, fix round 4: "proof duty, at the
// maximum"). The audit's method (M6, section R): mysqld's memory for the read is read from
// performance_schema: per thread, as the sum of the high-water marks of all its memory events
// (polled), and server-wide, as the rise of every memory event to its high-water mark after a
// TRUNCATE (which also counts a thread that ended between two polls); the larger counts. The
// read's server thread is "gone" when no thread of the reader runs a statement on the proof's tables.
//
//   bound, memory   256 MiB for one read; four times that for four reads at once;
//   bound, time     no thread of the read left the time limit plus 3 s after the read began.

import assert from 'node:assert/strict';
import { sleep } from '../../helpers/chopmark.ts';
import { generalLogOf, sessionsOf } from './inspect.ts';
import { REFUSED_PREFIX, statementsOf } from './narrow.ts';
import { READER, type MysqlScenario } from './scenario.ts';

export const MIB = 1024 * 1024;
export const MEMORY_BOUND = 256 * MIB;
export const MARGIN_MS = 3000;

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
export async function cost(s: MysqlScenario, sql: string, tables: RegExp, limitMs: number, count = 1): Promise<Cost> {
  assert.ok([...sql].length <= 4000, `the read is ${[...sql].length} characters long; the read takes 4,000`);
  const mark = (await generalLogOf(s.db, READER)).length;
  const before = await globalStart(s);
  const started = Date.now();
  let answered = 0;
  const replies = Array.from({ length: count }, () => s.agent.raw('read', { sql }).finally(() => answered++));
  let memory = 0;
  let goneAfter = -1;
  const giveUp = started + limitMs + MARGIN_MS + 60_000;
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
  return { answers, goneAfter, memory, reached };
}

export function timedOut(limitMs: number): RegExp {
  return new RegExp(`^The read did not finish within its time limit of ${limitMs} ms \\(readTimeoutMs\\)`);
}

/** The two bounds of ruling R4-1 for `count` reads at once. */
export function assertBounded(c: Cost, limitMs: number, count: number, what: string): void {
  assert.ok(
    c.goneAfter >= 0 && c.goneAfter <= limitMs + MARGIN_MS,
    `${what}: a thread of the read was still on the server ${c.goneAfter < 0 ? 'more than a minute' : c.goneAfter + ' ms'} after it began (time limit ${limitMs} ms + ${MARGIN_MS} ms)`,
  );
  assert.ok(c.memory < MEMORY_BOUND * count, `${what}: mysqld held ${Math.round(c.memory / MIB)} MiB for ${count === 1 ? 'the read' : `the ${count} reads`} (bound ${(MEMORY_BOUND * count) / MIB} MiB)`);
}

/**
 * A read the rulings accept, at the maximum of one of their dimensions: it reaches the server, the
 * agent gets the rows or the time-limit sentence, and both bounds hold.
 */
export async function acceptedAndBounded(s: MysqlScenario, sql: string, tables: RegExp, limitMs: number, options: { count?: number; what: string; mustRunOut?: boolean }): Promise<Cost> {
  const count = options.count ?? 1;
  const c = await cost(s, sql, tables, limitMs, count);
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
export async function cutOrBounded(s: MysqlScenario, sql: string, tables: RegExp, limitMs: number, options: { count?: number; what: string }): Promise<Cost> {
  const count = options.count ?? 1;
  const c = await cost(s, sql, tables, limitMs, count);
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
