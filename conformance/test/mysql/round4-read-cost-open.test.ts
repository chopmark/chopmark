// Ruling R4-1 (fix round 4), the proof duty: reads the rulings ACCEPT that broke a bound when they
// were measured (a plain client, Chopmark's session settings plus tmp_table_size and
// max_heap_table_size of 16 MiB; scratchpad engines/T7/ev/; TESTCASES.md, "Seventh round", "The
// rulings are not enough"). They are reported to the director, with the smallest extra rule that
// closes each. Until a ruling says how, these cases hold Chopmark to the ruling's own sentence: "A
// read that the grammar accepts and that breaks these bounds is a product defect; the grammar is cut
// until none exists." So each read is either refused before any connection, or it reaches the
// server and stays inside both bounds (256 MiB of mysqld memory per read; no thread left the time
// limit plus 3 s after it began; for the reads over the 20 MB values, 3 s in the speed of the machine
// it was set on, never less: helpers/cost.ts). A build that only does what M6-rulings.md says in words cannot
// make them green; no case tolerates a run past a bound.
//
//   N1  GROUP BY whose groups lie in runs, with a VARCHAR in the group's row (the key, or MIN/MAX of
//       one): MySQL's in-memory temporary table grows with the rows read, not with the groups, and
//       tmp_table_size does not stop it. Measured: 518 MiB for one read (31 groups, 2,000,000 rows,
//       1.1 s), 609 MiB under a JOIN, 1,177 MiB for four at once.
//   N2  GROUP BY on many wide columns: when the in-memory table reaches 16 MiB, MySQL moves it to
//       disk in one step it does not interrupt ("converting HEAP to ondisk"): 0.5 to 0.7 GB of disk,
//       0.8 to 2.7 s past the limit for one read, 4.0 s for two at once.
//   N3  An IN list that mixes one number with texts, on a 20 MB TEXT value of characters the
//       collation ignores: MySQL compares each text with the whole value, 99 times inside one row:
//       3.2 to 3.4 s past the limit.
//   N4  Columns of unbounded type in the items: each 20 MB value costs 55 MiB when selected, 95 to
//       115 MiB under COUNT(col): 439 MiB for 8 columns selected, 916 MiB for COUNT of 8; one JSON
//       value of 20 MB whose text form is longer (control characters) costs 269 MiB.
//
// The server runs with tmp_table_size and max_heap_table_size of 1 GiB, as in round4-read-cost.
//
// N1 for four at once and N2 have no case: four at once are held near 1 GiB by the server's own
// temptable_max_ram, which is about four times the bound; and N2 depends on the disk's speed and
// shows only once the session's 16 MiB is set, so a case for it would fail now and then. Both are
// in the report with their numbers.
//
// Addendum 2 (C1 to C3) has since ruled on all four: big_tables on the reader's session (N1, N2), a
// literal of the column's kind (N3: these reads are refused), COUNT(col) on bounded columns only and at
// most two mentions of unbounded columns (N4: refused; N4-04 and -05 are C3's proof at two).
//
//   MY-R4-OPEN-N1-01   MY-R4-OPEN-N3-01, -02   MY-R4-OPEN-N4-01..05

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { assertBounded, cost, cutOrBounded } from './helpers/cost.ts';
import { restartServe, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const SHORT_MS = 300;
const LONG_MS = 3000;
const B6 = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'];

const SCHEMA = `
CREATE TABLE runs (id INT PRIMARY KEY, lv VARCHAR(8) NOT NULL, w VARCHAR(100) NOT NULL) ENGINE=InnoDB;
CREATE TABLE huge (id INT PRIMARY KEY, sid INT NOT NULL, body LONGTEXT) ENGINE=InnoDB DEFAULT CHARSET utf8mb4;
CREATE TABLE multi (id INT PRIMARY KEY, ${B6.map((c) => `${c} LONGTEXT`).join(', ')}) ENGINE=InnoDB DEFAULT CHARSET utf8mb4;
`;
const FILL = `
SET SESSION sql_log_bin = 0;
SET SESSION cte_max_recursion_depth = 10000;
CREATE TABLE app.seq (n INT PRIMARY KEY);
INSERT INTO app.seq WITH RECURSIVE r (n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM r WHERE n < 1999) SELECT n FROM r;
INSERT INTO app.runs SELECT a.n * 1000 + b.n, LPAD(HEX(a.n DIV 64), 8, '0'), CONCAT(LPAD(a.n * 1000 + b.n, 10, '0'), REPEAT('q', 90)) FROM app.seq a JOIN app.seq b ON b.n < 1000;
INSERT INTO app.huge VALUES (1, 1, CONCAT(REPEAT(CHAR(0 USING utf8mb4), 20000000), 'x')), (2, 1, REPEAT('a', 20000000)), (3, 2, 'short');
INSERT INTO app.multi (id) VALUES (1), (2);
${B6.map((c) => `UPDATE app.multi SET ${c} = REPEAT('a', 20000000) WHERE id = 1;`).join('\n')}
DROP TABLE app.seq;
ANALYZE TABLE app.runs, app.huge, app.multi;
`;

const env = (limitMs: number) => ({
  CHOPMARK_LIMIT_READ_TIMEOUT_MS: String(limitMs),
  CHOPMARK_LIMIT_MAX_CONCURRENT_DATABASE_WORK: '4',
  CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '3600000',
});

let s: MysqlScenario;
let limitMs = LONG_MS;

before(async () => {
  s = await startMysqlScenario({
    schema: SCHEMA,
    tables: ['runs', 'huge', 'multi'].map((t) => `app.${t}`),
    serverArgs: ['--tmp-table-size=1073741824', '--max-heap-table-size=1073741824'],
    serveEnv: env(LONG_MS),
  });
  await s.db.exec(FILL);
  assert.equal(await s.db.value('SELECT CAST(COUNT(*) AS CHAR) FROM app.runs'), '2000000');
  assert.equal(await s.db.value('SELECT CAST(COUNT(DISTINCT lv) AS CHAR) FROM app.runs'), '32');
  assert.equal(await s.db.value(`SELECT CAST(${B6.map((c) => `LENGTH(${c})`).join(' + ')} AS CHAR) FROM app.multi WHERE id = 1`), '120000000');
});

after(async () => {
  await s?.stop();
});

async function limit(ms: number): Promise<void> {
  if (limitMs === ms) return;
  await restartServe(s, env(ms));
  limitMs = ms;
}

const ALL = /`(runs|huge|multi)`/;
const open = (sql: string, what: string, count = 1) => cutOrBounded(s, sql, ALL, limitMs, { what, count });
/** The same for a read over the 20 MB values: its margin is stated in this machine's speed. */
const openLarge = (sql: string, what: string) => cutOrBounded(s, sql, ALL, limitMs, { what, largeValue: true });

// ---- N1 ----------------------------------------------------------------------------------------------

// Fails when: a grouped read is sent in a form where MySQL's in-memory temporary table grows with the rows read (518 MiB measured for this read; tmp_table_size does not bound it).
test('MY-R4-OPEN-N1-01: GROUP BY a VARCHAR column whose 32 groups lie in runs, with COUNT, MIN and MAX of a VARCHAR(100), over 2,000,000 rows', async () => {
  await limit(LONG_MS);
  await open('SELECT lv, COUNT(*) AS n, MIN(w) AS lo, MAX(w) AS hi FROM runs GROUP BY lv', 'GROUP BY in runs');
});

// ---- N4 ----------------------------------------------------------------------------------------------

// Fails when: every 20 MB column of a row is selected at once: MySQL holds each value more than twice (330 MiB for six, 439 MiB for eight, measured).
test('MY-R4-OPEN-N4-01: SELECT * of a row with six 20 MB TEXT values', async () => {
  await limit(LONG_MS);
  await openLarge('SELECT * FROM multi', 'six 20 MB columns selected');
});

// Fails when: COUNT(col) is taken on many columns of unbounded type: MySQL holds about 95 MiB per 20 MB value (382 MiB for four, 763 MiB for eight, measured).
test('MY-R4-OPEN-N4-02: COUNT of each of six 20 MB TEXT columns', async () => {
  await limit(LONG_MS);
  await openLarge(`SELECT ${B6.map((c, i) => `COUNT(${c}) AS n${i + 1}`).join(', ')} FROM multi`, 'COUNT of six 20 MB columns');
});

// Fails when: the same through both sides of a self-join (1,984 MiB measured for 8 + 8).
test('MY-R4-OPEN-N4-03: COUNT of six 20 MB TEXT columns on both sides of a self-join (12 items)', async () => {
  await limit(LONG_MS);
  await openLarge(`SELECT ${B6.map((c, i) => `COUNT(x.${c}) AS n${i + 1}, COUNT(y.${c}) AS m${i + 1}`).join(', ')} FROM multi x JOIN multi y ON x.id = y.id`, 'COUNT of 6 + 6 columns of 20 MB');
});

// Addendum 2, C3: the worst JSON document (269 MiB for one 20 MB value of control characters) is a stated
// limit, not a test; the proof bar for unbounded columns in the items is two ordinary 20 MB values.
// Fails when: two 20 MB TEXT values selected in one read (the most C3 allows) cost more than the bound (95 MiB measured), or the read is refused.
test('MY-R4-OPEN-N4-04 (C3): two ordinary 20 MB TEXT values selected in one read: accepted, and inside both bounds', async () => {
  await limit(LONG_MS);
  const c = await cost(s, 'SELECT b1, b2 FROM multi', ALL, limitMs, 1, { largeValue: true });
  assert.equal(c.reached, 1, `C3 accepts two columns of unbounded type: ${c.answers[0]!.text.slice(0, 300)}`);
  // The row holds 40 MB: Chopmark may answer that a row is larger than it takes; the bounds are what is asked.
  assertBounded(c, limitMs, 1, 'two 20 MB values selected');
});

// Fails when: the same two values through both sides of a self-join (two items, two mentions: C3) cost more than the bound.
test('MY-R4-OPEN-N4-05 (C3): one 20 MB TEXT column through both sides of a self-join: accepted, and inside both bounds', async () => {
  await limit(LONG_MS);
  const c = await cost(s, 'SELECT x.b1, y.b1 AS other FROM multi x JOIN multi y ON x.id = y.id', ALL, limitMs, 1, { largeValue: true });
  assert.equal(c.reached, 1, `C3 counts x.b1 and y.b1 as two mentions, which it accepts: ${c.answers[0]!.text.slice(0, 300)}`);
  assertBounded(c, limitMs, 1, 'one 20 MB column, both sides of a self-join');
});

// ---- N3: the short limit -----------------------------------------------------------------------------

// Fails when: an IN list with one number among 99 texts is sent as it is: MySQL cannot search it as a sorted list and compares the 20 MB value of ignored characters with every text inside one row (3.2 to 3.4 s past the limit, 1.2 s past KILL, measured).
test('MY-R4-OPEN-N3-01: IN (one number and 99 texts) on the 20 MB TEXT value of characters the collation ignores', async () => {
  await limit(SHORT_MS);
  await openLarge(`SELECT id FROM huge WHERE body IN (${Array.from({ length: 100 }, (_, j) => (j === 0 ? '1' : `'w${j}'`)).join(', ')})`, 'IN (1, 99 texts) on 20 MB');
});

test('MY-R4-OPEN-N3-02: NOT IN (99 texts and TRUE) on the same value', async () => {
  await limit(SHORT_MS);
  await openLarge(`SELECT id FROM huge WHERE body NOT IN (${Array.from({ length: 100 }, (_, j) => (j === 99 ? 'TRUE' : `'w${j}'`)).join(', ')})`, 'NOT IN (99 texts, TRUE) on 20 MB');
});
