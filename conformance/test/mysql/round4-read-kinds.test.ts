// Addendum 2 of M6-rulings.md (fix round 4), the rules it adds to a read's text. Each is accepted at
// its limit, with MySQL's own rows, and refused one past it before any connection (with the positive
// anchor of helpers/narrow.ts):
//
//   C2  A literal has the kind of its column: a number, TRUE or FALSE only with a numeric column
//       (integers, DECIMAL, FLOAT, DOUBLE, BIT, YEAR); a text only with a column that is not numeric
//       (strings, binary, dates and times, ENUM, SET, TEXT, BLOB). So an IN list and a BETWEEN hold
//       one kind, and NULL is no member of an IN list. The refusal says which kind the column takes.
//       (N3: a list of one number and 99 texts made MySQL compare a 20 MB value 99 times in one row.)
//   C3  COUNT(col) takes a bounded column only. A read names at most two columns of unbounded type,
//       every mention counted, items and WHERE, both tables; `*` counts each one it expands to, and
//       the refusal then lists them. (N4: 55 to 115 MiB of mysqld memory per 20 MB value.)
//   C4  GROUP BY names at most 4 columns; SELECT DISTINCT has at most 4 items.
//   D2  (Addendum 3) At most 8 aggregate items in one read, COUNT(*) included.
//   C5  Type families for the JOIN (B4): all integers one, DECIMAL one, FLOAT and DOUBLE one, each
//       date and time type its own, strings by collation. An alias equal to a column of the other
//       table is refused (R4-6).
//
//   MY-R4-KIND-..   C2    MY-R4-UNB-..   C3    MY-R4-FOUR-..   C4    MY-R4-FAM-..   C5
//
// Assumptions: A-R7-22 to A-R7-26 (ASSUMPTIONS.md, "Seventh round").

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Cell, TextConnection } from './helpers/mysql-server.ts';
import { namesOnlyWhatItHolds, refusedBeforeAnyConnection, within } from './helpers/narrow.ts';
import { startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE k (id INT PRIMARY KEY, i INT NOT NULL, de DECIMAL(10,2) NOT NULL, db DOUBLE NOT NULL, bt BIT(8) NOT NULL, yr YEAR NOT NULL,
  vc VARCHAR(20) NOT NULL, ch CHAR(5) NOT NULL, dt DATE NOT NULL, dtm DATETIME NOT NULL, en ENUM('a','b','c') NOT NULL, tx TEXT NOT NULL, flag TINYINT(1) NOT NULL) ENGINE=InnoDB;
INSERT INTO k VALUES
 (1, 1, 10.50, 1.5, b'00000101', 2025, 'a', 'a', '2026-01-01', '2026-01-01 10:00:00', 'a', 'x', 1),
 (2, 2, 20.00, 2.5, b'00000110', 2026, '1', '1', '2026-01-02', '2026-01-02 10:00:00', 'b', 'y', 0),
 (3, 3, 30.25, 3.5, b'00000111', 2027, 'c', 'c', '2026-01-03', '2026-01-03 10:00:00', 'c', '1', 1);
CREATE TABLE docs3 (id INT PRIMARY KEY, n INT NOT NULL, a TEXT NULL, b MEDIUMTEXT NULL, c BLOB NULL, s VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO docs3 VALUES (1, 1, 'a1', 'b1', 'c1', 'one'), (2, 2, NULL, 'b2', NULL, 'two'), (3, 1, 'a3', NULL, 'c3', 'three');
CREATE TABLE d3 (id INT PRIMARY KEY, title VARCHAR(20) NOT NULL, summary TEXT NULL, content MEDIUMTEXT NULL, attachment BLOB NULL) ENGINE=InnoDB;
INSERT INTO d3 VALUES (1, 'first', 'sum', 'con', 'att');
CREATE TABLE d2 (id INT PRIMARY KEY, t1 TEXT NULL, j JSON NULL) ENGINE=InnoDB;
INSERT INTO d2 VALUES (1, 't', '{"k": 1}'), (2, NULL, NULL);
CREATE TABLE e (id INT PRIMARY KEY, body TEXT NULL, x INT NOT NULL) ENGINE=InnoDB;
INSERT INTO e VALUES (1, 'e1', 10), (2, 'e2', 20);
CREATE TABLE g5 (id INT PRIMARY KEY, c1 INT NOT NULL, c2 INT NOT NULL, c3 INT NOT NULL, c4 INT NOT NULL, c5 INT NOT NULL) ENGINE=InnoDB;
INSERT INTO g5 VALUES (1, 1, 1, 1, 1, 1), (2, 1, 1, 1, 1, 2), (3, 1, 1, 1, 2, 2), (4, 2, 2, 2, 2, 2);
CREATE TABLE fa (id INT PRIMARY KEY, d DATE NOT NULL, code VARCHAR(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NOT NULL, f FLOAT NOT NULL, UNIQUE KEY fa_d (d), UNIQUE KEY fa_code (code), UNIQUE KEY fa_f (f)) ENGINE=InnoDB;
INSERT INTO fa VALUES (1, '2026-01-01', 'a', 1.5), (2, '2026-01-02', 'b', 2.5);
CREATE TABLE fb (oid INT PRIMARY KEY, big BIGINT NOT NULL, tiny TINYINT NOT NULL, de DECIMAL(10,0) NOT NULL, dtm DATETIME NOT NULL, code VARCHAR(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL, dbl DOUBLE NOT NULL, d DATE NOT NULL) ENGINE=InnoDB;
INSERT INTO fb VALUES (10, 1, 1, 1, '2026-01-01 00:00:00', 'A', 1.5, '2026-01-01'), (11, 2, 2, 2, '2026-01-02 00:00:00', 'b', 2.5, '2026-01-02');
`;
const TABLES = ['k', 'docs3', 'd3', 'd2', 'e', 'g5', 'fa', 'fb'];

let s: MysqlScenario;
let oracle: TextConnection;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: TABLES.map((t) => `app.${t}`), serveEnv: { CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '3600000' } });
  oracle = await s.mysql.root('app');
  await oracle.exec("SET SESSION sql_mode = 'STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION,NO_AUTO_VALUE_ON_ZERO,ONLY_FULL_GROUP_BY', div_precision_increment = 4, collation_connection = utf8mb4_0900_bin");
});

after(async () => {
  await oracle?.end();
  await s?.stop();
});

const anchor = (token: string) => `SELECT id FROM k WHERE vc = '${token}'`;
const sorted = (rows: Cell[][]) => rows.map((r) => JSON.stringify(r)).sort();

/** Accepted, with MySQL's own rows for the same text. */
async function accepted(sql: string, why: string): Promise<void> {
  const answer = await within(30_000, 'the read', s.agent.raw('read', { sql }));
  assert.ok(!answer.isError, `refused (${why}): ${sql} -> ${answer.text.slice(0, 300)}`);
  assert.deepEqual(sorted(JSON.parse(answer.text).rows), sorted(await oracle.rows(sql)), `${why}: ${sql}`);
}

/** Refused before any connection; the refusal states the facts and no false one. */
async function refused(sql: string, why: string, says: RegExp[] = []): Promise<string> {
  const text = await refusedBeforeAnyConnection(s, sql, anchor, { why });
  namesOnlyWhatItHolds(sql, text);
  for (const p of says) assert.match(text, p, `the refusal does not state the fact ${p} (${why}): ${sql} -> ${text.slice(0, 300)}`);
  return text;
}

// ---- C2: a literal has the kind of its column ---------------------------------------------------

/** The refusal of a text against a numeric column says to write the number without quotes; of a number against another column, to write the value in quotes. */
const WANTS_NUMBER = /without quot|unquoted|\ba number\b/i;
const WANTS_TEXT = /in (single )?quot|quoted/i;

interface Kind {
  col: string;
  type: string;
  numeric: boolean;
  /** Two literals of the column's kind, and two of the other kind. */
  right: [string, string];
  wrong: [string, string];
}
const KINDS: Kind[] = [
  { col: 'i', type: 'INT', numeric: true, right: ['1', '2'], wrong: ["'1'", "'2'"] },
  { col: 'de', type: 'DECIMAL', numeric: true, right: ['10.50', '20.00'], wrong: ["'10.50'", "'20.00'"] },
  { col: 'db', type: 'DOUBLE', numeric: true, right: ['1.5', '2.5'], wrong: ["'1.5'", "'2.5'"] },
  { col: 'bt', type: 'BIT', numeric: true, right: ['5', '6'], wrong: ["'5'", "'6'"] },
  { col: 'yr', type: 'YEAR', numeric: true, right: ['2025', '2026'], wrong: ["'2025'", "'2026'"] },
  { col: 'vc', type: 'VARCHAR', numeric: false, right: ["'1'", "'a'"], wrong: ['1', '2'] },
  { col: 'ch', type: 'CHAR', numeric: false, right: ["'1'", "'a'"], wrong: ['1', '2'] },
  { col: 'dt', type: 'DATE', numeric: false, right: ["'2026-01-01'", "'2026-01-02'"], wrong: ['20260101', '20260102'] },
  { col: 'dtm', type: 'DATETIME', numeric: false, right: ["'2026-01-01 10:00:00'", "'2026-01-02 10:00:00'"], wrong: ['20260101100000', '20260102100000'] },
  { col: 'en', type: 'ENUM', numeric: false, right: ["'a'", "'b'"], wrong: ['1', '2'] },
  { col: 'tx', type: 'TEXT', numeric: false, right: ["'1'", "'x'"], wrong: ['1', '2'] },
];
const forms = (c: string, [a, b]: [string, string]): [string, string][] => [
  ['=', `${c} = ${a}`],
  ['<>', `${c} <> ${a}`],
  ['<', `${c} < ${b}`],
  ['BETWEEN', `${c} BETWEEN ${a} AND ${b}`],
  ['IN', `${c} IN (${a}, ${b})`],
  ['NOT IN', `${c} NOT IN (${b})`],
];

for (const kind of KINDS) {
  const want = kind.numeric ? 'a number' : 'a quoted text';
  // Fails when: the build's kind rule cuts comparisons the ruling keeps: a literal of the column's own kind, in each comparison.
  test(`MY-R4-KIND-A-${kind.type}: a ${kind.type} column compared with ${want}, in each comparison kind: accepted, MySQL's own rows`, async () => {
    for (const [, cond] of forms(kind.col, kind.right)) await accepted(`SELECT id FROM k WHERE ${cond}`, `${kind.type} with ${want}`);
    if (!kind.numeric) await accepted(`SELECT id FROM k WHERE ${kind.col} LIKE 'a%'`, `${kind.type} with LIKE`);
  });
  // Fails when: a literal of the other kind is sent: MySQL then converts every stored value (a text column against a number), or the literal (a quoted number), and the answer can mislead (R6b-10); in an IN list it stops MySQL searching the list as sorted (N3).
  test(`MY-R4-KIND-R-${kind.type}: a ${kind.type} column compared with ${kind.numeric ? 'a quoted text' : 'a number'}, in each comparison kind: refused before any connection, saying which kind the column takes`, async () => {
    const says = [kind.numeric ? WANTS_NUMBER : WANTS_TEXT, new RegExp(`\\b${kind.col}\\b`)];
    for (const [, cond] of forms(kind.col, kind.wrong)) await refused(`SELECT id FROM k WHERE ${cond}`, `${kind.type} with the wrong kind of literal`, says);
    if (kind.numeric) await refused(`SELECT id FROM k WHERE ${kind.col} LIKE '1%'`, `LIKE (a text pattern) on a ${kind.type} column`, [new RegExp(`\\b${kind.col}\\b`)]);
    else for (const b of ['TRUE', 'FALSE']) await refused(`SELECT id FROM k WHERE ${kind.col} = ${b}`, `${b} against a ${kind.type} column`, [new RegExp(`\\b${kind.col}\\b`)]);
  });
}

// Fails when: TRUE and FALSE are refused with a numeric column (the ruling keeps them there).
test('MY-R4-KIND-A-BOOL: TRUE and FALSE with numeric columns: accepted, MySQL\'s own rows', async () => {
  for (const sql of ['SELECT id FROM k WHERE flag = TRUE', 'SELECT id FROM k WHERE flag <> FALSE', 'SELECT id FROM k WHERE i = TRUE', 'SELECT id FROM k WHERE flag IN (TRUE, FALSE)']) await accepted(sql, 'TRUE or FALSE with a numeric column');
});

// Fails when: an IN list or a BETWEEN of two kinds is sent (N3: one number among 99 texts on a 20 MB value ran 3.3 s past the limit inside one row).
test('MY-R4-KIND-R-MIXED: an IN list and a BETWEEN that mix the kinds are refused, on a numeric and on a text column', async () => {
  for (const sql of [
    "SELECT id FROM k WHERE vc IN ('a', 1)",
    "SELECT id FROM k WHERE vc IN (1, 'a')",
    "SELECT id FROM k WHERE vc NOT IN ('a', 'b', TRUE)",
    "SELECT id FROM k WHERE tx IN (1.5, 'x')",
    "SELECT id FROM k WHERE i IN (1, '2')",
    "SELECT id FROM k WHERE i NOT IN ('1', 2, 3)",
    "SELECT id FROM k WHERE i BETWEEN 1 AND '3'",
    "SELECT id FROM k WHERE vc BETWEEN 'a' AND 3",
    "SELECT id FROM k WHERE dt BETWEEN '2026-01-01' AND 20260103",
  ]) await refused(sql, 'two kinds of literal in one list or range');
  // The read of N3 itself: one number and 99 texts on a TEXT column.
  await refused(`SELECT id FROM k WHERE tx IN (${Array.from({ length: 100 }, (_, j) => (j === 0 ? '1' : `'w${j}'`)).join(', ')})`, 'N3: IN (1, 99 texts) on a TEXT column', [WANTS_TEXT]);
});

// Fails when: NULL is taken as a member of an IN list (never equal: IN gives no row, NOT IN gives none at all), or refused without naming IS [NOT] NULL.
test('MY-R4-KIND-R-NULL: NULL in an IN list is refused, and the reason names IS [NOT] NULL', async () => {
  for (const sql of ["SELECT id FROM k WHERE vc IN ('a', NULL)", 'SELECT id FROM k WHERE i IN (NULL)', 'SELECT id FROM k WHERE i NOT IN (1, NULL, 3)', "SELECT id FROM k WHERE tx NOT IN (NULL, 'x')"]) {
    await refused(sql, 'NULL in an IN list', [/IS (\[NOT\] |NOT )?NULL/]);
  }
});

// ---- C3: columns of unbounded type, counted over the whole read ---------------------------------------

// Fails when: COUNT(col) is taken on a TEXT, BLOB or JSON column (95 to 115 MiB of mysqld memory per 20 MB value; 916 MiB for eight), or COUNT(*) and COUNT of a bounded column are cut with it.
test('MY-R4-UNB-01 (C3): COUNT(col) on a TEXT, a MEDIUMTEXT, a BLOB and a JSON column is refused; COUNT(*) and COUNT of a bounded column stay', async () => {
  for (const [sql, col] of [['SELECT COUNT(a) AS x FROM docs3', 'a'], ['SELECT COUNT(b) AS x FROM docs3', 'b'], ['SELECT COUNT(c) AS x FROM docs3', 'c'], ['SELECT COUNT(j) AS x FROM d2', 'j'], ['SELECT n, COUNT(a) AS x FROM docs3 GROUP BY n', 'a']] as const) {
    await refused(sql, 'COUNT(col) on a column of unbounded type', [new RegExp(`\\b${col}\\b`)]);
  }
  for (const sql of ['SELECT COUNT(*) AS x FROM docs3', 'SELECT COUNT(s) AS x, COUNT(n) AS y FROM docs3', 'SELECT COUNT(*) AS x FROM docs3 WHERE a IS NOT NULL', 'SELECT n, COUNT(*) AS x FROM docs3 WHERE c IS NOT NULL GROUP BY n']) await accepted(sql, 'COUNT(*) or COUNT of a bounded column');
});

const TWO: [string, string][] = [
  ['items only', 'SELECT id, a, b FROM docs3'],
  ['an item and a comparison on another', "SELECT a FROM docs3 WHERE b = 'b1'"],
  ['one column, as an item and under IS NOT NULL', 'SELECT id, a FROM docs3 WHERE a IS NOT NULL'],
  ['WHERE only', 'SELECT id FROM docs3 WHERE a IS NULL OR c IS NULL'],
  ['one of each table', 'SELECT d.a, e.body FROM docs3 d JOIN e ON d.n = e.id'],
  ['both sides of a self-join', 'SELECT x.id, x.a, y.a AS other FROM docs3 x JOIN docs3 y ON x.id = y.id'],
  ['`*` over a table with one', 'SELECT * FROM e'],
  ['`*` over a table with two (a TEXT and a JSON)', 'SELECT * FROM d2'],
];
const THREE: [string, string][] = [
  ['items only', 'SELECT a, b, c FROM docs3'],
  ['two items and IS NULL on a third', 'SELECT a, b FROM docs3 WHERE c IS NULL'],
  ['one column mentioned three times', "SELECT a FROM docs3 WHERE a IS NOT NULL AND a <> 'x'"],
  ['WHERE only', 'SELECT id FROM docs3 WHERE a IS NULL AND b IS NULL AND c IS NULL'],
  ['two of one table and one of the other', 'SELECT d.a, d.b, e.body FROM docs3 d JOIN e ON d.n = e.id'],
  ['an item of one table, IS NULL on two of the other', 'SELECT e.body FROM docs3 d JOIN e ON d.n = e.id WHERE d.a IS NULL OR d.c IS NULL'],
  ['both sides of a self-join and one more', 'SELECT x.a, y.a AS other, y.b AS third FROM docs3 x JOIN docs3 y ON x.id = y.id'],
  ['one of one table and two of the other, in WHERE only', 'SELECT e.id FROM e JOIN docs3 d ON d.n = e.id WHERE e.body IS NULL OR d.a IS NULL OR d.b IS NULL'],
];
for (const [i, [what, sql]] of TWO.entries()) {
  // Fails when: the count of unbounded columns is set below two, or a mention is counted twice.
  test(`MY-R4-UNB-A${String(i + 1).padStart(2, '0')} (C3): two mentions of columns of unbounded type, ${what}: accepted, MySQL's own rows`, async () => {
    await accepted(sql, 'two mentions of unbounded columns');
  });
}
for (const [i, [what, sql]] of THREE.entries()) {
  // Fails when: a third mention of a column of unbounded type is accepted in this arrangement (each 20 MB value read costs the server 19 to 55 MiB).
  test(`MY-R4-UNB-R${String(i + 1).padStart(2, '0')} (C3): three mentions of columns of unbounded type, ${what}: refused before any connection`, async () => {
    await refused(sql, 'three mentions of unbounded columns', [/\b(2|two)\b/i]);
  });
}

// Fails when: `*` over three columns of unbounded type is expanded and sent (SELECT * of eight 20 MB values: 439 MiB), or refused without the list of those columns, so the agent cannot name the ones it needs.
test('MY-R4-UNB-R09 (C3): `*` that expands to three columns of unbounded type is refused, and the reason lists them', async () => {
  const text = await refused('SELECT * FROM d3', '`*` over three unbounded columns', [/\b(2|two)\b/i]);
  const reason = text.split(' The read takes one statement')[0]!;
  for (const col of ['summary', 'content', 'attachment']) assert.match(reason, new RegExp(`\\b${col}\\b`), `the reason does not list the unbounded column ${col}: ${reason}`);
  assert.doesNotMatch(reason, /\btitle\b/, `the reason lists a bounded column: ${reason}`);
  await refused('SELECT * FROM docs3 x JOIN e ON x.n = e.id', '`*` over both tables: four unbounded columns');
  await accepted('SELECT id, title, summary, attachment FROM d3', 'two of the three, named');
});

// ---- C4: at most four ------------------------------------------------------------------------------------

// Fails when: GROUP BY takes more than four columns (each wide grouped column costs a page of temporary disk per row: 0.5 GB a second, measured), or fewer than four.
test('MY-R4-FOUR-01 (C4): GROUP BY four columns is accepted; five are refused, naming 4', async () => {
  await accepted('SELECT c1, c2, c3, c4, COUNT(*) AS n, MAX(c5) AS hi FROM g5 GROUP BY c1, c2, c3, c4', 'GROUP BY 4 columns');
  await accepted('SELECT COUNT(*) AS n FROM g5 GROUP BY c1, c2, c3, c4', 'GROUP BY 4 columns, none selected');
  await refused('SELECT c1, c2, c3, c4, c5, COUNT(*) AS n FROM g5 GROUP BY c1, c2, c3, c4, c5', 'GROUP BY 5 columns', [/\b4\b|\bfour\b/i]);
  await refused('SELECT COUNT(*) AS n FROM g5 GROUP BY c1, c2, c3, c4, c5', 'GROUP BY 5 columns, none selected', [/\b4\b|\bfour\b/i]);
  await refused('SELECT COUNT(*) AS n FROM g5 x JOIN g5 y ON x.id = y.id GROUP BY x.c1, x.c2, x.c3, y.c1, y.c2', 'GROUP BY 5 columns of two tables', [/\b4\b|\bfour\b/i]);
});

// Fails when: SELECT DISTINCT takes more than four items, or fewer than four.
test('MY-R4-FOUR-02 (C4): SELECT DISTINCT with four items is accepted; with five it is refused, naming 4', async () => {
  await accepted('SELECT DISTINCT c1, c2, c3, c4 FROM g5', 'DISTINCT 4 items');
  await refused('SELECT DISTINCT c1, c2, c3, c4, c5 FROM g5', 'DISTINCT 5 items', [/\b4\b|\bfour\b/i]);
  await refused('SELECT DISTINCT x.c1, x.c2, x.c3, y.c4 AS d4, y.c5 AS d5 FROM g5 x JOIN g5 y ON x.id = y.id', 'DISTINCT 5 items of two tables', [/\b4\b|\bfour\b/i]);
  await accepted('SELECT c1, c2, c3, c4, c5 FROM g5', 'five plain items without DISTINCT');
});

// Fails when: a read takes more than 8 aggregate items (C4 bounds the group key, this bounds the grouped row: MIN and MAX of many wide columns make each group's row as wide as N2's), or COUNT(*) is not counted, or 8 are refused.
test('MY-R4-FOUR-03 (Addendum 3, D2): 8 aggregate items are accepted, COUNT(*) among them; 9 are refused, naming 8', async () => {
  await accepted('SELECT COUNT(*) AS n, MIN(c1) AS a1, MAX(c1) AS a2, SUM(c2) AS a3, AVG(c3) AS a4, COUNT(c4) AS a5, MIN(c5) AS a6, MAX(c5) AS a7 FROM g5', '8 aggregates, no GROUP BY');
  await accepted('SELECT c1, c2, c3, c4, COUNT(*) AS n, MIN(c5) AS a1, MAX(c5) AS a2, SUM(c5) AS a3, AVG(c5) AS a4, COUNT(c5) AS a5, COUNT(DISTINCT c5) AS a6, MIN(id) AS a7 FROM g5 GROUP BY c1, c2, c3, c4', '4 key columns and 8 aggregates: the widest grouped read');
  await refused('SELECT COUNT(*) AS n, MIN(c1) AS a1, MAX(c1) AS a2, SUM(c2) AS a3, AVG(c3) AS a4, COUNT(c4) AS a5, MIN(c5) AS a6, MAX(c5) AS a7, SUM(c5) AS a8 FROM g5', '9 aggregates, COUNT(*) the first', [/\b8\b|\beight\b/i]);
  await refused('SELECT MIN(c1) AS a1, MAX(c1) AS a2, SUM(c2) AS a3, AVG(c3) AS a4, COUNT(c4) AS a5, MIN(c5) AS a6, MAX(c5) AS a7, SUM(c5) AS a8, COUNT(*) AS n FROM g5', '9 aggregates, COUNT(*) the ninth', [/\b8\b|\beight\b/i]);
  await refused('SELECT c1, MIN(c2) AS a1, MAX(c2) AS a2, MIN(c3) AS a3, MAX(c3) AS a4, MIN(c4) AS a5, MAX(c4) AS a6, MIN(c5) AS a7, MAX(c5) AS a8, COUNT(DISTINCT id) AS a9 FROM g5 GROUP BY c1', '9 aggregates grouped, the ninth the COUNT(DISTINCT)', [/\b8\b|\beight\b/i]);
});

// ---- C5: type families of the JOIN, and aliases across the tables --------------------------------------------

// Fails when: two integer types are taken as two families (TINYINT, INT and BIGINT are one), or FLOAT and DOUBLE.
test('MY-R4-FAM-01 (C5): a JOIN of INT with BIGINT, of INT with TINYINT, of FLOAT with DOUBLE, of DATE with DATE: accepted, MySQL\'s own rows', async () => {
  for (const sql of [
    'SELECT fa.id, fb.oid FROM fa JOIN fb ON fa.id = fb.big',
    'SELECT fa.id, fb.oid FROM fa JOIN fb ON fb.tiny = fa.id',
    'SELECT fa.id, fb.oid FROM fa JOIN fb ON fa.f = fb.dbl',
    'SELECT fa.id, fb.oid FROM fa JOIN fb ON fa.d = fb.d',
  ]) await accepted(sql, 'one type family on both sides');
});

// Fails when: a JOIN across two type families is sent: the key then bounds nothing, or MySQL converts every row (R6b-9).
test('MY-R4-FAM-02 (C5): a JOIN of INT with DECIMAL, of DATE with DATETIME, of INT with DOUBLE, of DECIMAL with DOUBLE, and of two VARCHARs of different collations: refused before any connection', async () => {
  for (const [sql, what] of [
    ['SELECT fa.id FROM fa JOIN fb ON fa.id = fb.de', 'INT with DECIMAL'],
    ['SELECT fa.id FROM fa JOIN fb ON fa.d = fb.dtm', 'DATE with DATETIME'],
    ['SELECT fa.id FROM fa JOIN fb ON fa.id = fb.dbl', 'INT with DOUBLE'],
    ['SELECT fa.id FROM fa JOIN fb ON fa.f = fb.de', 'FLOAT with DECIMAL'],
    ['SELECT fa.id FROM fa JOIN fb ON fa.code = fb.code', 'utf8mb4_0900_ai_ci with utf8mb4_general_ci'],
  ] as const) await refused(sql, `a JOIN of ${what}`);
});

// Fails when: an item's alias equal to a column of the other table of the JOIN is accepted (R4-6 as C5 reads it), also where its own table has a column of that name.
test('MY-R4-FAM-03 (C5): an alias equal to a column name of the other table is refused; an alias that is no column of either is accepted', async () => {
  await refused('SELECT fa.id AS oid FROM fa JOIN fb ON fa.id = fb.big', 'an alias equal to a column of the other table (fb.oid)');
  await refused('SELECT fb.code AS code FROM fa JOIN fb ON fa.id = fb.big', 'an alias equal to its own column\'s name and to the other table\'s column of that name (fa.code)');
  await refused('SELECT COUNT(*) AS dtm FROM fa JOIN fb ON fa.id = fb.big', 'an aggregate\'s alias equal to a column of the second table');
  await accepted('SELECT fa.id AS left_id, fb.code AS right_code FROM fa JOIN fb ON fa.id = fb.big', 'aliases that are no column of either table');
  await accepted('SELECT fa.id AS id, fb.oid AS oid FROM fa JOIN fb ON fa.id = fb.big', 'aliases equal to their own columns, which only one table has');
});
