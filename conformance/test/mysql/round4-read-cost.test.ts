// Ruling R4-1 (fix round 4, M6-rulings.md), "what one read may cost": the session settings, and the
// proof duty at the maximum. Three rounds bounded each kind of item and left a way to repeat a
// cheaper one, so these cases do not test typical reads: for each dimension the read is the most
// expensive one the rulings still accept (the generators below), on data at the limits the server
// allows: a 2,000,000-row table, VARCHAR values at MySQL's row-size limit (16,382 characters, full),
// 31 VARCHAR(528) columns in one row, and two 20 MB TEXT values. For each read, on a live server:
//
//   - it reaches the server (the rulings accept it), and the agent gets rows or the time-limit sentence;
//   - mysqld's memory for the read stays under 256 MiB (performance_schema, the reader's threads, the
//     sum of each thread's high-water marks); four at once stay under four times that;
//   - no thread of the read is left the time limit plus 3 s after it began; for the reads that compare
//     or select a 20 MB value (`boundedLarge`, TEXT-14), 3 s in the speed of the machine it was set on,
//     never less (helpers/cost.ts).
//
// The server runs with tmp_table_size and max_heap_table_size of 1 GiB, as an operator may set them:
// the ruling makes the reader's session set both to 16 MiB, so the bounds must hold whatever the
// server's own values are (M6-30 grows with them).
//
// Every read here was measured first with a plain client under Chopmark's session settings plus the
// two new ones (scratchpad engines/T7/ev/*.out; TESTCASES.md, "Seventh round") and stayed inside both
// bounds. The reads the rulings accept that did NOT stay inside them are in
// round4-read-cost-open.test.ts, and are reported as "the rulings are not enough".
//
//   MY-R4-COST-SET-01..03  the session settings (R4-1, Addendum 2 C1, Addendum 3 D1), seen from outside while a read waits;
//   MY-R4-COST-ITEM-..     the items: 32 of the widest, 31 aggregates and the one COUNT(DISTINCT), DISTINCT;
//   MY-R4-COST-WHERE-..    50 comparisons of each kind on full VARCHAR(16382) values; the largest IN lists;
//   MY-R4-COST-TEXT-..     the one comparison on a 20 MB TEXT value in each kind, 49 bounded ones beside it, and under the JOIN;
//   MY-R4-COST-CS-..       the one comparison on a 20 MB value in latin1, utf16, ucs2, utf32 and a BLOB (Addendum 3, D3);
//   MY-R4-COST-X4-..       four at once.
//
// Assumptions: A-R7-10 to A-R7-13 (ASSUMPTIONS.md, "Seventh round").

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { acceptedAndBounded, assertBounded, cost, MIB } from './helpers/cost.ts';
import { readerSessionDuringRead } from './helpers/narrow.ts';
import { restartServe, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

/** The time limit of most cases, and of the few that need longer to do their worst. */
const SHORT_MS = 300;
const LONG_MS = 2500;
const C31 = Array.from({ length: 31 }, (_, i) => `c${String(i + 1).padStart(2, '0')}`);

/** Addendum 3, D3: a 20 MB value (20,000,000 bytes of the letter a) in a TEXT column of another character set than the literal's, and in a BLOB. */
const CHARSETS: [string, string, number][] = [
  ['latin1', 'LONGTEXT CHARACTER SET latin1', 20_000_000],
  ['utf16', 'LONGTEXT CHARACTER SET utf16', 10_000_000],
  ['ucs2', 'LONGTEXT CHARACTER SET ucs2', 10_000_000],
  ['utf32', 'LONGTEXT CHARACTER SET utf32', 5_000_000],
  ['blob', 'LONGBLOB', 20_000_000],
];

const SCHEMA = `
CREATE TABLE big (id INT PRIMARY KEY, k INT NOT NULL, u INT NOT NULL, grp INT NOT NULL, s VARCHAR(100) NOT NULL, KEY big_k (k)) ENGINE=InnoDB;
CREATE TABLE dim (id INT PRIMARY KEY, label CHAR(8) NOT NULL) ENGINE=InnoDB;
CREATE TABLE wide (id INT PRIMARY KEY, v VARCHAR(16382) NOT NULL) ENGINE=InnoDB DEFAULT CHARSET utf8mb4;
CREATE TABLE wa (id INT PRIMARY KEY, g TINYINT NOT NULL, v VARCHAR(16382) NOT NULL) ENGINE=InnoDB DEFAULT CHARSET utf8mb4;
CREATE TABLE wide31 (id INT PRIMARY KEY, ${C31.map((c, i) => `${c} VARCHAR(${i === 30 ? 500 : 528}) NOT NULL`).join(', ')}) ENGINE=InnoDB DEFAULT CHARSET utf8mb4;
CREATE TABLE huge (id INT PRIMARY KEY, sid INT NOT NULL, body LONGTEXT) ENGINE=InnoDB DEFAULT CHARSET utf8mb4;
CREATE TABLE small (id INT PRIMARY KEY, x INT NOT NULL) ENGINE=InnoDB;
${CHARSETS.map(([name, type]) => `CREATE TABLE c_${name} (id INT PRIMARY KEY, sid INT NOT NULL, body ${type}) ENGINE=InnoDB;`).join('\n')}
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
INSERT INTO app.wide SELECT a.n * 3 + b.n, CONCAT(LPAD(a.n * 3 + b.n, 10, '0'), REPEAT('a', 16372)) FROM app.seq a JOIN app.seq b ON b.n < 3 WHERE a.n < 1700;
INSERT INTO app.wa SELECT n, n % 7, CONCAT(REPEAT('a', 16372), LPAD(n, 10, '0')) FROM app.seq WHERE n < 600;
INSERT INTO app.wide31 SELECT n, ${C31.map((_, i) => `CONCAT(LPAD(n * ${i + 1} % 6007, 8, '0'), REPEAT('${String.fromCharCode(97 + (i % 26))}', 242))`).join(', ')} FROM app.seq;
INSERT INTO app.huge VALUES (1, 1, CONCAT(REPEAT(CHAR(0 USING utf8mb4), 20000000), 'x')), (2, 1, REPEAT('a', 20000000)), (3, 2, 'short');
INSERT INTO app.small VALUES (1, 1), (2, 2);
${CHARSETS.map(([name, , chars]) => `INSERT INTO app.c_${name} VALUES (1, 1, REPEAT('a', ${chars})), (2, 1, 'a');`).join('\n')}
DROP TABLE app.seq;
ANALYZE TABLE app.big, app.dim, app.wide, app.wa, app.wide31, app.huge, app.small;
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
    tables: ['big', 'dim', 'wide', 'wa', 'wide31', 'huge', 'small', ...CHARSETS.map(([name]) => `c_${name}`)].map((t) => `app.${t}`),
    serverArgs: ['--tmp-table-size=1073741824', '--max-heap-table-size=1073741824', '--sort-buffer-size=67108864', '--join-buffer-size=67108864', '--read-rnd-buffer-size=67108864', '--big-tables=0', '--read-buffer-size=8388608', '--range-optimizer-max-mem-size=0', '--max-sort-length=8192'],
    serveEnv: env(LONG_MS),
  });
  await s.db.exec(FILL);
  assert.equal(await s.db.value('SELECT CAST(COUNT(*) AS CHAR) FROM app.big'), '2000000');
  assert.equal(await s.db.value('SELECT CAST(MIN(CHAR_LENGTH(v)) AS CHAR) FROM app.wide'), '16382');
  assert.equal(await s.db.value('SELECT CAST(LENGTH(body) AS CHAR) FROM app.huge WHERE id = 1'), '20000001');
  assert.equal(await s.db.value('SELECT CAST(@@global.tmp_table_size AS CHAR)'), '1073741824');
});

after(async () => {
  await s?.stop();
});

/** serve with the short limit from here on. */
async function shortLimit(): Promise<void> {
  if (limitMs === SHORT_MS) return;
  await restartServe(s, env(SHORT_MS));
  limitMs = SHORT_MS;
}

const ALL = /`(big|dim|wide|wa|wide31|huge|small|c_latin1|c_utf16|c_ucs2|c_utf32|c_blob)`/;
const bounded = (sql: string, what: string, count = 1) => acceptedAndBounded(s, sql, ALL, limitMs, { what, count });
/** The same for a read that compares a 20 MB value: its margin is stated in this machine's speed. */
const boundedLarge = (sql: string, what: string, count = 1) => acceptedAndBounded(s, sql, ALL, limitMs, { what, count, largeValue: true });

// ---- the session ---------------------------------------------------------------------------------

// Fails when: the reader's session keeps the server's own tmp_table_size or max_heap_table_size (here 1 GiB), so every tree and in-memory table of a read is bounded by the operator's value, not by 16 MiB (M6-30).
test('MY-R4-COST-SET-01: while a read runs, the reader\'s session has tmp_table_size and max_heap_table_size of 16 MiB (the server\'s own are 1 GiB)', async () => {
  const seen = await readerSessionDuringRead(s, 'app.small', 'SELECT id FROM small', ['tmp_table_size', 'max_heap_table_size']);
  assert.deepEqual(seen.variables, { tmp_table_size: String(16 * MIB), max_heap_table_size: String(16 * MIB) }, 'the two session values while the read waited on the table');
});

// Fails when: the reader's session keeps the server's big_tables (OFF), so a grouped read's in-memory table grows with the rows read (N1: 518 MiB for 31 groups) and is moved to disk in one step MySQL does not interrupt (N2); or it keeps an operator's large sort, join or read buffer (313 MiB measured for one sort at 1 GiB).
test('MY-R4-COST-SET-02 (Addendum 2, C1): while a read runs, the reader\'s session has big_tables ON and sort_buffer_size, join_buffer_size and read_rnd_buffer_size of 262144 (the server\'s own: OFF and 64 MiB each)', async () => {
  for (const [name, value] of [['big_tables', '0'], ['sort_buffer_size', '67108864'], ['join_buffer_size', '67108864'], ['read_rnd_buffer_size', '67108864']] as const) {
    assert.equal(await s.db.value(`SELECT CAST(@@global.${name} AS CHAR)`), value, `the server's own ${name}`);
  }
  const seen = await readerSessionDuringRead(s, 'app.small', 'SELECT id FROM small', ['big_tables', 'sort_buffer_size', 'join_buffer_size', 'read_rnd_buffer_size']);
  assert.deepEqual(seen.variables, { big_tables: 'ON', sort_buffer_size: '262144', join_buffer_size: '262144', read_rnd_buffer_size: '262144' }, 'the four session values while the read waited on the table');
});

// Fails when: the reader's session keeps an operator's read_buffer_size, an unlimited range_optimizer_max_mem_size (0: several IN lists on one index then multiply into ranges with no bound) or a raised max_sort_length (Addendum 3, D1: every variable that bounds what a read may hold is set to MySQL's default).
test('MY-R4-COST-SET-03 (Addendum 3, D1): while a read runs, the reader\'s session has read_buffer_size 131072, range_optimizer_max_mem_size 8388608 and max_sort_length 1024 (the server\'s own: 8 MiB, 0 and 8192)', async () => {
  for (const [name, value] of [['read_buffer_size', '8388608'], ['range_optimizer_max_mem_size', '0'], ['max_sort_length', '8192']] as const) {
    assert.equal(await s.db.value(`SELECT CAST(@@global.${name} AS CHAR)`), value, `the server's own ${name}`);
  }
  const seen = await readerSessionDuringRead(s, 'app.small', 'SELECT id FROM small', ['read_buffer_size', 'range_optimizer_max_mem_size', 'max_sort_length']);
  assert.deepEqual(seen.variables, { read_buffer_size: '131072', range_optimizer_max_mem_size: '8388608', max_sort_length: '1024' }, 'the three session values while the read waited on the table');
});

// ---- the long limit: the one distinct operation on the widest column ---------------------------------

// Fails when: the one COUNT(DISTINCT) keeps a tree as large as the server's tmp_table_size allows (5,100 keys of 65,530 bytes are 318 MiB; with 16 MiB on the session the tree spills to disk).
test('MY-R4-COST-ITEM-01: the one COUNT(DISTINCT) on a full VARCHAR(16382) column (65,530-byte keys, 5,100 distinct), with MIN, MAX and COUNT of it', async () => {
  const c = await bounded('SELECT COUNT(DISTINCT v) AS d, MIN(v) AS lo, MAX(v) AS hi, COUNT(v) AS n FROM wide', 'COUNT(DISTINCT) on 64 KB keys');
  if (!c.answers[0]!.isError) assert.equal(JSON.parse(c.answers[0]!.text).rows[0][0], '5100');
});

// Fails when: SELECT DISTINCT over a 64 KB column keeps its rows in memory past the session's 16 MiB (1,001 rows of 64 KB are 62 MiB).
test('MY-R4-COST-ITEM-02: SELECT DISTINCT over a full VARCHAR(16382) column', async () => {
  await bounded('SELECT DISTINCT v FROM wide', 'DISTINCT on 64 KB values');
});

// ---- the short limit --------------------------------------------------------------------------------

// Fails when: 32 items of the widest bounded columns (both sides of a self-join) make the server hold more than a row at a time.
test('MY-R4-COST-ITEM-03: 32 plain items, the widest bounded columns, both sides of a self-join', async () => {
  await shortLimit();
  const items = [...C31.slice(0, 16).map((c) => `a.${c}`), ...C31.slice(0, 16).map((c) => `b.${c} AS x${c}`)];
  assert.equal(items.length, 32);
  await bounded(`SELECT ${items.join(', ')} FROM wide31 a JOIN wide31 b ON a.id = b.id`, '32 wide items');
});

// Fails when: two 64 KB columns of a self-join are buffered for more than the row being sent.
test('MY-R4-COST-ITEM-04: a full VARCHAR(16382) column from both sides of a self-join', async () => {
  await shortLimit();
  await bounded('SELECT a.v, b.v AS v2 FROM wide a JOIN wide b ON a.id = b.id', 'two 64 KB items');
});

// Addendum 3, D2: a read holds at most 8 aggregate items (COUNT(*) and the one COUNT(DISTINCT) included).
/** Seven aggregates under the JOIN, the heaviest there are (MIN, MAX and SUM of a 100-character column), and seven on one table. */
const AGG7 = ['MIN(b.s)', 'MAX(b.s)', 'SUM(b.s)', 'AVG(b.u)', 'COUNT(b.k)', 'MIN(d.label)', 'MAX(d.label)'].map((x, i) => `${x} AS n${i + 1}`);
const AGG7S = ['MIN(s)', 'MAX(s)', 'SUM(s)', 'AVG(u)', 'COUNT(k)', 'MIN(u)', 'MAX(id)'].map((x, i) => `${x} AS n${i + 1}`);

// Fails when: an aggregate keeps state that grows with the rows read, or the one COUNT(DISTINCT) (2,000,000 distinct 100-character values) keeps more than the session's 16 MiB.
test('MY-R4-COST-ITEM-05: 7 aggregates and the one COUNT(DISTINCT), on 2,000,000 distinct values, under the JOIN (8 aggregate items, the most D2 allows)', async () => {
  await shortLimit();
  await bounded(`SELECT COUNT(DISTINCT b.s) AS dist, ${AGG7.join(', ')} FROM big b JOIN dim d ON b.u = d.id`, '7 aggregates + COUNT(DISTINCT)');
});

// Fails when: the same on one table runs past its limit in the distinct operation's last phase.
test('MY-R4-COST-ITEM-06: 7 aggregates and the one COUNT(DISTINCT) on one table of 2,000,000 rows', async () => {
  await shortLimit();
  await bounded(`SELECT COUNT(DISTINCT s) AS dist, ${AGG7S.join(', ')} FROM big`, '7 aggregates + COUNT(DISTINCT), one table');
});

// Fails when: SELECT DISTINCT at its limit of four items (Addendum 2, C4), the widest there are, keeps more than the session allows, or runs past its limit.
test('MY-R4-COST-ITEM-07: SELECT DISTINCT over four VARCHAR(528) columns, and over three columns of 2,000,000 rows', async () => {
  await shortLimit();
  await bounded(`SELECT DISTINCT ${C31.slice(0, 4).join(', ')} FROM wide31`, 'DISTINCT 4 wide columns');
  await bounded('SELECT DISTINCT s, u, k FROM big', 'DISTINCT on 2,000,000 rows');
  await bounded("SELECT DISTINCT grp FROM big WHERE s NOT LIKE '%zz%'", 'DISTINCT with 10 values over 2,000,000 rows');
});

// Fails when: GROUP BY with 2,000,000 groups and 8 aggregates keeps its groups in memory (the session has big_tables ON: C1), or its sort runs past the limit.
test('MY-R4-COST-ITEM-08: GROUP BY two columns (2,000,000 groups), ordered, with 8 aggregates', async () => {
  await shortLimit();
  await bounded(`SELECT s, u, COUNT(*) AS n0, ${AGG7S.join(', ')} FROM big GROUP BY s, u ORDER BY s, u`, 'GROUP BY 2,000,000 groups');
});

// Addendum 3, D2: the widest grouped read the rules still accept: 4 key columns and 8 MIN/MAX of the widest
// VARCHAR columns. Measured (engines/T7/ev/d2.out, big_tables ON): under 1 MiB of memory, gone 16 to 33 ms
// past the limit, and 150 to 230 MB of temporary disk a second while it runs (TESTCASES.md).
// Fails when: the widest grouped row is held in memory, or its move to disk is one step MySQL does not interrupt (N2).
test('MY-R4-COST-ITEM-10 (D2): GROUP BY four VARCHAR(528) columns with MIN and MAX of four more (8 aggregates): the widest grouped read', async () => {
  await shortLimit();
  const minmax = C31.slice(4, 8).flatMap((c) => [`MIN(${c}) AS lo${c}`, `MAX(${c}) AS hi${c}`]);
  await bounded(`SELECT ${C31.slice(0, 4).join(', ')}, ${minmax.join(', ')} FROM wide31 GROUP BY ${C31.slice(0, 4).join(', ')}`, '4 keys + 8 MIN/MAX, wide');
  await bounded(`SELECT ${C31.slice(0, 4).join(', ')}, ${minmax.join(', ')} FROM wide31 GROUP BY ${C31.slice(0, 4).join(', ')} ORDER BY ${C31.slice(0, 4).join(', ')}`, 'four at once: 4 keys + 8 MIN/MAX, wide, ordered', 4);
});

// Fails when: ORDER BY on an index with nothing matching (a whole scan in index order, a row lookup each) is not stopped at the limit.
test('MY-R4-COST-ITEM-09: ORDER BY an index with a filter that matches nothing', async () => {
  await shortLimit();
  await bounded("SELECT id, s FROM big WHERE s = 'nomatch' ORDER BY k", 'ORDER BY index, no match');
});

// ---- 50 comparisons on the largest bounded values ---------------------------------------------------------

/** Two letters that differ for each i (the near-miss tail of a pattern). */
const tail = (i: number) => String.fromCharCode(98 + (i % 20)) + String.fromCharCode(98 + Math.floor(i / 20));
const A14 = 'a'.repeat(14);
const FIFTY: [string, string, (i: number) => string, string][] = [
  ['01', 'LIKE "contains", 16 characters, near miss', (i) => `v LIKE '%${A14}${tail(i)}%'`, ' OR '],
  ['02', 'LIKE "ends with", 16 characters, near miss', (i) => `v LIKE '%${A14}${tail(i)}'`, ' OR '],
  ['03', 'NOT LIKE "contains", 16 characters', (i) => `v NOT LIKE '%${A14}${tail(i)}%'`, ' AND '],
  ['04', 'LIKE "starts with", 60 characters', (i) => `v LIKE '${'a'.repeat(58)}${tail(i)}%'`, ' OR '],
  ['05', '= a 60-character text', (i) => `v = '${'a'.repeat(58)}${tail(i)}'`, ' OR '],
  ['06', '< and >=', (i) => (i % 2 ? `v < '${'a'.repeat(58)}${tail(i)}'` : `v >= '${'a'.repeat(58)}${tail(i)}z'`), ' AND '],
  ['07', 'BETWEEN two 22-character texts', (i) => `v BETWEEN '${'a'.repeat(20)}${tail(i)}' AND '${'a'.repeat(20)}${tail(i)}z'`, ' OR '],
];
for (const [id, what, make, join] of FIFTY) {
  // Fails when: 50 comparisons of this kind on full 16,382-character values hold memory per comparison, or are not stopped between rows.
  test(`MY-R4-COST-WHERE-${id}: 50 comparisons on full VARCHAR(16382) values: ${what}`, async () => {
    await shortLimit();
    await bounded(`SELECT id FROM wa WHERE ${Array.from({ length: 50 }, (_, i) => make(i)).join(join)}`, `50 x ${what}`);
  });
}

// The largest IN lists the 4,000-character text can hold (A-R7-11: 50 lists of 100 literals of 1,000
// characters is 5,000,000 characters; the text limit leaves about 3,900 characters of literals in all).
const IN_LISTS: [string, string, string][] = [
  ['08', 'one list of three 1,000-character texts', `v IN (${[0, 1, 2].map((i) => `'${'a'.repeat(999)}${i}'`).join(', ')})`],
  ['09', '50 lists of 10 short texts', Array.from({ length: 50 }, (_, i) => `v IN (${Array.from({ length: 10 }, (_, j) => `'${String.fromCharCode(97 + (i % 26))}${j}'`).join(', ')})`).join(' OR ')],
  ['10', '9 lists of 100 one-character texts', Array.from({ length: 9 }, (_, i) => `v IN (${Array.from({ length: 100 }, (_, j) => `'${String.fromCharCode(0x4e00 + i * 100 + j)}'`).join(',')})`).join(' OR ')],
];
for (const [id, what, where] of IN_LISTS) {
  // Fails when: an IN list at the text's limit, on full 16,382-character values, holds memory per literal or is not stopped between rows.
  test(`MY-R4-COST-WHERE-${id}: the largest IN lists on full VARCHAR(16382) values: ${what}`, async () => {
    await shortLimit();
    await bounded(`SELECT id FROM wa WHERE ${where}`, what);
  });
}

// ---- the one comparison on a 20 MB TEXT value --------------------------------------------------------------

const B49 = Array.from({ length: 49 }, (_, i) => `sid = ${i + 100}`).join(' OR ');
const A15B = `${'a'.repeat(15)}b`;
const ONE: [string, string, string][] = [
  ['01', '=', "body = 'x'"],
  ['02', '<>', "body <> 'x'"],
  ['03', '<', "body < 'y'"],
  ['04', 'BETWEEN', "body BETWEEN 'b' AND 'y'"],
  ['05', 'IN (100 texts of 28 characters)', `body IN (${Array.from({ length: 100 }, (_, j) => `'${'v'.repeat(24)}${String(j).padStart(4, '0')}'`).join(',')})`],
  ['06', 'IN (100 texts that start like the value)', `body IN (${Array.from({ length: 100 }, (_, j) => `'x${j || ''}'`).join(',')})`],
  ['07', 'NOT IN (100 texts)', `body NOT IN (${Array.from({ length: 100 }, (_, j) => `'w${j}'`).join(',')})`],
  ['09', 'LIKE "contains", 16 characters, the near miss (15 a, then b)', `body LIKE '%${A15B}%'`],
  ['10', 'LIKE "ends with", 16 characters, near miss', `body LIKE '%${A15B}'`],
  ['11', 'NOT LIKE "contains", 16 characters, near miss', `body NOT LIKE '%${A15B}%'`],
  ['12', 'LIKE "starts with", 100 characters', `body LIKE '${'a'.repeat(98)}b%'`],
];
for (const [id, what, cond] of ONE) {
  // Fails when: the one comparison MySQL makes inside a 20 MB value runs past the limit by more than the margin for a 20 MB value, or the 49 comparisons beside it add copies of the value.
  test(`MY-R4-COST-TEXT-${id}: the one comparison on the 20 MB TEXT values, 49 comparisons on a bounded column beside it: ${what}`, async () => {
    await shortLimit();
    await boundedLarge(`SELECT id FROM huge WHERE ${cond} OR ${B49}`, `${what} on 20 MB`);
  });
}

// Fails when: under the JOIN the comparison on the 20 MB value is made more than once between two checks of the limit, or the join buffers the values.
test('MY-R4-COST-TEXT-13: the near-miss LIKE on the 20 MB values under the JOIN, the TEXT table first and second', async () => {
  await shortLimit();
  await boundedLarge(`SELECT h.id, m.x FROM huge h JOIN small m ON h.sid = m.id WHERE h.body LIKE '%${A15B}%' OR ${Array.from({ length: 49 }, (_, i) => `m.x = ${i + 100}`).join(' OR ')}`, 'LIKE on 20 MB under the JOIN');
  await boundedLarge(`SELECT b.id, h.id AS hid FROM big b JOIN huge h ON b.grp = h.id WHERE h.body LIKE '%${A15B}%' OR ${Array.from({ length: 49 }, (_, i) => `b.s = 'no${i}'`).join(' OR ')}`, 'LIKE on 20 MB, joined to 2,000,000 rows');
});

// Fails when: a 20 MB value selected beside the one comparison on it is held in more copies than the bound allows.
test('MY-R4-COST-TEXT-14: the 20 MB column selected, with the one comparison on it', async () => {
  await shortLimit();
  const c = await cost(s, "SELECT id, body FROM huge WHERE body = 'x' OR sid = 2", ALL, limitMs, 1, { largeValue: true });
  assert.equal(c.reached, 1, `the rulings accept this read: ${c.answers[0]!.text.slice(0, 300)}`);
  // The row holds 20 MB: Chopmark may answer that a row is larger than it takes; the bounds are what is asked here.
  assertBounded(c, limitMs, 1, 'one 20 MB value selected and compared');
});

// ---- D3: the one comparison on a 20 MB value that is not utf8mb4 --------------------------------------------
//
// Measured before writing (engines/T7/ev/d3.out, d3b.out; the full reader session of C1 and D1): every
// cell inside the bounds. 19 MiB of memory in each; the longest step is the near-miss LIKE inside the one
// row: 0.3 s (utf32), 0.6 s (latin1, BLOB), 0.7 s (ucs2), 0.9 s (utf16) past a 100 ms limit. MySQL turns
// the literal into the column's character set once; it never converts the stored value. A literal the
// column's character set cannot hold is an error from MySQL at once (3854), at no cost. So D3's verdict
// is: accepted, and proved here.
const CS_KINDS: [string, string][] = [
  ['=', "body = 'a'"],
  ['IN (100 texts)', `body IN (${Array.from({ length: 100 }, (_, j) => (j === 50 ? "'a'" : `'a${String.fromCharCode(98 + (j % 20))}${j}'`)).join(',')})`],
  ['BETWEEN', "body BETWEEN 'a' AND 'ab'"],
  ['LIKE "starts with", 100 characters', `body LIKE '${'a'.repeat(98)}b%'`],
  ['LIKE "contains", the 16-character near miss', `body LIKE '%${A15B}%'`],
  ['LIKE "ends with", the 16-character near miss', `body LIKE '%${A15B}'`],
  ['NOT LIKE "contains", the 16-character near miss', `body NOT LIKE '%${A15B}%'`],
];
for (const [name, type] of CHARSETS) {
  // Fails when: a comparison with a utf8mb4 literal makes MySQL convert or copy the 20 MB value of this column (memory past the bound), or scan it past the limit plus the margin for a 20 MB value; or the build refuses the comparison although it stays inside the bounds (D3).
  test(`MY-R4-COST-CS-${name} (D3): the one comparison on a 20 MB value in a ${type} column, each kind, 49 comparisons on a bounded column beside it: accepted, inside both bounds`, async () => {
    await shortLimit();
    for (const [what, cond] of CS_KINDS) await boundedLarge(`SELECT id FROM c_${name} WHERE ${cond} OR ${B49}`, `${what} on 20 MB of ${name}`);
  });
}

// ---- four at once ------------------------------------------------------------------------------------------

// Fails when: four of the worst reads at once hold more than four times the bound, or one of them is not gone within the limit plus 3 s.
test('MY-R4-COST-X4-01: four at once: 7 aggregates and the one COUNT(DISTINCT) under the JOIN', async () => {
  await shortLimit();
  await bounded(`SELECT COUNT(DISTINCT b.s) AS dist, ${AGG7.join(', ')} FROM big b JOIN dim d ON b.u = d.id`, 'four x 7 aggregates + COUNT(DISTINCT)', 4);
});

test('MY-R4-COST-X4-02: four at once: GROUP BY 2,000,000 groups with 8 aggregates', async () => {
  await shortLimit();
  await bounded(`SELECT s, u, COUNT(*) AS n0, ${AGG7S.join(', ')} FROM big GROUP BY s, u ORDER BY s, u`, 'four x GROUP BY', 4);
});

test('MY-R4-COST-X4-03: four at once: the near-miss LIKE on the 20 MB values with 49 comparisons beside it', async () => {
  await shortLimit();
  await boundedLarge(`SELECT id FROM huge WHERE body LIKE '%${A15B}%' OR ${B49}`, 'four x LIKE on 20 MB', 4);
});

test('MY-R4-COST-X4-04: four at once: 50 near-miss LIKE on full VARCHAR(16382) values', async () => {
  await shortLimit();
  await bounded(`SELECT id FROM wa WHERE ${Array.from({ length: 50 }, (_, i) => `v LIKE '%${A14}${tail(i)}%'`).join(' OR ')}`, 'four x 50 LIKE', 4);
});
