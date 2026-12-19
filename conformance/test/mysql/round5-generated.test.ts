// M6-rulings.md, Addendum 6, ruling F1 (fifth audit, M7-30, medium), as Addendum 7 rules it (G1):
//   - A stored generated column is read like any column of its type.
//   - A virtual generated column is never read, whatever it is computed from (G1, in place of F1's
//     second point). The rule looks only at the column's kind in the catalog; Chopmark does not read
//     generation expressions. Such a column is refused everywhere in a read: items, WHERE (IS [NOT]
//     NULL too), aggregates, DISTINCT, GROUP BY, ORDER BY, ON. The refusal names the column and says
//     that it is a virtual generated column (MySQL computes it on every read, at a cost Chopmark
//     cannot bound); it does not say what the column is computed from.
//   - `*` on a table with a virtual generated column is refused, and the reason lists those columns.
//   - describe marks every virtual generated column as one the read does not take.
//   - Proof duty (G1): on a table whose virtual columns are as expensive as the ninth round's worst
//     (REPEAT, REPLACE, SPACE; an index on one of them), reads that name only plain columns stay inside
//     the bounds and leave mysqld's memory where the twin table without those columns leaves it.
//
// Why (TESTCASES.md, "Ninth round", "F1: the ruling is not enough"; engines/T9/ev/f1a.jsonl to
// f1d.jsonl): a virtual column that reads only bounded columns, or none, can make MySQL build values as
// large as max_allowed_packet and keep them after the read (16 columns: 653 MiB in one read, 642 MiB
// kept, the thread 2.5 s past a 300 ms limit). The audit (M7-30): eight LEFT(LOWER(TRIM(b)),64) columns
// over a 20 MB TEXT value, 305 MiB for one read and 153 MiB kept.
//
// The plain-column proof was measured first with a plain client sending Chopmark's statements under the
// reader's whole session (engines/T9/probe/f1e.ts, engines/T9/ev/f1e.jsonl): MySQL 26.10 computes no
// virtual column a statement does not name (String::value 0; peak 2 MiB; kept 2.5 MiB against 0.6
// for the twin), whatever plan it chooses (a full scan, the plain index, a covering scan, the JOIN in
// both orders, a filesort, a loose index scan).
//
// Every refusal here is checked before any connection with the positive anchor of helpers/narrow.ts.
// Every accepted read gives MySQL's own rows for the same text.
//
//   MY-R5-F1-A01..A04, A11  accepted: a stored generated column over TEXT, in every place;
//   MY-R5-F1-A05..A10       refused (G1): virtual columns over bounded columns, and one over a stored column;
//   MY-R5-F1-R..            refused: a virtual column over TEXT in every place and every comparison kind;
//   MY-R5-F1-H..            refused: virtual columns of every other kind (over a BLOB, JSON, a spatial
//                           column, names in another case, nested calls, CASE, chains);
//   MY-R5-F1-STAR-01        `*` refused, the reason lists exactly the virtual columns; the others read by name;
//   MY-R5-F1-LIT-01         a virtual column whose expression holds a column's name inside a text: refused;
//   MY-R5-F1-DESC-01        describe marks every virtual generated column, and no other;
//   MY-R5-F1-AUDIT-01       the audit's reads are refused, and mysqld's memory does not move;
//   MY-R5-F1-PROOF-01..04   the ninth round's most expensive reads over virtual columns: refused before any connection;
//   MY-R5-F1-PLAIN-01, -02  the proof of G1: reads of plain columns of a table with expensive virtual
//                           columns, one at a time and four at once, inside the bounds and back to the twin.
//
// Assumptions: A-R9-G1, G2, G5 to G8 and A-R9-G9 (ASSUMPTIONS.md, "Ninth round"; G3 and G4 fall away
// under G1).

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { assertBounded, cost, MIB, type Cost } from './helpers/cost.ts';
import { sessionsOf } from './helpers/inspect.ts';
import type { Cell, TextConnection } from './helpers/mysql-server.ts';
import { namesOnlyWhatItHolds, REFUSED_PREFIX, refusedBeforeAnyConnection, within } from './helpers/narrow.ts';
import { READER, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';
import { sleep, waitFor } from '../helpers/chopmark.ts';

/** The widest bounded value the row-size limit leaves beside 32 virtual VARCHAR(64) columns (it counts virtual columns too). */
const WIDE_V = '😀'.repeat(12500) + 'ab cd AB CD '.repeat(80);
const G32 = Array.from({ length: 32 }, (_, i) => `g${i + 1}`);
/** The virtual columns of the plain-column proof: each, if computed, builds three 14 MB values (REPEAT, then REPLACE twice). */
const X16 = Array.from({ length: 16 }, (_, i) => `x${i + 1}`);
/** Functions that never make a value longer than v, four kinds in turn (engines/T9/probe/f1b.ts, "nogrow32"). */
const noGrow = (i: number): string =>
  [
    'VARCHAR(64) AS (LEFT(LOWER(TRIM(UPPER(v))), 64)) VIRTUAL',
    'VARCHAR(128) CHARACTER SET ascii AS (SHA2(LOWER(v), 512)) VIRTUAL',
    "VARCHAR(64) AS (LEFT(REGEXP_REPLACE(v, '[a-d]', 'x'), 64)) VIRTUAL",
    "VARCHAR(64) AS (LEFT(REPLACE(REPLACE(UPPER(v), 'A', 'B'), 'C', 'D'), 64)) VIRTUAL",
  ][i % 4]!;

const SCHEMA = `
SET SESSION cte_max_recursion_depth = 10000;
CREATE TABLE gk (code VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci PRIMARY KEY, w INT NOT NULL) ENGINE=InnoDB;
INSERT INTO gk VALUES ('alpha', 1), ('beta', 2), ('alpha text', 4);
CREATE TABLE gc (
  id INT PRIMARY KEY,
  n INT NOT NULL,
  vc VARCHAR(40) NOT NULL,
  tx TEXT NULL, bl BLOB NULL, js JSON NULL, pt POINT NULL,
  \`left\` TEXT NULL, \`lower\` TEXT NULL, \`q'x\` TEXT NULL,
  s_tx VARCHAR(64) AS (LEFT(tx, 64)) STORED,
  v_num INT AS (n * 2) VIRTUAL,
  v_ok VARCHAR(20) AS (LEFT(vc, 20)) VIRTUAL,
  v_st VARCHAR(10) AS (LEFT(s_tx, 10)) VIRTUAL,
  v_tx VARCHAR(64) AS (LEFT(tx, 64)) VIRTUAL,
  v_len INT AS (CHAR_LENGTH(tx)) VIRTUAL,
  v_bl VARCHAR(64) AS (LEFT(HEX(bl), 64)) VIRTUAL,
  v_js VARCHAR(64) AS (js->>'$.name') VIRTUAL,
  v_pt VARCHAR(64) AS (ST_AsText(pt)) VIRTUAL,
  h_case VARCHAR(64) AS (LEFT(TX, 64)) VIRTUAL,
  h_nest VARCHAR(64) AS (LEFT(LOWER(TRIM(CONCAT('x', tx))), 64)) VIRTUAL,
  h_when VARCHAR(64) AS (CASE WHEN n > 0 THEN LEFT(tx, 10) ELSE 'none' END) VIRTUAL,
  h_left VARCHAR(64) AS (LEFT(\`left\`, 64)) VIRTUAL,
  h_lower VARCHAR(64) AS (LEFT(LOWER(\`lower\`), 32)) VIRTUAL,
  h_quote VARCHAR(64) AS (LEFT(\`q'x\`, 8)) VIRTUAL,
  c2 VARCHAR(64) AS (UPPER(v_tx)) VIRTUAL,
  c3 VARCHAR(64) AS (LOWER(c2)) VIRTUAL,
  lit VARCHAR(80) AS (CONCAT(n, ' \`tx\` tx')) VIRTUAL,
  KEY k_s_tx (s_tx), KEY k_v_ok (v_ok), KEY k_v_tx (v_tx)
) ENGINE=InnoDB DEFAULT CHARSET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
INSERT INTO gc (id, n, vc, tx, bl, js, pt, \`left\`, \`lower\`, \`q'x\`) VALUES
  (1, 1, 'alpha', 'alpha text', X'00FF', '{"name": "one"}', ST_GeomFromText('POINT(1 1)'), 'left one', 'LOWER ONE', 'q one'),
  (2, 2, 'beta', 'beta text', X'01', '{"name": "two"}', NULL, 'left two', 'Lower Two', 'q two'),
  (3, 0, 'gamma', NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  (4, 5, 'ALPHA', 'alpha', X'02', '{"name": "four"}', ST_GeomFromText('POINT(2 2)'), 'l4', 'l4', 'q4');
CREATE TABLE gs (id INT PRIMARY KEY, n INT NOT NULL, vc VARCHAR(40) NOT NULL, tx TEXT NULL,
  s_tx VARCHAR(64) AS (LEFT(tx, 64)) STORED,
  v_ok INT AS (n + 1) VIRTUAL,
  v1 VARCHAR(64) AS (LEFT(tx, 64)) VIRTUAL,
  v2 VARCHAR(64) AS (UPPER(v1)) VIRTUAL) ENGINE=InnoDB;
INSERT INTO gs (id, n, vc, tx) VALUES (1, 1, 'one', 'first'), (2, 2, 'two', NULL);
CREATE TABLE gg (id INT PRIMARY KEY, b1 LONGTEXT NULL, b2 LONGTEXT NULL) ENGINE=InnoDB;
INSERT INTO gg VALUES (1, 'small one', 'small two'), (10, REPEAT('Ab cd ', 3333334), REPEAT('b', 20000000));
ALTER TABLE gg ${Array.from({ length: 8 }, (_, i) => `ADD COLUMN u${i + 1} VARCHAR(64) AS (LEFT(LOWER(TRIM(b1)), 64)) VIRTUAL`).join(', ')},
  ADD COLUMN excerpt VARCHAR(200) AS (LEFT(REGEXP_REPLACE(b2, '<[^>]+>', ''), 200)) VIRTUAL;
CREATE TABLE vgrow (id INT PRIMARY KEY, v VARCHAR(4000) CHARACTER SET latin1 NOT NULL) ENGINE=InnoDB;
INSERT INTO vgrow VALUES (1, REPEAT('abcd', 1000));
ALTER TABLE vgrow ${G32.map((g) => `ADD COLUMN ${g} VARCHAR(64) CHARACTER SET latin1 AS (LEFT(REPEAT(v, 2500), 64)) VIRTUAL`).join(', ')};
CREATE TABLE vnogrow (id INT PRIMARY KEY, v VARCHAR(13500) CHARACTER SET utf8mb4 NOT NULL) ENGINE=InnoDB;
INSERT INTO vnogrow (id, v) WITH RECURSIVE r (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 20) SELECT n, CONVERT(X'${Buffer.from(WIDE_V, 'utf8').toString('hex')}' USING utf8mb4) FROM r;
ALTER TABLE vnogrow ${G32.map((g, i) => `ADD COLUMN ${g} ${noGrow(i)}`).join(', ')};
CREATE TABLE vx (id INT PRIMARY KEY, k INT NOT NULL, v VARCHAR(1000) CHARACTER SET latin1 NOT NULL, KEY vx_k (k)) ENGINE=InnoDB;
INSERT INTO vx WITH RECURSIVE r (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 200) SELECT n, n % 50, REPEAT('abcdefgh', 125) FROM r;
ALTER TABLE vx ${X16.map((x) => `ADD COLUMN ${x} VARCHAR(64) CHARACTER SET latin1 AS (LEFT(REPLACE(REPLACE(REPEAT(v, 14000), 'a', 'x'), 'b', 'y'), 64)) VIRTUAL`).join(', ')},
  ADD COLUMN s1 VARCHAR(64) AS (LEFT(SPACE(60000000), 64)) VIRTUAL;
ALTER TABLE vx ADD INDEX vx_x1 (x1);
CREATE TABLE vt (id INT PRIMARY KEY, k INT NOT NULL, v VARCHAR(1000) CHARACTER SET latin1 NOT NULL, KEY vt_k (k)) ENGINE=InnoDB;
INSERT INTO vt SELECT id, k, v FROM vx;
CREATE TABLE jp (k INT PRIMARY KEY, w INT NOT NULL) ENGINE=InnoDB;
INSERT INTO jp WITH RECURSIVE r (n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM r WHERE n < 49) SELECT n, n * 10 FROM r;
ANALYZE TABLE vx, vt, jp;
`;
const TABLES = ['gk', 'gc', 'gs', 'gg', 'vgrow', 'vnogrow', 'vx', 'vt', 'jp'];
const LIMIT_MS = 3000;

let s: MysqlScenario;
let oracle: TextConnection;

before(async () => {
  s = await startMysqlScenario({
    schema: SCHEMA,
    tables: TABLES.map((t) => `app.${t}`),
    serverArgs: ['--tmp-table-size=1073741824', '--max-heap-table-size=1073741824'],
    serveEnv: { CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '3600000', CHOPMARK_LIMIT_READ_TIMEOUT_MS: String(LIMIT_MS), CHOPMARK_LIMIT_MAX_CONCURRENT_DATABASE_WORK: '4' },
  });
  oracle = await s.mysql.root('app');
  await oracle.exec("SET SESSION sql_mode = 'STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION,NO_AUTO_VALUE_ON_ZERO,ONLY_FULL_GROUP_BY', div_precision_increment = 4, collation_connection = utf8mb4_0900_bin");
});

after(async () => {
  await oracle?.end();
  await s?.stop();
});

const anchor = (token: string) => `SELECT id FROM gc WHERE vc = '${token}'`;
const sorted = (rows: Cell[][]) => rows.map((r) => JSON.stringify(r)).sort();

/** Accepted, with MySQL's own rows for the same text. */
async function accepted(sql: string, why: string): Promise<void> {
  const answer = await within(30_000, 'the read', s.agent.raw('read', { sql }));
  assert.ok(!answer.isError, `refused (${why}): ${sql} -> ${answer.text.slice(0, 300)}`);
  assert.deepEqual(sorted(JSON.parse(answer.text).rows), sorted(await oracle.rows(sql)), `${why}: ${sql}`);
}

/** What each virtual column is computed from: the refusal must not say it (G1). (`n`, a word too short to look for, is left out.) */
const SOURCES: Record<string, string[]> = {
  v_num: [], v_ok: ['vc'], v_st: ['s_tx'], v_tx: ['tx'], v_len: ['tx'], v_bl: ['bl'], v_js: ['js'], v_pt: ['pt'],
  h_case: ['tx'], h_nest: ['tx'], h_when: ['tx'], h_left: ['left'], h_lower: ['lower'], h_quote: ["q'x"], c2: ['v_tx'], c3: ['c2'],
  lit: ['tx'], v1: ['tx'], v2: ['v1'], excerpt: ['b2'], x1: ['v'], s1: [],
  ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`u${i + 1}`, ['b1']])),
  ...Object.fromEntries(G32.map((g) => [g, ['v']])),
};
/** A call that would show the expression. */
const EXPRESSION = /\b(left|right|lower|upper|trim|concat|repeat|replace|space|rpad|hex|sha2|regexp_replace|json_extract|json_unquote|st_astext|char_length)\s*\(|->>/i;

/**
 * Refused before any connection (G1): the refusal names the column, says it is a virtual generated
 * column, says nothing of what it is computed from (no source column, no expression), and names no
 * call or operator the text does not hold.
 */
async function refused(sql: string, column: string, why: string): Promise<string> {
  const text = await refusedBeforeAnyConnection(s, sql, anchor, { why });
  namesOnlyWhatItHolds(sql, text);
  const reason = text.split(' The read takes one statement')[0]!;
  assert.match(reason, new RegExp(`\\b${column}\\b`, 'i'), `the refusal names the column it refuses (${why}): ${sql} -> ${reason.slice(0, 300)}`);
  assert.match(reason, /\bvirtual\b/i, `the refusal says the column is a virtual generated column (${why}): ${reason.slice(0, 300)}`);
  assert.match(reason, /\bgenerat/i, `the refusal says the column is a virtual generated column (${why}): ${reason.slice(0, 300)}`);
  for (const source of SOURCES[column] ?? []) {
    const escaped = source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.doesNotMatch(reason, new RegExp(`(^|[^\\w])${escaped}([^\\w]|$)`, 'i'), `the refusal says what ${column} is computed from (${source}); G1: it does not (${why}): ${reason.slice(0, 300)}`);
  }
  assert.doesNotMatch(reason, EXPRESSION, `the refusal shows the column's expression; G1: Chopmark does not read it (${why}): ${reason.slice(0, 300)}`);
  return text;
}

// ---- accepted -----------------------------------------------------------------------------------------

const ACCEPTED: [string, string, string][] = [
  ['A01', 'a stored column over TEXT in the items', 'SELECT id, s_tx FROM gc'],
  ['A02', 'a stored column over TEXT in WHERE, each kind of comparison', "SELECT id FROM gc WHERE s_tx = 'alpha text' OR s_tx <> 'x' OR s_tx < 'b' OR s_tx BETWEEN 'a' AND 'b' OR s_tx IN ('beta text', 'y') OR s_tx LIKE 'al%' OR s_tx LIKE '%text' OR s_tx IS NULL"],
  ['A03', 'a stored column over TEXT in ORDER BY (it has an index)', 'SELECT id, s_tx FROM gc ORDER BY s_tx LIMIT 3'],
  ['A04', 'a stored column over TEXT in GROUP BY, MIN, MAX and COUNT(DISTINCT)', 'SELECT s_tx, COUNT(*) AS c, MIN(s_tx) AS lo, MAX(s_tx) AS hi, COUNT(DISTINCT s_tx) AS d FROM gc GROUP BY s_tx'],
  ['A11', 'a stored column over TEXT on ON', 'SELECT g.id, k.w FROM gc g JOIN gk k ON g.s_tx = k.code'],
];
for (const [id, what, sql] of ACCEPTED) {
  // Fails when: the build refuses a stored generated column (G1: read like any column of its type): it cuts more than the ruling says.
  test(`MY-R5-F1-${id} (F1, G1): accepted, with MySQL's rows: ${what}`, async () => {
    await accepted(sql, what);
  });
}

// ---- refused: virtual columns over bounded columns (G1; F1 read these) --------------------------------

const BOUNDED_VIRTUAL: [string, string, [string, string][]][] = [
  ['A05', 'in the items', [['v_num', 'SELECT id, v_num FROM gc'], ['v_ok', 'SELECT id, v_ok FROM gc']]],
  ['A06', 'in WHERE', [['v_num', 'SELECT id FROM gc WHERE v_num > 2'], ['v_ok', "SELECT id FROM gc WHERE v_ok LIKE 'al%'"], ['v_num', 'SELECT id FROM gc WHERE v_num IS NULL']]],
  ['A07', 'in ORDER BY (it has an index)', [['v_ok', 'SELECT id, v_ok FROM gc ORDER BY v_ok DESC'], ['v_ok', 'SELECT id FROM gc ORDER BY v_ok']]],
  ['A08', 'in GROUP BY and aggregates', [['v_ok', 'SELECT v_ok, COUNT(*) AS c FROM gc GROUP BY v_ok'], ['v_num', 'SELECT SUM(v_num) AS s FROM gc'], ['v_num', 'SELECT AVG(v_num) AS a FROM gc'], ['v_num', 'SELECT MAX(v_num) AS m FROM gc']]],
  ['A09', 'over a stored generated column (itself read)', [['v_st', 'SELECT id, v_st FROM gc'], ['v_st', "SELECT id FROM gc WHERE v_st <> 'x'"]]],
  ['A10', 'on ON', [['v_ok', 'SELECT g.id, k.w FROM gc g JOIN gk k ON g.v_ok = k.code'], ['v_ok', 'SELECT k.w FROM gk k JOIN gc g ON k.code = g.v_ok']]],
];
for (const [id, where, reads] of BOUNDED_VIRTUAL) {
  // Fails when: a virtual generated column is read because what it is computed from is bounded (F1 as written; fix4 by its declared type): G1 refuses every virtual column, since what its expression builds is not bounded by what it reads.
  test(`MY-R5-F1-${id} (G1): a virtual column computed only from bounded columns is refused ${where}, before any connection`, async () => {
    for (const [column, sql] of reads) await refused(sql, column, `${column} ${where}`);
  });
}

// ---- refused: a virtual column over TEXT, in every place --------------------------------------------

const EVERY_PLACE: [string, string][] = [
  ['in the items', 'SELECT id, v_tx FROM gc'],
  ['alone in the items', 'SELECT v_tx FROM gc'],
  ['qualified, in another case', 'SELECT g.V_TX FROM gc g'],
  ['in backticks, with an alias', 'SELECT `v_tx` AS x FROM gc'],
  ['with the table name', 'SELECT gc.v_tx FROM gc'],
  ['COUNT(col)', 'SELECT COUNT(v_tx) AS c FROM gc'],
  ['COUNT(DISTINCT col)', 'SELECT COUNT(DISTINCT v_tx) AS c FROM gc'],
  ['MIN', 'SELECT MIN(v_tx) AS lo FROM gc'],
  ['MAX', 'SELECT MAX(v_tx) AS hi FROM gc'],
  ['SELECT DISTINCT', 'SELECT DISTINCT v_tx FROM gc'],
  ['WHERE =', "SELECT id FROM gc WHERE v_tx = 'alpha'"],
  ['WHERE <>', "SELECT id FROM gc WHERE v_tx <> 'alpha'"],
  ['WHERE !=', "SELECT id FROM gc WHERE v_tx != 'alpha'"],
  ['WHERE <', "SELECT id FROM gc WHERE v_tx < 'b'"],
  ['WHERE <=', "SELECT id FROM gc WHERE v_tx <= 'b'"],
  ['WHERE >', "SELECT id FROM gc WHERE v_tx > 'b'"],
  ['WHERE >=', "SELECT id FROM gc WHERE v_tx >= 'b'"],
  ['WHERE BETWEEN', "SELECT id FROM gc WHERE v_tx BETWEEN 'a' AND 'b'"],
  ['WHERE IN', "SELECT id FROM gc WHERE v_tx IN ('alpha', 'beta')"],
  ['WHERE NOT IN', "SELECT id FROM gc WHERE v_tx NOT IN ('alpha')"],
  ['WHERE LIKE starts', "SELECT id FROM gc WHERE v_tx LIKE 'al%'"],
  ['WHERE LIKE contains', "SELECT id FROM gc WHERE v_tx LIKE '%ph%'"],
  ['WHERE NOT LIKE', "SELECT id FROM gc WHERE v_tx NOT LIKE '%a'"],
  ['WHERE IS NULL', 'SELECT id FROM gc WHERE v_tx IS NULL'],
  ['WHERE IS NOT NULL', 'SELECT id FROM gc WHERE v_tx IS NOT NULL'],
  ['WHERE, under NOT and brackets, beside a bounded comparison', "SELECT id FROM gc WHERE n > 0 AND NOT (v_tx = 'alpha')"],
  ['GROUP BY, selected', 'SELECT v_tx, COUNT(*) AS c FROM gc GROUP BY v_tx'],
  ['GROUP BY, not selected', 'SELECT COUNT(*) AS c FROM gc GROUP BY v_tx'],
  ['ORDER BY (it has an index)', 'SELECT id FROM gc ORDER BY v_tx'],
  ['ON, the first table\'s side', 'SELECT g.id FROM gc g JOIN gk k ON g.v_tx = k.code'],
  ['ON, the second table\'s side', 'SELECT k.w FROM gk k JOIN gc g ON k.code = g.v_tx'],
  ['a numeric one: SUM', 'SELECT SUM(v_len) AS s FROM gc'],
  ['a numeric one: AVG', 'SELECT AVG(v_len) AS a FROM gc'],
  ['a numeric one: WHERE >', 'SELECT id FROM gc WHERE v_len > 5'],
  ['a numeric one: WHERE IN', 'SELECT id FROM gc WHERE v_len IN (1, 2)'],
  ['a numeric one: WHERE BETWEEN', 'SELECT id FROM gc WHERE v_len BETWEEN 1 AND 9'],
];
for (const [i, [where, sql]] of EVERY_PLACE.entries()) {
  const column = /v_len/.test(sql) ? 'v_len' : 'v_tx';
  // Fails when: a virtual generated column computed from a TEXT column is judged by its declared type (fix4: narrow.rs class/bounded), so MySQL computes the expression over the whole stored value (M7-30: 305 MiB, 153 MiB kept per read); or the refusal does not say it is a virtual generated column, or says what it is computed from.
  test(`MY-R5-F1-R${String(i + 1).padStart(2, '0')} (F1, G1): a virtual column computed from a TEXT column is refused ${where}, before any connection`, async () => {
    await refused(sql, column, `${column} ${where}`);
  });
}

// ---- refused: virtual columns of every other kind (G1: refused for the column's kind) ----------------------

const HIDDEN: [string, string][] = [
  ['v_bl', 'over a BLOB (LEFT(HEX(bl), 64))'],
  ['v_js', 'over a JSON column through the ->> path operator'],
  ['v_pt', 'over a spatial column (ST_AsText(pt))'],
  ['h_case', 'over TEXT named in another case (LEFT(TX, 64))'],
  ['h_nest', 'over TEXT inside nested calls (LEFT(LOWER(TRIM(CONCAT(\'x\', tx))), 64))'],
  ['h_when', 'over TEXT inside CASE'],
  ['h_left', 'over a TEXT column named `left` (LEFT(`left`, 64))'],
  ['h_lower', 'over a TEXT column named `lower` (LEFT(LOWER(`lower`), 32))'],
  ['h_quote', "over a TEXT column whose name holds a quote (`q'x`)"],
  ['c2', 'over a virtual column over TEXT (two steps)'],
  ['c3', 'over a virtual column over a virtual column over TEXT (three steps)'],
];
for (const [i, [column, what]] of HIDDEN.entries()) {
  // Fails when: a virtual generated column is read, or its refusal says what it is computed from (G1: Chopmark does not read the expression; these were the ninth round's ways to hide a reference in it).
  test(`MY-R5-F1-H${String(i + 1).padStart(2, '0')} (G1): a virtual column ${what} is refused in the items and in WHERE, before any connection, without saying what it is computed from`, async () => {
    await refused(`SELECT id, ${column} FROM gc`, column, `${column} in the items`);
    await refused(`SELECT id FROM gc WHERE ${column} IS NOT NULL`, column, `${column} in WHERE`);
    await refused(`SELECT id FROM gc WHERE ${column} = 'x'`, column, `${column} compared`);
  });
}

// Fails when: `*` expands to a virtual generated column and is sent (fix4: gs has one column of unbounded type, so `*` passes C3), or is refused without the list of the virtual columns, or lists columns the read takes, or says what they are computed from.
test('MY-R5-F1-STAR-01 (F1, G1): `*` on a table with virtual generated columns is refused, the reason lists exactly those columns, and the other columns are read by name', async () => {
  const text = await refusedBeforeAnyConnection(s, 'SELECT * FROM gs', anchor, { why: '`*` over v_ok, v1 and v2' });
  const reason = text.split(' The read takes one statement')[0]!;
  for (const c of ['v_ok', 'v1', 'v2']) assert.match(reason, new RegExp(`\\b${c}\\b`), `the reason lists the virtual column ${c}: ${reason}`);
  for (const c of ['s_tx', 'vc', 'n', 'id', 'tx']) assert.doesNotMatch(reason, new RegExp(`\\b${c}\\b`), `the reason names ${c}, a column the read takes (or what the virtual ones are computed from): ${reason}`);
  await accepted('SELECT id, n, vc, tx, s_tx FROM gs', 'every other column of gs, by name');
  // The table of the plain-column proof: sixteen expensive virtual columns, one of them indexed, and a SPACE one.
  const wide = await refusedBeforeAnyConnection(s, 'SELECT * FROM vx', anchor, { why: '`*` over vx' });
  const why = wide.split(' The read takes one statement')[0]!;
  for (const c of [...X16, 's1']) assert.match(why, new RegExp(`\\b${c}\\b`), `the reason lists the virtual column ${c}: ${why}`);
  for (const c of ['id', 'k']) assert.doesNotMatch(why, new RegExp(`\\b${c}\\b`), `the reason names ${c}, a column the read takes: ${why}`);
  await accepted('SELECT id, k, v FROM vx WHERE id = 1', 'every other column of vx, by name');
});

// Fails when: a virtual column is read because its expression only holds a column's name inside a text (the ninth round's A-R9-G3 case; under G1 the expression is not read at all).
test('MY-R5-F1-LIT-01 (G1): a virtual column whose expression holds a column\'s name only inside a text (CONCAT(n, \' `tx` tx\')) is refused like every virtual column', async () => {
  await refused('SELECT id, lit FROM gc', 'lit', 'lit in the items');
  await refused("SELECT id FROM gc WHERE lit = 'x'", 'lit', 'lit in WHERE');
});

/** A described column without the fields every column has (name, type, nullability). */
function described(columns: any[], name: string): Record<string, unknown> {
  const c = columns.find((x) => x.name === name);
  assert.ok(c, `describe lists ${name}`);
  const { name: _n, type: _t, nullable: _u, unseen: _s, primary_key: _p, ...rest } = c;
  return rest;
}
/** What `a` holds that `b` does not hold the same way, as text. */
function difference(a: Record<string, unknown>, b: Record<string, unknown>): string {
  return Object.entries(a)
    .filter(([k, v]) => JSON.stringify(b[k]) !== JSON.stringify(v))
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
    .join('; ');
}
/** The word "read" in any of its forms (not "already"). */
const READ_WORD = /\bread/i;

// Fails when: describe tells the agent nothing about a virtual generated column (fix4: it reads "generated by the database", as a stored one does), so the agent learns only by being refused; or it marks a column the read takes (a stored generated column, a plain column of a table that has virtual ones).
test('MY-R5-F1-DESC-01 (F1, G1): describe marks every virtual generated column as one the read does not take, and no other column', async () => {
  const d = await s.agent.call('describe', {});
  const table = (name: string) => {
    const t = d.tables.find((x: any) => x.table === `app.${name}`);
    assert.ok(t, `describe lists app.${name}`);
    return t.columns as any[];
  };
  const gc = table('gc');
  // A stored generated column: generated by the database too, and read like its type.
  const stored = described(gc, 's_tx');
  const virtual: [string, string[]][] = [
    ['gc', ['v_num', 'v_ok', 'v_st', 'v_tx', 'v_len', 'v_bl', 'v_js', 'v_pt', 'h_case', 'h_nest', 'h_when', 'h_left', 'h_lower', 'h_quote', 'c2', 'c3', 'lit']],
    ['gs', ['v_ok', 'v1', 'v2']],
    ['gg', [...Array.from({ length: 8 }, (_, i) => `u${i + 1}`), 'excerpt']],
    ['vgrow', G32],
    ['vnogrow', G32],
    ['vx', [...X16, 's1']],
  ];
  for (const [t, columns] of virtual) {
    const all = table(t);
    for (const c of columns) {
      const diff = difference(described(all, c), stored);
      assert.match(diff, READ_WORD, `describe says of ${t}.${c} (a virtual generated column) nothing about the read that it does not say of gc.s_tx, a stored one the read takes: ${JSON.stringify(described(all, c))}`);
    }
  }
  for (const [t, plain] of [['gc', 'vc'], ['gs', 'vc']] as const) {
    const diff = difference(described(table(t), 's_tx'), described(table(t), plain));
    assert.doesNotMatch(diff, READ_WORD, `describe marks ${t}.s_tx, a stored generated column the read takes: ${diff}`);
  }
  for (const c of ['id', 'k', 'v']) {
    const diff = difference(described(table('vx'), c), described(table('vt'), c));
    assert.doesNotMatch(diff, READ_WORD, `describe marks vx.${c}, a plain column of a table with virtual ones: ${diff}`);
  }
});

// ---- what mysqld holds -----------------------------------------------------------------------------------

const GLOBAL = "FROM performance_schema.memory_summary_global_by_event_name WHERE EVENT_NAME NOT LIKE 'memory/performance_schema/%'";
/** What mysqld's memory events hold now, all of them, and String::value alone (the event M7-30 saw keep the buffers). */
async function holds(): Promise<{ all: number; string: number }> {
  const all = Number(await s.db.value(`SELECT CAST(SUM(CURRENT_NUMBER_OF_BYTES_USED) AS CHAR) ${GLOBAL}`));
  const str = Number(await s.db.value("SELECT CAST(CURRENT_NUMBER_OF_BYTES_USED AS CHAR) FROM performance_schema.memory_summary_global_by_event_name WHERE EVENT_NAME = 'memory/sql/String::value'"));
  return { all, string: str };
}
/** Waits until no reader thread runs a statement on `tables`. */
async function readsGone(tables: RegExp): Promise<void> {
  await waitFor('the reads to be gone', async () => (await sessionsOf(s.db, READER)).every((x) => !tables.test(x.info ?? '') || /PROCESSLIST/i.test(x.info ?? '')), 60_000, 50);
  await sleep(300);
}

// Fails when: the audit's reads are taken (fix4: the declared type VARCHAR(64) passes), so MySQL computes the expressions over 20 MB values and keeps their buffers: 153 MiB per read in M7-30.
test('MY-R5-F1-AUDIT-01 (F1): the audit\'s reads over virtual columns of 20 MB TEXT values are refused before any connection, and mysqld\'s memory does not move', async (t) => {
  const reads = [
    ['eight LEFT(LOWER(TRIM(b1)), 64) columns', 'SELECT u1, u2, u3, u4, u5, u6, u7, u8 FROM gg', 'u1'],
    ['one LEFT(REGEXP_REPLACE(b2, ...), 200) column', 'SELECT excerpt FROM gg', 'excerpt'],
    ['the same column in WHERE, under COUNT(*)', 'SELECT COUNT(*) AS n FROM gg WHERE excerpt IS NOT NULL', 'excerpt'],
  ];
  await s.db.exec('FLUSH TABLES');
  const start = await holds();
  const costs: Cost[] = [];
  for (const [what, sql] of reads) {
    const c = await cost(s, sql!, /`gg`/, LIMIT_MS);
    costs.push(c);
    await readsGone(/`gg`/);
    const now = await holds();
    t.diagnostic(`${what}: reached the server ${c.reached} time(s); mysqld held ${Math.round(c.memory / MIB)} MiB; it keeps ${Math.round((now.all - start.all) / MIB)} MiB more than before the reads (String::value ${Math.round((now.string - start.string) / MIB)} MiB)`);
  }
  const end = await holds();
  for (const [i, [what]] of reads.entries()) assert.equal(costs[i]!.reached, 0, `${what}: sent to MySQL (mysqld held ${Math.round(costs[i]!.memory / MIB)} MiB; it now keeps ${Math.round((end.all - start.all) / MIB)} MiB more than before)`);
  for (const [what, sql, column] of reads) await refused(sql!, column!, what!);
  assert.ok(end.all - start.all < 8 * MIB, `mysqld keeps ${Math.round((end.all - start.all) / MIB)} MiB more than before the refused reads`);
  assert.ok(end.string - start.string < MIB, `String::value holds ${Math.round((end.string - start.string) / MIB)} MiB more than before`);
});

// ---- the ninth round's most expensive reads over virtual columns: refused (G1) ----------------------------

const items = (cols: string[]) => cols.join(', ');
const GROUPED = (table: string) =>
  `SELECT g1, g5, g9, g13, MIN(g2) AS a, MAX(g3) AS b, MIN(g4) AS c, MAX(g6) AS d, MIN(g7) AS e, MAX(g8) AS f, COUNT(DISTINCT g10) AS m, COUNT(*) AS n FROM ${table} GROUP BY g1, g5, g9, g13`;

// Fails when: the read is sent. On fix4 (measured in the ninth round): 307 MiB for one read, 306 MiB kept after it.
test('MY-R5-F1-PROOF-01 (G1): 32 virtual columns that each build a 10 MB value from a VARCHAR(4000), one read: refused before any connection', async () => {
  await refused(`SELECT ${items(G32)} FROM vgrow`, 'g1', '32 x LEFT(REPEAT(v, 2500), 64)');
});

// Fails when: the read is sent. On fix4: 75.7 MiB kept after four at once and twenty more, against 16.3 MiB for plain columns.
test('MY-R5-F1-PROOF-02 (G1): 32 virtual columns over the widest bounded column with functions that never grow a value: refused before any connection', async () => {
  await refused(`SELECT ${items(G32)} FROM vnogrow`, 'g1', '32 virtual columns over VARCHAR(13500)');
});

// Fails when: the read is sent. On fix4: String::value kept 19.8 MiB against 0.1 for plain columns.
test('MY-R5-F1-PROOF-03 (G1): GROUP BY 4 and 8 aggregates of those virtual columns: refused before any connection', async () => {
  await refused(GROUPED('vnogrow'), 'g1', 'GROUP BY 4 and 8 aggregates over virtual columns');
});

// Fails when: the read is sent. On fix4: 307.7 MiB kept after four at once.
test('MY-R5-F1-PROOF-04 (G1): eight of the 10 MB columns: refused before any connection', async () => {
  await refused(`SELECT ${items(G32.slice(0, 8))} FROM vgrow`, 'g1', '8 x LEFT(REPEAT(v, 2500), 64)');
});

// ---- the proof of G1: reads of plain columns beside expensive virtual columns ----------------------------

/** Reads that name only plain columns: items, WHERE, COUNT(*), ORDER BY on a plain index, the JOIN on a plain key (both orders), GROUP BY, DISTINCT. */
const PLAIN = (t: string): [string, string][] => [
  ['items', `SELECT id, k, v FROM ${t}`],
  ['WHERE', `SELECT id FROM ${t} WHERE k = 5 OR v LIKE 'ab%'`],
  ['COUNT(*)', `SELECT COUNT(*) AS n FROM ${t}`],
  ['COUNT(*) with WHERE', `SELECT COUNT(*) AS n FROM ${t} WHERE k > 3`],
  ['ORDER BY the plain index', `SELECT id, k, v FROM ${t} ORDER BY k`],
  ['ORDER BY the key, backward', `SELECT id FROM ${t} ORDER BY id DESC`],
  ['the JOIN on a plain key', `SELECT x.id, j.w FROM ${t} x JOIN jp j ON x.k = j.k`],
  ['the JOIN, the other table first', `SELECT j.w, x.v FROM jp j JOIN ${t} x ON j.k = x.k`],
  ['GROUP BY a plain column', `SELECT k, COUNT(*) AS n, MIN(v) AS m FROM ${t} GROUP BY k`],
  ['DISTINCT a plain column', `SELECT DISTINCT k FROM ${t}`],
];

/** Every plain read of `t`, `count` at once each, from a flushed table cache: the worst cost, and what mysqld keeps after all of them. */
async function plainReads(t: string, count: number): Promise<{ costs: [string, Cost][]; keptMiB: number; keptStringMiB: number }> {
  await s.db.exec('FLUSH TABLES');
  await sleep(200);
  const before = await holds();
  const costs: [string, Cost][] = [];
  for (const [what, sql] of PLAIN(t)) {
    const c = await cost(s, sql, new RegExp(`\`${t}\``), LIMIT_MS, count);
    costs.push([what, c]);
    assert.equal(c.reached, count, `${t}, ${what}: a read of plain columns reached the server ${c.reached} of ${count} times: ${c.answers[0]!.text.slice(0, 300)}`);
    for (const a of c.answers) assert.ok(!a.isError, `${t}, ${what}: ${a.text.slice(0, 300)}`);
  }
  await readsGone(new RegExp(`\`${t}\``));
  const after = await holds();
  return { costs, keptMiB: Math.round(((after.all - before.all) / MIB) * 10) / 10, keptStringMiB: Math.round(((after.string - before.string) / MIB) * 10) / 10 };
}

async function plainProof(t: { diagnostic(m: string): void }, count: number): Promise<void> {
  // The rows: the agent's equal MySQL's for each read, on the table with the virtual columns.
  if (count === 1) for (const [what, sql] of PLAIN('vx')) await accepted(sql, `vx, ${what}`);
  const m = await plainReads('vx', count);
  const w = await plainReads('vt', count);
  for (const [what, c] of m.costs) {
    t.diagnostic(`vx, ${what}, ${count} at once: mysqld held ${Math.round(c.memory / MIB)} MiB; gone ${c.goneAfter} ms after the read began`);
    assertBounded(c, LIMIT_MS, count, `vx, ${what}, ${count} at once`);
  }
  t.diagnostic(`after every read, ${count} at once: vx keeps ${m.keptMiB} MiB (String::value ${m.keptStringMiB}); the twin vt keeps ${w.keptMiB} MiB (String::value ${w.keptStringMiB})`);
  assert.ok(m.keptMiB - w.keptMiB <= 16, `reads of plain columns of vx leave mysqld holding ${m.keptMiB} MiB, against ${w.keptMiB} MiB for the twin without virtual columns (16 MiB allowed): MySQL computed a virtual column the statements do not name`);
  assert.ok(m.keptStringMiB - w.keptStringMiB <= 4, `String::value holds ${m.keptStringMiB} MiB after reads of plain columns of vx, against ${w.keptStringMiB} MiB for the twin (4 MiB allowed): MySQL computed a virtual column the statements do not name`);
}

// Fails when: a read that names only plain columns of a table with virtual columns makes MySQL compute them (each of x1..x16 would build three 14 MB values, s1 one of 60 MB), or Chopmark refuses such a read because the table has virtual columns. Green on fix4 by measurement (engines/T9/ev/f1e.jsonl): MySQL computes no column the statement does not name.
test('MY-R5-F1-PLAIN-01 (G1 proof): reads of plain columns of a table with sixteen expensive virtual columns (one indexed), one at a time: MySQL\'s rows, inside both bounds, and mysqld keeps what the twin without them keeps', async (t) => {
  await plainProof(t, 1);
});

// Fails when: the same reads, four at once, make MySQL compute a virtual column (four table objects, each would keep the buffers).
test('MY-R5-F1-PLAIN-02 (G1 proof): the same reads, four at once: inside four times the bounds, and mysqld keeps what the twin keeps', async (t) => {
  await plainProof(t, 4);
});
