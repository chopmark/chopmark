// M6-rulings.md, Addendum 4, item E4 (after fix round 4): the proof case for the JOIN with ORDER BY
// that selects two ordinary 20 MB values. NOTES says such a read "can hold [a large value] about
// twice more" when MySQL sorts the joined rows through a temporary table (38 MiB for an 8 MB value);
// the builder scaled that to about 190 MiB for two 20 MB values and did not measure it. Here it is
// measured on the build, with helpers/cost.ts (ruling R4-1's two bounds: 256 MiB of mysqld memory
// for one read, four times that for four at once; no thread left the time limit plus 3 s after the
// read began; these reads select 20 MB values, so the 3 s is stated in this machine's speed, never
// less than 3 s).
//
// The read is the most the rules accept on this axis: one JOIN on a key, ORDER BY the first table's
// primary key, and two columns of unbounded type in the items (Addendum 2, C3: at most two). The
// fixture makes MySQL drive the join from the second table (two rows against 20,000), so the
// ORDER BY on the first table's key cannot use the index and the joined rows go through a temporary
// table and a sort; each case reads MySQL's own plan for Chopmark's statement and fails as "not
// built" if it is another one.
//
//   MY-R5-E4-01  one read, one row holding the two 20 MB values;
//   MY-R5-E4-02  four such reads at once;
//   MY-R5-E4-03  one read, three rows of two 20 MB values each: the memory does not grow with the rows.
//
// The server runs with tmp_table_size and max_heap_table_size of 1 GiB, as in round4-read-cost.
// Disk: the fixture holds 120 MB; four reads at once write about 160 MB of temporary rows.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { assertBounded, cost, MIB, type Cost } from './helpers/cost.ts';
import { generalLogOf } from './helpers/inspect.ts';
import { statementsOf } from './helpers/narrow.ts';
import { READER, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const LIMIT_MS = 3000;
const SCHEMA = `
CREATE TABLE pair (id INT PRIMARY KEY, k INT NOT NULL, b1 LONGTEXT, b2 LONGTEXT, KEY pair_k (k)) ENGINE=InnoDB DEFAULT CHARSET utf8mb4;
CREATE TABLE pick1 (k INT PRIMARY KEY, w VARCHAR(10) NOT NULL) ENGINE=InnoDB;
CREATE TABLE pick3 (k INT PRIMARY KEY, w VARCHAR(10) NOT NULL) ENGINE=InnoDB;
`;
const FILL = `
SET SESSION sql_log_bin = 0;
SET SESSION cte_max_recursion_depth = 30000;
INSERT INTO app.pair (id, k) WITH RECURSIVE r (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 20000) SELECT n, n FROM r;
UPDATE app.pair SET b1 = REPEAT('a', 20000000), b2 = REPEAT('b', 20000000) WHERE id = 7;
UPDATE app.pair SET b1 = REPEAT('c', 20000000), b2 = REPEAT('d', 20000000) WHERE id = 9000;
UPDATE app.pair SET b1 = REPEAT('e', 20000000), b2 = REPEAT('f', 20000000) WHERE id = 15000;
INSERT INTO app.pick1 VALUES (7, 'one'), (30001, 'none');
INSERT INTO app.pick3 VALUES (15000, 'three'), (7, 'one'), (9000, 'two'), (30001, 'none');
ANALYZE TABLE app.pair, app.pick1, app.pick3;
`;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({
    schema: SCHEMA,
    tables: ['app.pair', 'app.pick1', 'app.pick3'],
    serverArgs: ['--tmp-table-size=1073741824', '--max-heap-table-size=1073741824'],
    serveEnv: { CHOPMARK_LIMIT_READ_TIMEOUT_MS: String(LIMIT_MS), CHOPMARK_LIMIT_MAX_CONCURRENT_DATABASE_WORK: '4', CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '3600000' },
  });
  await s.db.exec(FILL);
  assert.equal(await s.db.value('SELECT CAST(SUM(LENGTH(b1) + LENGTH(b2)) AS CHAR) FROM app.pair'), '120000000');
});

after(async () => {
  await s?.stop();
});

const TABLES = /`pair`/;
const READ = (pick: string) => `SELECT p.b1, p.b2 FROM pair p JOIN ${pick} q ON p.k = q.k ORDER BY p.id`;

/** MySQL's own plan for the statement Chopmark sent for the read (the last one in the reader's log from `mark` on). */
async function planOfLastRead(mark: number): Promise<string> {
  const sent = statementsOf((await generalLogOf(s.db, READER)).slice(mark)).filter((e) => /MAX_EXECUTION_TIME/.test(e.argument) && TABLES.test(e.argument));
  assert.ok(sent.length >= 1, 'the read reached the server');
  const rows = await s.db.rows(`EXPLAIN FORMAT=TRADITIONAL ${sent[sent.length - 1]!.argument}`);
  return rows.map((r) => r.join(' | ')).join('\n');
}

async function measured(t: { diagnostic(m: string): void }, pick: string, count: number, what: string): Promise<Cost> {
  const mark = (await generalLogOf(s.db, READER)).length;
  const c = await cost(s, READ(pick), TABLES, LIMIT_MS, count, { largeValue: true });
  assert.equal(c.reached, count, `${what}: the rules accept this read (one JOIN on a key, ORDER BY the first table's key, two columns of unbounded type), but it did not reach the server: ${c.answers[0]!.text.slice(0, 300)}`);
  const plan = await planOfLastRead(mark);
  t.diagnostic(`${what}: mysqld held ${Math.round(c.memory / MIB)} MiB; gone ${c.goneAfter} ms after the read began; answers: ${c.answers.map((a) => (a.isError ? a.text.slice(0, 70) : 'rows')).join(' / ')}`);
  assert.match(plan, /Using temporary/, `not built: MySQL did not sort the joined rows through a temporary table:\n${plan}`);
  // The rows hold 40 MB and more: Chopmark may answer that a row is larger than it takes (A-R7-13); the bounds are what is asked.
  assertBounded(c, LIMIT_MS, count, what);
  return c;
}

// Fails when: the JOIN with ORDER BY that selects two 20 MB values costs mysqld more than 256 MiB, or leaves a thread past the time limit plus the margin for a 20 MB value (the builder's estimate by scaling: about 190 MiB).
test('MY-R5-E4-01 (E4): the JOIN with ORDER BY and two ordinary 20 MB values in the items, sorted through a temporary table: one read, inside both bounds', async (t) => {
  await measured(t, 'pick1', 1, 'JOIN, ORDER BY, two 20 MB values, one read');
});

// Fails when: four of them at once cost more than four times the bound.
test('MY-R5-E4-02 (E4): four such reads at once: inside four times the bounds', async (t) => {
  await measured(t, 'pick1', 4, 'JOIN, ORDER BY, two 20 MB values, four reads at once');
});

// Fails when: the sort keeps every joined row's values at once, so the memory grows with the rows (three rows: three times the one-row cost, over the bound).
test('MY-R5-E4-03 (E4): the same read over three rows of two 20 MB values each: inside both bounds (the cost does not grow with the rows)', async (t) => {
  await measured(t, 'pick3', 1, 'JOIN, ORDER BY, three rows of two 20 MB values, one read');
});
