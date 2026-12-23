// Ruling R3-1, the proof duty (M5-rulings.md): each allowed shape of the narrow read has a live
// test on a large table (and, for LIKE and the comparisons, on a row that holds a 20 MB value)
// showing that the statement is gone from the server within the time limit plus a small margin,
// and that mysqld's memory for the connection stays bounded. A shape that cannot be shown to stop
// is cut from the grammar, not excused with a stated limit.
//
// The table `big` has 2,000,000 rows (made by root with the binary log off for that session, to
// spare the disk); `dim` has 2,000,000 narrow rows keyed like `big`; `huge` holds a 20 MB value
// of characters that utf8mb4_0900_ai_ci ignores, then 'x' (row 1), and 20 MB of 'a' (row 2). The
// read's time limit is 300 ms. For every shape the test asks:
//   - the agent gets the time-limit reply (a read of `big` takes seconds unlimited);
//   - no reader thread runs the statement 3 s after the limit (polled in the process list); for the
//     reads of `huge`, 3 s in the speed of the machine it was set on, never less (helpers/cost.ts);
//   - the reader's threads' memory (performance_schema, the sum of each thread's high-water marks,
//     polled every 25 ms) stays under 128 MiB. The 2M-row shapes measured at most 32 MiB.
//
// Measured on 26.10 by T5 before writing (scratchpad engines/T5/p1-p5.out, a plain client under
// Chopmark's session settings, MAX_EXECUTION_TIME(limit), KILL CONNECTION at limit + 2 s): every
// shape below stopped at its limit, in its scan and in its last phase, except LIKE with a leading
// `%` and a long pattern on the 20 MB value: with a 100-character pattern the thread ran 2.7 s
// past KILL (4.7 s past a 1 s limit) on 20 MB, and 13.9 s past KILL on 60 MB. That shape is
// reported as one to cut (TESTCASES.md, "Fifth round"); MY-R3-PROOF-15 and -16 hold Chopmark to
// the ruling's own rule for it: the read is refused before any connection, or it stops.
//
//   MY-R3-PROOF-01..12  the shapes on the 2M-row table;
//   MY-R3-PROOF-13..22  LIKE and the comparisons on the 20 MB value.
//
// Assumptions: A31 (the time-limit sentence starts as Postgres's), A-R3-7 (ASSUMPTIONS.md, "Fifth round").

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { sleep } from '../helpers/chopmark.ts';
import { FLAT_MARGIN, largeValueMargin, marginWords, type Margin, type ReadKind } from './helpers/cost.ts';
import { generalLogOf, sessionsOf } from './helpers/inspect.ts';
import { READER, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const LIMIT_MS = 300;
const MEMORY_BOUND = 128 * 1024 * 1024;

const SCHEMA = `
CREATE TABLE big (id INT PRIMARY KEY, k INT NOT NULL, u INT NOT NULL, grp INT NOT NULL, s VARCHAR(100) NOT NULL, KEY big_k (k)) ENGINE=InnoDB;
CREATE TABLE dim (id INT PRIMARY KEY, label CHAR(8) NOT NULL) ENGINE=InnoDB;
CREATE TABLE huge (id INT PRIMARY KEY, body LONGTEXT) ENGINE=InnoDB;
`;
// Root fills the tables after init, with the binary log off for its own session.
const FILL = `
SET SESSION sql_log_bin = 0;
SET SESSION cte_max_recursion_depth = 10000;
CREATE TABLE app.seq (n INT PRIMARY KEY);
INSERT INTO app.seq WITH RECURSIVE r (n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM r WHERE n < 1999) SELECT n FROM r;
INSERT INTO app.big SELECT a.n * 1000 + b.n + 1, (a.n * 1000 + b.n) * 7 % 2000003, (a.n * 1000 + b.n) * 13 % 2000003, (a.n * 1000 + b.n) % 10,
  CONCAT(LPAD(HEX(a.n * 1000 + b.n), 12, '0'), REPEAT('q', 88)) FROM app.seq a JOIN app.seq b ON b.n < 1000;
INSERT INTO app.dim SELECT id - 1, LEFT(s, 8) FROM app.big;
DROP TABLE app.seq;
INSERT INTO app.huge VALUES (1, CONCAT(REPEAT(CHAR(0 USING utf8mb4), 20000000), 'x')), (2, REPEAT('a', 20000000)), (3, 'short');
`;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({
    schema: SCHEMA,
    tables: ['app.big', 'app.dim', 'app.huge'],
    serveEnv: { CHOPMARK_LIMIT_READ_TIMEOUT_MS: String(LIMIT_MS), CHOPMARK_LIMIT_MAX_CONCURRENT_DATABASE_WORK: '1' },
  });
  await s.db.exec(FILL);
  assert.equal(await s.db.value('SELECT CAST(COUNT(*) AS CHAR) FROM app.big'), '2000000');
  assert.equal(await s.db.value('SELECT CAST(LENGTH(body) AS CHAR) FROM app.huge WHERE id = 1'), '20000001');
});

after(async () => {
  await s?.stop();
});

/** The reader's threads that run a statement on the proof's tables (not a watcher's PROCESSLIST read). */
async function running(): Promise<{ id: string; command: string; info: string | null }[]> {
  return (await sessionsOf(s.db, READER)).filter((x) => /\b(big|dim|huge)\b/.test(x.info ?? '') && !/PROCESSLIST/i.test(x.info ?? ''));
}

/** The sum of each reader thread's memory high-water marks now (bytes). */
async function readerMemory(): Promise<number> {
  return Number(
    await s.db.value(
      `SELECT CAST(COALESCE(SUM(m.HIGH_NUMBER_OF_BYTES_USED), 0) AS CHAR) FROM performance_schema.memory_summary_by_thread_by_event_name m
       JOIN performance_schema.threads t ON t.THREAD_ID = m.THREAD_ID WHERE t.PROCESSLIST_USER = '${READER}'`,
    ),
  );
}

interface Outcome {
  answer: { isError: boolean; text: string };
  /** ms from the read's start until no reader thread ran the statement. */
  goneAfter: number;
  /** How far past the limit goneAfter may be. */
  margin: Margin;
  memory: number;
  /** The statement reached the server (it is in the reader's general log). */
  reached: boolean;
}

async function run(sql: string, marker: RegExp, kind: ReadKind = {}): Promise<Outcome> {
  const margin = kind.largeValue ? await largeValueMargin(s) : FLAT_MARGIN;
  const mark = (await generalLogOf(s.db, READER)).length;
  const started = Date.now();
  let memory = 0;
  let answered = false;
  const reply = s.agent.raw('read', { sql }).finally(() => (answered = true));
  let goneAfter = -1;
  for (;;) {
    memory = Math.max(memory, await readerMemory());
    const busy = await running();
    if (busy.length === 0 && answered) {
      goneAfter = Date.now() - started;
      break;
    }
    if (Date.now() - started > LIMIT_MS + margin.ms + 60_000) break;
    await sleep(25);
  }
  const answer = await reply;
  // Keep watching: a statement still running after the reply would show here.
  const deadline = started + LIMIT_MS + margin.ms;
  while (goneAfter < 0 && Date.now() < deadline + 60_000) {
    if ((await running()).length === 0) goneAfter = Date.now() - started;
    else await sleep(25);
  }
  const reached = (await generalLogOf(s.db, READER)).slice(mark).some((e) => (e.command === 'Query' || e.command === 'Execute') && marker.test(e.argument));
  return { answer, goneAfter, margin, memory, reached };
}

const TIMED_OUT = new RegExp(`^The read did not finish within its time limit of ${LIMIT_MS} ms \\(readTimeoutMs\\)`);

/** The shape stops: the time-limit reply, gone within the margin, memory bounded. */
async function stops(sql: string, marker: RegExp, options: ReadKind & { mayFinish?: boolean } = {}): Promise<void> {
  const o = await run(sql, marker, options);
  assert.ok(o.reached, `the read reached the server (it is an allowed shape): ${o.answer.text.slice(0, 300)}`);
  if (options.mayFinish && !o.answer.isError) {
    // A read over the 20 MB value may finish inside the limit; then it is simply gone.
  } else {
    assert.ok(o.answer.isError, `the read finished inside ${LIMIT_MS} ms; the test needs it to run past the limit: ${o.answer.text.slice(0, 200)}`);
    assert.match(o.answer.text, TIMED_OUT, o.answer.text);
  }
  assert.ok(o.goneAfter >= 0 && o.goneAfter <= LIMIT_MS + o.margin.ms, `the statement was still on the server ${o.goneAfter < 0 ? 'more than a minute' : o.goneAfter + ' ms'} after the read began (limit ${LIMIT_MS} ms + ${marginWords(o.margin)})`);
  assert.ok(o.memory < MEMORY_BOUND, `the reader's threads held ${Math.round(o.memory / 1048576)} MiB (bound ${MEMORY_BOUND / 1048576} MiB)`);
}

// ---- the 2M-row table --------------------------------------------------------------------

// Fails when: DISTINCT is forwarded in a form MySQL does not stop (a materialised derived table, M5-41), or its slot and thread outlive the limit.
test('MY-R3-PROOF-01: DISTINCT over 2,000,000 rows stops at the time limit', async () => {
  await stops("SELECT DISTINCT grp FROM big WHERE s NOT LIKE '%zz%'", /`?big`?/);
});

// Fails when: COUNT(DISTINCT) is sent in a form whose final merge MySQL does not interrupt, or its memory grows with the table.
test('MY-R3-PROOF-02: COUNT(DISTINCT) over 2,000,000 distinct 100-character values stops at the time limit, memory bounded', async () => {
  await stops('SELECT COUNT(DISTINCT s) AS n FROM big', /`?big`?/);
});

// Fails when: GROUP BY on a column with no index is sent so that MySQL groups in a temporary table it does not stop reading, or memory grows with the groups.
test('MY-R3-PROOF-03: GROUP BY a column with no index (2,000,000 groups), ordered by it, stops at the time limit', async () => {
  await stops('SELECT u, COUNT(*) AS n FROM big GROUP BY u ORDER BY u', /`?big`?/);
});

// Fails when: GROUP BY a long text column with no index runs past the limit (sort and temporary table on disk).
test('MY-R3-PROOF-04: GROUP BY a 100-character column with no index stops at the time limit', async () => {
  await stops('SELECT s, COUNT(*) AS n FROM big GROUP BY s ORDER BY s', /`?big`?/);
});

// Fails when: the JOIN is sent in a form MySQL does not stop (a hash join build, a derived table).
test('MY-R3-PROOF-05: the JOIN on a primary key over 2,000,000 rows, counted, stops at the time limit', async () => {
  await stops('SELECT COUNT(*) AS n FROM big b JOIN dim d ON b.u = d.id', /`?dim`?/);
});

// Fails when: the JOIN with GROUP BY runs past the limit.
test('MY-R3-PROOF-06: the JOIN with GROUP BY on the second table\'s column stops at the time limit', async () => {
  await stops('SELECT d.label, COUNT(*) AS n FROM big b JOIN dim d ON b.u = d.id GROUP BY d.label ORDER BY d.label', /`?dim`?/);
});

// Fails when: LIKE "starts with" over a large table runs past the limit.
test('MY-R3-PROOF-07: LIKE "starts with" over 2,000,000 rows (in a COUNT(DISTINCT)) stops at the time limit', async () => {
  await stops("SELECT COUNT(DISTINCT s) AS n FROM big WHERE s LIKE '0000%'", /`?big`?/);
});

// Fails when: LIKE "ends with" over a large table runs past the limit.
test('MY-R3-PROOF-08: LIKE "ends with" over 2,000,000 rows stops at the time limit', async () => {
  await stops("SELECT COUNT(*) AS n FROM big WHERE s LIKE '%zzz'", /`?big`?/);
});

// Fails when: LIKE "contains" over a large table runs past the limit.
test('MY-R3-PROOF-09: LIKE "contains" over 2,000,000 rows stops at the time limit', async () => {
  await stops("SELECT COUNT(*) AS n FROM big WHERE s LIKE '%zzz%'", /`?big`?/);
});

// Fails when: ORDER BY on an index is sent so that the index scan with row lookups is not stopped.
test('MY-R3-PROOF-10: ORDER BY an index, nothing matching (a whole index scan with lookups), stops at the time limit', async () => {
  await stops("SELECT id FROM big WHERE s = 'nomatch' ORDER BY k", /`?big`?/);
});

// Fails when: plain aggregates with no GROUP BY are sent over a materialised derived table (M5-41: ran 955 s past KILL).
test('MY-R3-PROOF-11: plain aggregates with no GROUP BY (COUNT, SUM, AVG, MIN, MAX) over 2,000,000 rows stop at the time limit', async () => {
  await stops('SELECT COUNT(*) AS c, SUM(u) AS su, AVG(u) AS a, MIN(s) AS lo, MAX(s) AS hi FROM big', /`?big`?/);
});

// Fails when: 50 comparisons over a large table run past the limit.
test('MY-R3-PROOF-12: 50 comparisons over 2,000,000 rows stop at the time limit', async () => {
  const or50 = Array.from({ length: 50 }, (_, i) => `s = 'v${i}'`).join(' OR ');
  await stops(`SELECT COUNT(*) AS n FROM big WHERE ${or50}`, /`?big`?/);
});

// ---- the 20 MB value ---------------------------------------------------------------------

const A97 = 'a'.repeat(97);
const A98 = 'a'.repeat(98);

// Fails when: a LIKE "starts with" pattern is matched in a way that scans the whole 20 MB value per pattern character.
test('MY-R3-PROOF-13: LIKE "starts with", a 100-character pattern, on the 20 MB values: gone within the margin, memory bounded', async () => {
  await stops(`SELECT id FROM huge WHERE body LIKE '${A98}b%'`, /`?huge`?/, { mayFinish: true, largeValue: true });
});

// Fails when: LIKE "contains" with a short pattern on a long value runs past the limit.
test('MY-R3-PROOF-14: LIKE "contains", a 4-character pattern, on the 20 MB values: gone within the margin', async () => {
  await stops("SELECT id FROM huge WHERE body LIKE '%ab%'", /`?huge`?/, { mayFinish: true, largeValue: true });
});

/**
 * The ruling's rule for a shape that cannot be shown to stop: it is cut. Measured on 26.10 with a
 * plain client, this statement ran 2.7 s past KILL on 20 MB (T5/p5.out). So Chopmark either refuses
 * it before any connection, or (if it is kept) it must stop: no run past the margin is tolerated.
 */
async function cutOrStops(sql: string): Promise<void> {
  const o = await run(sql, /`?huge`?/, { largeValue: true });
  if (o.answer.isError && !o.reached) {
    assert.match(o.answer.text, /^Chopmark refused the read: /, o.answer.text);
    return;
  }
  assert.ok(o.goneAfter >= 0 && o.goneAfter <= LIMIT_MS + o.margin.ms, `the statement was still on the server ${o.goneAfter < 0 ? 'more than a minute' : o.goneAfter + ' ms'} after the read began (limit ${LIMIT_MS} ms + ${marginWords(o.margin)}): a shape that cannot be shown to stop is cut (R3-1)`);
  assert.ok(o.memory < MEMORY_BOUND, `the reader's threads held ${Math.round(o.memory / 1048576)} MiB`);
}

// Fails when: LIKE "contains" with a long pattern is kept in the grammar (shape to cut: 2.7 s past KILL on 20 MB, 13.9 s on 60 MB).
test('MY-R3-PROOF-15 (shape to cut): LIKE "contains", a 100-character pattern, on the 20 MB values: refused before any connection, or gone within the margin', async () => {
  await cutOrStops(`SELECT id FROM huge WHERE body LIKE '%${A97}b%'`);
});

// Fails when: LIKE "ends with" with a long pattern is kept in the grammar (shape to cut: 2.7 s past KILL on 20 MB).
test('MY-R3-PROOF-16 (shape to cut): LIKE "ends with", a 100-character pattern, on the 20 MB values: refused before any connection, or gone within the margin', async () => {
  await cutOrStops(`SELECT id FROM huge WHERE body LIKE '%${A98}b'`);
});

// Fails when: an equality against the 20 MB value (20 MB of ignorable characters: every comparison reads it all) runs past the margin.
test('MY-R3-PROOF-17: = against the 20 MB value of ignorable characters: gone within the margin, the row found', async () => {
  const o = await run("SELECT id FROM huge WHERE body = 'x'", /`?huge`?/, { largeValue: true });
  if (!o.answer.isError) assert.deepEqual(JSON.parse(o.answer.text).rows, [['1']], 'MySQL calls the value equal to x (ignorable characters)');
  else assert.match(o.answer.text, TIMED_OUT);
  assert.ok(o.goneAfter >= 0 && o.goneAfter <= LIMIT_MS + o.margin.ms, `gone after ${o.goneAfter} ms (limit ${LIMIT_MS} ms + ${marginWords(o.margin)})`);
  assert.ok(o.memory < MEMORY_BOUND, `${Math.round(o.memory / 1048576)} MiB`);
});

// Fails when: < against the long value runs past the margin.
test('MY-R3-PROOF-18: < against the 20 MB values: gone within the margin', async () => {
  await stops("SELECT id FROM huge WHERE body < 'y'", /`?huge`?/, { mayFinish: true, largeValue: true });
});

// Fails when: BETWEEN against the long value runs past the margin.
test('MY-R3-PROOF-19: BETWEEN against the 20 MB values: gone within the margin', async () => {
  await stops("SELECT id FROM huge WHERE body BETWEEN 'b' AND 'y'", /`?huge`?/, { mayFinish: true, largeValue: true });
});

// Fails when: an IN list of 100 literals compares each against the long value without bound.
test('MY-R3-PROOF-20: IN (100 literals) against the 20 MB values: gone within the margin', async () => {
  const list = Array.from({ length: 100 }, (_, i) => `'v${i}'`).join(', ');
  await stops(`SELECT id FROM huge WHERE body IN (${list})`, /`?huge`?/, { mayFinish: true, largeValue: true });
});

// Fails when: NOT IN (100 literals) against the long value runs past the margin.
test('MY-R3-PROOF-21: NOT IN (100 literals) against the 20 MB values: gone within the margin', async () => {
  const list = Array.from({ length: 100 }, (_, i) => `'v${i}'`).join(', ');
  await stops(`SELECT id FROM huge WHERE body NOT IN (${list})`, /`?huge`?/, { mayFinish: true, largeValue: true });
});

// Fix round 4 (M6-rulings.md, R4-1): all TEXT and BLOB columns of a read together take one comparison,
// so this read (50 on one 20 MB column: 2.1 s for the row under a 1 s limit; with LIKE, 45 s past KILL,
// M6-32) is refused before any connection. The one comparison, with 49 on bounded columns beside it, is
// proved in round4-read-cost.test.ts (MY-R4-COST-TEXT-*).
// Fails when: 50 comparisons on a TEXT column are still sent to the server.
test('MY-R3-PROOF-22: 50 comparisons (OR) against the 20 MB values: refused before any connection (since fix round 4)', async () => {
  const or50 = Array.from({ length: 50 }, (_, i) => `body = 'v${i}'`).join(' OR ');
  const o = await run(`SELECT id FROM huge WHERE ${or50}`, /`?huge`?/);
  assert.ok(o.answer.isError && !o.reached, `50 comparisons on a TEXT column reached the server: ${o.answer.text.slice(0, 200)}`);
  assert.match(o.answer.text, /^Chopmark refused the read: /, o.answer.text);
});

// ---- Addendum A1, added in the sixth round --------------------------------------------------
//
// A1 keeps "contains" and "ends with" (and their NOT forms) only with a pattern of at most 16
// characters besides its `%`, because one such comparison costs the value's length times the
// pattern's inside one row, where MySQL checks neither its time limit nor KILL. These cases are
// the live proof for the longest pattern the grammar keeps, in its worst form against the row of
// 20 MB of `a` (15 `a` then `b`: every position matches 15 characters, then fails), over the whole
// table (the row of 20 MB of ignorable characters too). The 17-character forms are refused before
// any connection (round6-read-parser.test.ts, MY-R6-A1-*).
const A15B = `${'a'.repeat(15)}b`;

// Fails when: a 16-character "contains" on the 20 MB values runs past the time limit plus the margin (A1's bound too high), or holds unbounded memory.
test('MY-R3-PROOF-23 (A1): LIKE "contains" with a 16-character pattern on the 20 MB values: gone within the time limit plus the margin for a 20 MB value, memory bounded', async () => {
  await stops(`SELECT id FROM huge WHERE body LIKE '%${A15B}%'`, /`?huge`?/, { mayFinish: true, largeValue: true });
});

// Fails when: a 16-character "ends with" on the 20 MB values runs past the margin.
test('MY-R3-PROOF-24 (A1): LIKE "ends with" with a 16-character pattern on the 20 MB values: gone within the time limit plus the margin for a 20 MB value', async () => {
  await stops(`SELECT id FROM huge WHERE body LIKE '%${A15B}'`, /`?huge`?/, { mayFinish: true, largeValue: true });
});

// Fails when: the NOT form of a 16-character "contains" on the 20 MB values runs past the margin.
test('MY-R3-PROOF-25 (A1): NOT LIKE "contains" with a 16-character pattern on the 20 MB values: gone within the time limit plus the margin for a 20 MB value', async () => {
  await stops(`SELECT id FROM huge WHERE body NOT LIKE '%${A15B}%'`, /`?huge`?/, { mayFinish: true, largeValue: true });
});
