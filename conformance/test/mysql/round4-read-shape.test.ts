// Fix round 4 (M6-rulings.md), the rules a read's text must keep, each accepted at its limit and
// refused one past it, before any connection (with the positive anchor of helpers/narrow.ts):
//
//   R4-1  no item twice (a column once, an aggregate of a column once; `*` alone); at most 32
//         written items; one distinct operation (SELECT DISTINCT, or one COUNT(DISTINCT col));
//         a JSON or spatial column takes only IS [NOT] NULL; all TEXT and BLOB columns of the read
//         together take one comparison (IS [NOT] NULL not counted);
//   R4-2  brackets and NOT nest at most 32 deep; the texts that crashed fix3 are refused and serve
//         answers the next read;
//   R4-6  GROUP BY, ORDER BY, WHERE and ON name table columns only, never an item's alias; an alias
//         equal to a column's name is refused unless it is that column's own;
//   B4    an invisible index, a functional key part and a prefix key part do not count for
//         ORDER BY or as a JOIN key; the JOIN's two columns have one type family and, for strings,
//         one collation;
//   B5    the number forms, `= NULL`, mixed ORDER BY directions, `t.*`, a table name in another
//         case, and the texts still refused, each with a reason true for the input;
//   R4-8  PD-5, PD-6 and the bare `.` (read side).
//
// Accepted reads are compared with MySQL's own reading of the agent's text (root, Chopmark's
// sql_mode plus ONLY_FULL_GROUP_BY, div_precision_increment 4), wherever MySQL takes the text.
//
//   MY-R4-SHAPE-A..  accepted, MySQL's rows;  MY-R4-SHAPE-R..  refused before any connection;
//   MY-R4-NEST-..    R4-2;  MY-R4-ALIAS-..  R4-6;  MY-R4-CAT-..  B4;  MY-R4-LIT-..  B5.
//
// Each case names, in its `fails` field or comment, the product mistake that makes it fail.
// Assumptions: A-R7-1 to A-R7-9 (ASSUMPTIONS.md, "Seventh round").

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { generalLogOf } from './helpers/inspect.ts';
import type { Cell, TextConnection } from './helpers/mysql-server.ts';
import { carries, namesOnlyWhatItHolds, refusedBeforeAnyConnection, statementsOf, within } from './helpers/narrow.ts';
import { READER, restartServe, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const N7 = Array.from({ length: 7 }, (_, i) => `c${i + 1}`);
const W40 = Array.from({ length: 39 }, (_, i) => `d${String(i + 1).padStart(2, '0')}`);

const SCHEMA = `
CREATE TABLE t (id INT PRIMARY KEY, a INT NOT NULL, b INT NOT NULL, s VARCHAR(20) NOT NULL, c VARCHAR(20) NULL,
  note TEXT NULL, tiny TINYTEXT NULL, bin BLOB NULL, j JSON NULL, g GEOMETRY NULL, KEY t_a (a), KEY t_ab (a, b)) ENGINE=InnoDB;
INSERT INTO t VALUES (1, 1, 10, 'one', 'x', 'first note', 'tt', 'b1', '{"k": 1}', ST_GeomFromText('POINT(1 1)')),
  (2, 1, 20, 'two', NULL, NULL, NULL, NULL, NULL, NULL),
  (3, 2, 30, 'three', 'y', 'third', 'tu', 'b3', '[1]', ST_GeomFromText('POINT(2 2)')),
  (4, 3, 40, 'four', 'x', 'fourth', NULL, NULL, '"s"', NULL);
CREATE TABLE u (k INT PRIMARY KEY, t_id INT NOT NULL, s VARCHAR(20) NOT NULL, body TEXT NULL, KEY u_t (t_id)) ENGINE=InnoDB;
INSERT INTO u VALUES (1, 1, 'p', 'body one'), (2, 1, 'q', NULL), (3, 3, 'p', 'body three'), (4, 4, 'r', 'x');
CREATE TABLE n7 (id INT PRIMARY KEY, ${N7.map((c) => `${c} INT NOT NULL`).join(', ')}) ENGINE=InnoDB;
INSERT INTO n7 VALUES (1, 1, 2, 3, 4, 5, 6, 7), (2, 7, 6, 5, 4, 3, 2, 1), (3, 2, 2, 2, 2, 2, 2, 2);
CREATE TABLE w40 (id INT PRIMARY KEY, ${W40.map((c) => `${c} INT NOT NULL`).join(', ')}) ENGINE=InnoDB;
INSERT INTO w40 VALUES (1, ${W40.map((_, i) => i).join(', ')});
CREATE TABLE ix (id INT PRIMARY KEY, v INT NOT NULL, w INT NOT NULL, f INT NOT NULL, p VARCHAR(40) NOT NULL, uq INT NOT NULL, up VARCHAR(40) NOT NULL, uf INT NOT NULL, vis INT NOT NULL,
  KEY ix_v (v) INVISIBLE, KEY ix_w (w), KEY ix_f ((f + 0)), KEY ix_p (p(8)), UNIQUE KEY ix_uq (uq) INVISIBLE, UNIQUE KEY ix_up (up(8)), UNIQUE KEY ix_uf ((uf + 0)), UNIQUE KEY ix_vis (vis)) ENGINE=InnoDB;
INSERT INTO ix VALUES (1, 3, 3, 3, 'pc', 1, 'ua', 1, 1), (2, 2, 2, 2, 'pb', 2, 'ub', 2, 2), (3, 1, 1, 1, 'pa', 3, 'uc', 3, 3);
CREATE TABLE other (oid INT PRIMARY KEY, n INT NOT NULL, sv VARCHAR(40) NOT NULL, d DATE NOT NULL, big BIGINT NOT NULL, KEY other_n (n)) ENGINE=InnoDB;
INSERT INTO other VALUES (10, 1, 'ua', '2026-01-01', 1), (11, 1, 'ub', '2026-01-02', 2), (12, 3, '3', '2026-01-03', 3);
CREATE TABLE cs1 (id INT PRIMARY KEY, code VARCHAR(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL, UNIQUE KEY cs1_code (code)) ENGINE=InnoDB;
INSERT INTO cs1 VALUES (1, 'a'), (2, 'A'), (3, 'b');
CREATE TABLE cs2 (id INT PRIMARY KEY, code VARCHAR(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NOT NULL) ENGINE=InnoDB;
INSERT INTO cs2 VALUES (1, 'a'), (2, 'B');
CREATE TABLE cs3 (id INT PRIMARY KEY, code VARCHAR(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL) ENGINE=InnoDB;
INSERT INTO cs3 VALUES (1, 'a'), (2, 'B'), (3, 'b');
CREATE TABLE cs4 (id INT PRIMARY KEY, code VARCHAR(20) CHARACTER SET latin1 COLLATE latin1_bin NOT NULL) ENGINE=InnoDB;
INSERT INTO cs4 VALUES (1, 'a');
`;

const TABLES = ['t', 'u', 'n7', 'w40', 'ix', 'other', 'cs1', 'cs2', 'cs3', 'cs4'];
const ENV = { CHOPMARK_LIMIT_READ_MAX_ROWS: '1000', CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '3600000' };

let s: MysqlScenario;
/** Root in `app` under Chopmark's sql_mode plus ONLY_FULL_GROUP_BY: MySQL's own reading of a text. */
let oracle: TextConnection;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: TABLES.map((t) => `app.${t}`), serveEnv: ENV });
  oracle = await s.mysql.root('app');
  await oracle.exec("SET SESSION sql_mode = 'STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION,NO_AUTO_VALUE_ON_ZERO,ONLY_FULL_GROUP_BY', div_precision_increment = 4, collation_connection = utf8mb4_0900_bin");
});

after(async () => {
  await oracle?.end();
  await s?.stop();
});

const anchor = (token: string) => `SELECT id FROM t WHERE s = '${token}'`;
const sorted = (rows: Cell[][]) => rows.map((r) => JSON.stringify(r)).sort();

/** serve answers: if an earlier case of this file killed it (fix3 does, at deep nesting), start it again so each case stands alone. */
async function serveAnswers(): Promise<void> {
  const ok = await within(10_000, 'an answer from serve', s.agent.raw('read', { sql: 'SELECT id FROM t WHERE id = 1' })).then((a) => !a.isError, () => false);
  if (!ok) await restartServe(s, ENV);
}

interface Refused {
  id: string;
  sql: string;
  fails: string;
  /** Facts the refusal must state (each a pattern in its text). */
  says?: RegExp[];
  /** Claims that would be false for this input. */
  notSays?: RegExp[];
}

function refusedCases(group: string, cases: Refused[]): void {
  for (const r of cases) {
    test(`MY-R4-${group}-${r.id}: refused before any connection: ${r.sql.replace(/\s+/g, ' ').slice(0, 110)}`, async () => {
      await serveAnswers();
      const text = await refusedBeforeAnyConnection(s, r.sql, anchor, { why: r.fails });
      namesOnlyWhatItHolds(r.sql, text);
      for (const p of r.says ?? []) assert.match(text, p, `the refusal does not state the fact ${p} (${r.fails}): ${text}`);
      for (const p of r.notSays ?? []) assert.doesNotMatch(text, p, `the refusal says what is false for this input (${r.fails}): ${text}`);
    });
  }
}

interface Accepted {
  id: string;
  sql: string;
  fails: string;
  /** The rows expected, when MySQL itself does not take the agent's text (a `*` Chopmark expands, a `;`). */
  rows?: Cell[][];
  ordered?: boolean;
}

function acceptedCases(group: string, cases: Accepted[]): void {
  for (const a of cases) {
    test(`MY-R4-${group}-${a.id}: accepted, MySQL's own rows: ${a.sql.replace(/\s+/g, ' ').slice(0, 110)}`, async () => {
      await serveAnswers();
      const answer = await within(30_000, 'the read', s.agent.raw('read', { sql: a.sql }));
      assert.ok(!answer.isError, `refused (${a.fails}): ${answer.text.slice(0, 400)}`);
      const got = JSON.parse(answer.text).rows as Cell[][];
      const want = a.rows ?? (await oracle.rows(a.sql.replace(/;\s*$/, '')));
      if (a.ordered) assert.deepEqual(got, want, a.fails);
      else assert.deepEqual(sorted(got), sorted(want), a.fails);
    });
  }
}

// ---- R4-1: no item twice ---------------------------------------------------------------------

const AGG35 = N7.flatMap((c) => ['COUNT', 'MIN', 'MAX', 'SUM', 'AVG'].map((f) => `${f}(${c})`));

acceptedCases('SHAPE', [
  { id: 'A01', sql: 'SELECT COUNT(a), COUNT(DISTINCT a) FROM t', fails: 'COUNT(x) and COUNT(DISTINCT x) taken as the same item (the ruling names them two different items)' },
  { id: 'A02', sql: 'SELECT a, COUNT(a), MIN(a), MAX(a), SUM(a), AVG(a), COUNT(*) FROM t GROUP BY a ORDER BY a', ordered: true, fails: 'a column and each aggregate of it, once each, refused as "twice"' },
  { id: 'A03', sql: 'SELECT MIN(a), MIN(b), MAX(a), MAX(b) FROM t', fails: 'one aggregate over two columns, or two aggregates over one column, refused as "twice"' },
  { id: 'A04', sql: 'SELECT * FROM n7 ORDER BY id', ordered: true, fails: '`*` alone refused' },
  { id: 'A05', sql: 'SELECT * FROM w40', fails: '`*` counted as the 40 columns it expands to: the ruling counts written items' },
  { id: 'A06', sql: `SELECT id, ${W40.slice(0, 31).join(', ')} FROM w40`, fails: '32 written items refused (the limit is 32; with D2\'s 8 aggregates, 32 are reached with plain columns)' },
  { id: 'A07', sql: `SELECT c1, c2, c3, c4, ${AGG35.slice(0, 8).join(', ')} FROM n7 GROUP BY c1, c2, c3, c4 ORDER BY c1, c2, c3, c4`, ordered: true, fails: '4 plain columns and 8 aggregates (GROUP BY at its limit of 4: C4; aggregates at their limit of 8: D2) refused' },
  { id: 'A08', sql: 'SELECT DISTINCT a FROM t', fails: 'SELECT DISTINCT alone refused' },
  { id: 'A09', sql: 'SELECT COUNT(DISTINCT s) FROM t', fails: 'one COUNT(DISTINCT col) alone refused' },
  { id: 'A10', sql: 'SELECT a, COUNT(DISTINCT s), COUNT(s), COUNT(*) FROM t GROUP BY a ORDER BY a', ordered: true, fails: 'one COUNT(DISTINCT col) beside plain counts refused' },
  { id: 'A11', sql: 'SELECT id FROM t WHERE j IS NULL', fails: 'IS NULL on a JSON column refused' },
  { id: 'A12', sql: 'SELECT id FROM t WHERE j IS NOT NULL AND g IS NOT NULL', fails: 'IS NOT NULL on a JSON and a spatial column refused' },
  { id: 'A13', sql: "SELECT id FROM t WHERE note = 'third'", fails: 'the one comparison on a TEXT column refused' },
  { id: 'A14', sql: "SELECT id FROM t WHERE note LIKE 'f%' AND tiny IS NOT NULL", fails: 'IS [NOT] NULL on a TEXT column counted as a comparison on it (two mentions of unbounded columns: the most C3 allows)' },
  { id: 'A15', sql: `SELECT id FROM t WHERE note BETWEEN 'a' AND 'g' OR ${Array.from({ length: 49 }, (_, i) => `a = ${i + 10}`).join(' OR ')}`, fails: 'one comparison on a TEXT column with 49 on bounded columns (50 in all) refused' },
  { id: 'A16', sql: "SELECT t.id FROM t JOIN u ON u.t_id = t.id WHERE u.body IN ('x', 'body one') AND t.note IS NOT NULL", fails: 'the one comparison on the joined table\'s TEXT column refused, or IS NOT NULL counted' },
  { id: 'A17', sql: "SELECT id FROM t WHERE bin IS NULL AND (NOT (note IS NULL) OR a = 3)", fails: 'IS [NOT] NULL on a BLOB and a TEXT column, in NOT and brackets, counted as comparisons' },
]);

refusedCases('SHAPE', [
  { id: 'R01', sql: 'SELECT a, a FROM t', fails: 'the same column twice accepted (M6-30: a repeated item repeats its cost)' },
  { id: 'R02', sql: 'SELECT a, A FROM t', fails: 'a column twice, differing only by case, accepted' },
  { id: 'R03', sql: 'SELECT a, `a` FROM t', fails: 'a column twice, differing only by quoting, accepted' },
  { id: 'R04', sql: 'SELECT a AS x, a AS y FROM t', fails: 'a column twice under two aliases accepted' },
  { id: 'R05', sql: 'SELECT a, a AS x FROM t', fails: 'a column twice, once with an alias, accepted' },
  { id: 'R06', sql: 'SELECT a, t.a FROM t', fails: 'a column twice, differing only by the table qualifier, accepted' },
  { id: 'R07', sql: 'SELECT x.a, a FROM t AS x', fails: 'a column twice, once through the table alias, accepted' },
  { id: 'R08', sql: 'SELECT note, id, note FROM t', fails: 'a TEXT column twice accepted (each copy is sent again)' },
  { id: 'R09', sql: 'SELECT *, a FROM t', fails: '`*` beside a plain column accepted (the column is then twice)' },
  { id: 'R10', sql: 'SELECT a, * FROM t', fails: 'a plain column before `*` accepted' },
  { id: 'R11', sql: 'SELECT *, * FROM t', fails: '`*` twice accepted' },
  { id: 'R12', sql: 'SELECT t.*, u.k FROM t JOIN u ON u.t_id = t.id', fails: '`t.*` accepted (B5: `*` stands alone)' },
  { id: 'R13', sql: 'SELECT COUNT(a), COUNT(a) FROM t', fails: 'the same aggregate twice accepted' },
  { id: 'R14', sql: 'SELECT COUNT(*), COUNT(*) FROM t', fails: 'COUNT(*) twice accepted' },
  { id: 'R15', sql: 'SELECT MIN(s), MIN(s) FROM t', fails: 'MIN of one column twice accepted' },
  { id: 'R16', sql: 'SELECT count(a), COUNT(A) FROM t', fails: 'the same aggregate twice, differing only by case, accepted' },
  { id: 'R17', sql: 'SELECT SUM(a), SUM(`a`) FROM t', fails: 'the same aggregate twice, differing only by quoting, accepted' },
  { id: 'R18', sql: 'SELECT MAX(a) AS hi, MAX(a) AS top FROM t', fails: 'the same aggregate twice under two aliases accepted' },
  { id: 'R19', sql: 'SELECT AVG(a), AVG(t.a) FROM t', fails: 'the same aggregate twice, differing only by the table qualifier, accepted' },
  { id: 'R20', sql: 'SELECT COUNT(DISTINCT a), COUNT(DISTINCT a) FROM t', fails: 'COUNT(DISTINCT col) twice accepted (M6-30: each keeps its own tree)' },
  { id: 'R21', sql: 'SELECT a, COUNT(*), a FROM t GROUP BY a', fails: 'a grouped column twice accepted' },
  // 33 written items.
  { id: 'R22', sql: `SELECT id, ${W40.slice(0, 32).join(', ')} FROM w40`, fails: '33 written items accepted (the limit is 32)', says: [/\b32\b/] },
  { id: 'R23', sql: `SELECT ${W40.slice(0, 20).map((c) => `x.${c}`).join(', ')}, ${W40.slice(20, 33).map((c) => `y.${c} AS y${c}`).join(', ')} FROM w40 x JOIN w40 y ON x.id = y.id`, fails: '33 written items of two tables accepted', says: [/\b32\b/] },
  // One distinct operation.
  { id: 'R24', sql: 'SELECT COUNT(DISTINCT a), COUNT(DISTINCT b) FROM t', fails: 'two COUNT(DISTINCT col) accepted (M6-30: 15.6 MB of mysqld memory each)' },
  { id: 'R25', sql: 'SELECT DISTINCT a, COUNT(DISTINCT b) FROM t GROUP BY a', fails: 'SELECT DISTINCT together with COUNT(DISTINCT col) accepted' },
  { id: 'R26', sql: 'SELECT DISTINCT COUNT(DISTINCT a) FROM t', fails: 'SELECT DISTINCT over a COUNT(DISTINCT col) accepted' },
  { id: 'R27', sql: 'SELECT a, COUNT(DISTINCT b), COUNT(DISTINCT s) FROM t GROUP BY a', fails: 'two COUNT(DISTINCT) of two columns, grouped, accepted' },
  // A JSON or spatial column in every comparison kind but IS [NOT] NULL.
  ...(
    [
      ['=', "j = 'x'"], ['<>', "j <> 'x'"], ['!=', "j != 'x'"], ['<', "j < 'x'"], ['<=', "j <= 'x'"], ['>', "j > 'x'"], ['>=', "j >= 'x'"],
      ['BETWEEN', "j BETWEEN 'a' AND 'z'"], ['NOT BETWEEN', "j NOT BETWEEN 'a' AND 'z'"], ['IN', "j IN ('a', 'b')"], ['NOT IN', "j NOT IN ('a', 'b')"],
      ['LIKE', "j LIKE 'q%'"], ['NOT LIKE', "j NOT LIKE '%q%'"], ['= number', 'j = 1'],
    ] as const
  ).map(([kind, cond], i) => ({ id: `R${28 + i}`, sql: `SELECT id FROM t WHERE ${cond}`, fails: `${kind} on a JSON column accepted (M6-31: LIKE and BETWEEN on JSON keep a text copy of the document per comparison; the ruling leaves a JSON column only IS [NOT] NULL)`, says: [/\bj\b/, /IS (\[?NOT\]? )?NULL/] })),
  ...(
    [
      ['=', "g = 'x'"], ['<>', "g <> 'x'"], ['<', "g < 'x'"], ['>=', "g >= 'x'"], ['BETWEEN', "g BETWEEN 'a' AND 'z'"], ['IN', "g IN ('a', 'b')"], ['NOT IN', "g NOT IN ('a')"], ['LIKE', "g LIKE 'q%'"], ['NOT LIKE', "g NOT LIKE 'q%'"],
    ] as const
  ).map(([kind, cond], i) => ({ id: `R${42 + i}`, sql: `SELECT id FROM t WHERE ${cond}`, fails: `${kind} on a spatial column accepted (the ruling leaves a spatial column only IS [NOT] NULL)`, says: [/\bg\b/] })),
  { id: 'R51', sql: "SELECT id FROM t WHERE a = 1 AND (b = 10 OR NOT (j = 'x'))", fails: 'a comparison on a JSON column accepted inside NOT and brackets' },
  // Two comparisons on TEXT/BLOB columns, in every arrangement.
  { id: 'R52', sql: "SELECT id FROM t WHERE note = 'a' OR note = 'b'", fails: 'two comparisons on one TEXT column accepted (M6-32: each looks into the large value again)' },
  { id: 'R53', sql: "SELECT id FROM t WHERE note = 'a' AND bin = 'b'", fails: 'one comparison on a TEXT and one on a BLOB column accepted (the ruling counts them together)' },
  { id: 'R54', sql: "SELECT id FROM t WHERE note = 'a' AND tiny = 'b'", fails: 'TINYTEXT not counted (the ruling: TEXT and BLOB of any size)' },
  { id: 'R55', sql: "SELECT t.id FROM t JOIN u ON u.t_id = t.id WHERE t.note = 'a' AND u.body = 'b'", fails: 'one comparison on a TEXT column of each table of a JOIN accepted (the ruling counts all of the read\'s)' },
  { id: 'R56', sql: "SELECT id FROM t WHERE note = 'a' AND NOT note = 'b'", fails: 'the second comparison on a TEXT column accepted inside NOT' },
  { id: 'R57', sql: "SELECT id FROM t WHERE (note = 'a') OR ((note <> 'b'))", fails: 'the second comparison on a TEXT column accepted inside brackets' },
  { id: 'R58', sql: "SELECT id FROM t WHERE note BETWEEN 'a' AND 'c' AND note > 'b'", fails: 'BETWEEN and one more comparison on a TEXT column accepted' },
  { id: 'R59', sql: "SELECT id FROM t WHERE note IN ('a', 'b') OR note < 'b'", fails: 'IN and one more comparison on a TEXT column accepted' },
  { id: 'R60', sql: "SELECT id FROM t WHERE note LIKE '%a%' OR note LIKE '%b%'", fails: 'two LIKE on a TEXT column accepted (M6-32: 49 near-miss LIKE ran 45 s past KILL on 20 MB)' },
  { id: 'R61', sql: "SELECT id FROM t WHERE note LIKE 'a%' AND bin NOT LIKE '%b'", fails: 'a LIKE on a TEXT and a NOT LIKE on a BLOB column accepted' },
  { id: 'R62', sql: "SELECT id FROM t WHERE a = 1 AND (b = 2 OR (note NOT IN ('a') AND (a = 3 OR NOT (tiny NOT BETWEEN 'a' AND 'b'))))", fails: 'two comparisons on TEXT columns accepted when nested apart' },
  { id: 'R63', sql: "SELECT id FROM t WHERE note IS NULL OR note = 'a' OR bin IS NOT NULL OR bin = 'b'", fails: 'two comparisons on TEXT/BLOB columns accepted beside IS NULL' },
]);

// ---- R4-2: nesting -----------------------------------------------------------------------------

const HEAD = 'SELECT id FROM t WHERE ';
const brackets = (n: number) => `${HEAD}${'('.repeat(n)}a = 1${')'.repeat(n)}`;
const nots = (n: number) => `${HEAD}${'NOT '.repeat(n)}a = 1`;
/** `pairs` of "(NOT " (two levels each), then `extra` more brackets. */
const mixed = (pairs: number, extra: number) => `${HEAD}${'('.repeat(extra)}${'(NOT '.repeat(pairs)}a = 1${')'.repeat(pairs + extra)}`;

acceptedCases('NEST', [
  { id: 'A01', sql: brackets(32), fails: '32 nested brackets refused (the limit is 32)' },
  { id: 'A02', sql: nots(32), fails: '32 nested NOT refused (the limit is 32)' },
  { id: 'A03', sql: mixed(16, 0), fails: '16 brackets and 16 NOT, 32 deep, refused' },
  { id: 'A04', sql: `${HEAD}${Array.from({ length: 25 }, () => '(a = 1)').join(' AND ')} AND ${'('.repeat(32)}b = 10${')'.repeat(32)}`, fails: 'brackets side by side counted as depth (25 groups beside one 32 deep)' },
  { id: 'A05', sql: `${HEAD}(a IN (1, 2) AND (s IN ('one', 'two') OR (b IN (10))))`, fails: 'the brackets of an IN list counted as nesting, or a shallow condition refused' },
]);

refusedCases('NEST', [
  { id: 'R01', sql: brackets(33), fails: '33 nested brackets accepted (R4-2: at most 32 deep)', says: [/\b32\b/] },
  { id: 'R02', sql: nots(33), fails: '33 nested NOT accepted', says: [/\b32\b/] },
  { id: 'R03', sql: mixed(16, 1), fails: '16 NOT inside 17 brackets, 33 deep, accepted', says: [/\b32\b/] },
  { id: 'R04', sql: `${HEAD}${'NOT '}${mixed(16, 0).slice(HEAD.length)}`, fails: '17 NOT and 16 brackets, 33 deep, accepted', says: [/\b32\b/] },
  { id: 'R05', sql: `${HEAD}a = 1 OR (b = 2 AND ${'('.repeat(32)}a = 3${')'.repeat(32)})`, fails: 'a 33rd level reached through a bracket further right accepted', says: [/\b32\b/] },
]);

// The texts that made fix3 abort ("thread 'tokio-rt-worker' has overflowed its stack"; PD-2, M6-50, R6b-1),
// and the longest text of each token that opens a nesting, under 4,000 characters.
const CRASH: [string, string, string][] = [
  ['01', '1,250 nested brackets (2,525 characters)', brackets(1250)],
  ['02', '1,950 nested brackets (3,937 characters)', brackets(1950)],
  ['03', `${3999 - HEAD.length} open brackets, none closed`, `${HEAD}${'('.repeat(3999 - HEAD.length)}`],
  ['04', '990 NOT', nots(990)],
  ['05', '790 "(NOT " in a row, none closed', `${HEAD}${'(NOT '.repeat(790)}`],
  ['06', '1,500 open brackets naming no chosen table', `SELECT k FROM nowhere WHERE ${'('.repeat(1500)}`],
  ['07', '1,300 brackets, then NOT, then 600 more', `${HEAD}${'('.repeat(1300)}NOT ${'('.repeat(600)}a = 1${')'.repeat(1900)}`],
];
for (const [id, what, sql] of CRASH) {
  // Fails when: the parser calls itself once per bracket or NOT with no counted depth, so the worker's stack overflows and serve aborts (PD-2).
  test(`MY-R4-NEST-C${id}: ${what}: refused before any connection, serve stays up and answers the next read`, async () => {
    await serveAnswers();
    assert.ok(sql.length <= 4000, `the text is ${sql.length} characters`);
    const text = await refusedBeforeAnyConnection(s, sql, anchor, { why: 'deep nesting' });
    assert.doesNotMatch(text, /4,?000 characters/, `refused for its length, which is under the limit: ${text.slice(0, 200)}`);
    assert.doesNotMatch(s.server.output(), /overflowed its stack|stack overflow|panicked/, `serve reported a crash: ${s.server.output().slice(-300)}`);
    const next = await within(10_000, 'the next read', s.agent.raw('read', { sql: 'SELECT id FROM t WHERE a = 1 ORDER BY id' }));
    assert.deepEqual(JSON.parse(next.text).rows, [['1'], ['2']], 'serve answers the next read');
  });
}

// ---- R4-6: aliases -------------------------------------------------------------------------------

acceptedCases('ALIAS', [
  { id: 'A01', sql: 'SELECT id AS id, a AS a FROM t WHERE a = 1 ORDER BY id', ordered: true, fails: 'an alias equal to its own column refused' },
  { id: 'A02', sql: 'SELECT a AS `A`, COUNT(*) AS n FROM t GROUP BY a ORDER BY a', ordered: true, fails: 'an alias equal to its own column in another case refused, or GROUP BY on that column misread' },
  { id: 'A03', sql: 'SELECT s AS label, COUNT(*) AS n FROM t GROUP BY s ORDER BY s', ordered: true, fails: 'an alias that is no column refused, or grouping by the column beside it misread' },
  { id: 'A04', sql: 'SELECT t.a AS a, u.s AS s2 FROM t JOIN u ON u.t_id = t.id WHERE u.s = \'p\' ORDER BY t.id', ordered: true, fails: 'an alias equal to its own qualified column refused in a JOIN' },
  { id: 'A05', sql: 'SELECT MAX(b) AS hi, a FROM t GROUP BY a ORDER BY a', ordered: true, fails: 'an aggregate\'s alias that is no column refused' },
]);

refusedCases('ALIAS', [
  // PD-3 (MY-R6-C21's text on this fixture) and M6-52: MySQL groups by the table's column, fix3 by the alias's.
  { id: 'R01', sql: 'SELECT s AS a, COUNT(*) AS n FROM t GROUP BY a', fails: 'GROUP BY read the name as the item\'s alias (column s), where MySQL reads the table\'s column a (PD-3): other rows than MySQL\'s reading' },
  { id: 'R02', sql: 'SELECT t_id AS s, COUNT(*) AS n FROM u GROUP BY s', fails: 'M6-52: GROUP BY s grouped by t_id through the alias; MySQL groups by column s and refuses the text' },
  { id: 'R03', sql: 'SELECT a AS b FROM t', fails: 'an alias equal to another column of the table accepted (Chopmark\'s and MySQL\'s reading can then differ)' },
  { id: 'R04', sql: 'SELECT a AS B FROM t', fails: 'an alias equal to another column, in another case, accepted' },
  { id: 'R05', sql: 'SELECT COUNT(*) AS a FROM t', fails: 'an aggregate\'s alias equal to a column accepted' },
  { id: 'R06', sql: 'SELECT t.a AS k FROM t JOIN u ON u.t_id = t.id', fails: 'an alias equal to a column of the other table of the JOIN accepted' },
  { id: 'R07', sql: 'SELECT u.s AS s FROM t JOIN u ON u.t_id = t.id', fails: 'an alias equal to a same-named column of the other table (t.s) accepted (Addendum 2, C5: also when that column is in the other table)' },
  { id: 'R08', sql: 'SELECT s AS label, COUNT(*) AS n FROM t GROUP BY label', fails: 'GROUP BY an item\'s alias accepted (R4-6: table columns only)' },
  { id: 'R09', sql: 'SELECT id AS pk, a FROM t ORDER BY pk', fails: 'ORDER BY an item\'s alias accepted (R4-6: table columns only)' },
  { id: 'R10', sql: 'SELECT a AS x FROM t WHERE x = 1', fails: 'WHERE on an item\'s alias accepted (MySQL refuses it too)' },
  { id: 'R11', sql: 'SELECT t.id AS tid FROM t JOIN u ON u.t_id = tid', fails: 'ON an item\'s alias accepted' },
  { id: 'R12', sql: 'SELECT a AS x, COUNT(*) AS n FROM t GROUP BY x ORDER BY x', fails: 'GROUP BY and ORDER BY an item\'s alias accepted' },
  { id: 'R13', sql: 'SELECT COUNT(*) AS n, a FROM t GROUP BY a ORDER BY n', fails: 'ORDER BY an aggregate\'s alias accepted' },
]);

// ---- B4: catalog facts ---------------------------------------------------------------------------

acceptedCases('CAT', [
  { id: 'A01', sql: 'SELECT id FROM ix ORDER BY w', ordered: true, fails: 'ORDER BY a visible index refused' },
  { id: 'A02', sql: 'SELECT ix.id, other.oid FROM ix JOIN other ON ix.vis = other.n', fails: 'a JOIN on a visible unique key of the same type (INT = INT) refused' },
  { id: 'A03', sql: 'SELECT ix.id, other.oid FROM ix JOIN other ON other.big = ix.vis', fails: 'a JOIN of INT with BIGINT (one type family: whole numbers) refused (A-R7-6)' },
  { id: 'A04', sql: 'SELECT cs1.id, cs3.id AS id3 FROM cs1 JOIN cs3 ON cs1.code = cs3.code', fails: 'a JOIN of two VARCHAR columns of one collation (utf8mb4_bin), of different lengths, refused' },
  { id: 'A05', sql: 'SELECT x.id, y.a FROM t AS x JOIN t AS y ON x.id = y.id WHERE y.a = 1', fails: 'a self-join on the primary key refused (B5 keeps it)' },
]);

refusedCases('CAT', [
  { id: 'R01', sql: 'SELECT id FROM ix ORDER BY v', fails: 'ORDER BY a column whose only index is INVISIBLE accepted: MySQL cannot use it and sorts the whole table (R6b-9)' },
  { id: 'R02', sql: 'SELECT id FROM ix ORDER BY f', fails: 'ORDER BY a column that only a functional key part touches accepted' },
  { id: 'R03', sql: 'SELECT id FROM ix ORDER BY p', fails: 'ORDER BY a column indexed only by a prefix accepted' },
  { id: 'R04', sql: 'SELECT ix.id FROM ix JOIN other ON ix.uq = other.n', fails: 'an INVISIBLE unique index taken as the JOIN\'s key (the lookup cannot use it)' },
  { id: 'R05', sql: 'SELECT ix.id FROM ix JOIN other ON ix.up = other.sv', fails: 'a unique index on a prefix taken as the JOIN\'s key' },
  { id: 'R06', sql: 'SELECT ix.id FROM ix JOIN other ON ix.uf = other.n', fails: 'a unique functional index taken as the JOIN\'s key' },
  { id: 'R07', sql: 'SELECT ix.id FROM ix JOIN other ON ix.vis = other.sv', fails: 'a JOIN of INT with VARCHAR accepted: compared as numbers, every text that is no number is 0, so the key bounds nothing (R6b-9)' },
  { id: 'R08', sql: 'SELECT ix.id FROM ix JOIN other ON ix.id = other.d', fails: 'a JOIN of INT with DATE accepted' },
  { id: 'R09', sql: 'SELECT cs1.id FROM cs1 JOIN cs2 ON cs1.code = cs2.code', fails: 'a JOIN of a utf8mb4_bin key with a utf8mb4_0900_ai_ci column accepted: under the other collation the key is not unique' },
  { id: 'R10', sql: 'SELECT cs1.id FROM cs1 JOIN cs4 ON cs1.code = cs4.code', fails: 'a JOIN of a utf8mb4_bin key with a latin1_bin column accepted (two collations)' },
]);

// ---- B5: literals and small grammar points --------------------------------------------------------

const D65 = '1'.repeat(65);
acceptedCases('LIT', [
  { id: 'A01', sql: `SELECT id FROM t WHERE a < ${D65} ORDER BY id`, ordered: true, fails: 'a number of 65 digits refused (the limit is 65)' },
  { id: 'A02', sql: `SELECT id FROM t WHERE a > -${'9'.repeat(35)}.${'9'.repeat(30)} ORDER BY id`, ordered: true, fails: 'a negative number of 65 digits around a `.` refused' },
  { id: 'A03', sql: 'SELECT id FROM t WHERE b = 10.0 OR b = -0 OR b = 20', fails: 'plain number forms refused' },
  { id: 'A04', sql: 'SELECT id pk, a n FROM t WHERE a = 1 ORDER BY id', ordered: true, fails: 'an alias without AS refused (B5 keeps it)' },
  { id: 'A05', sql: 'SELECT t.id FROM t INNER JOIN u ON u.t_id = t.id WHERE u.s = \'p\'', fails: 'INNER JOIN refused (B5 keeps it)' },
  { id: 'A06', sql: 'SELECT id FROM t WHERE a = 1 ORDER BY id;', ordered: true, fails: 'one trailing `;` refused (B5 keeps it)' },
  { id: 'A07', sql: "SELECT id FROM t WHERE s LIKE 'one'", fails: 'a LIKE pattern with no `%` refused (B5 keeps it)' },
  { id: 'A08', sql: 'SELECT id FROM t LIMIT 0', fails: 'LIMIT 0 refused (B5 keeps it)' },
  { id: 'A09', sql: 'SELECT id FROM t ORDER BY a DESC, b DESC', ordered: true, fails: 'ORDER BY in one direction, written on every column, refused' },
  { id: 'A10', sql: 'SELECT id FROM t WHERE c IS NULL OR c IS NOT NULL', fails: 'IS NULL and IS NOT NULL refused' },
]);

refusedCases('LIT', [
  { id: 'R01', sql: `SELECT id FROM t WHERE a < 1${D65}`, fails: 'a number of 66 digits accepted (B5: at most 65 in all)', says: [/\b65\b/] },
  { id: 'R02', sql: `SELECT id FROM t WHERE a < ${'9'.repeat(36)}.${'9'.repeat(30)}`, fails: '66 digits around a `.` accepted', says: [/\b65\b/] },
  { id: 'R03', sql: 'SELECT id FROM t WHERE a < 1e3', fails: 'a number with an exponent accepted (B5: no exponent)', notSays: [/comment/i] },
  { id: 'R04', sql: 'SELECT id FROM t WHERE a < 1E-3', fails: 'a number with a signed exponent accepted' },
  { id: 'R05', sql: 'SELECT id FROM t WHERE a = +5', fails: '`+5` accepted', says: [/\+/], notSays: [/comment/i] },
  { id: 'R06', sql: 'SELECT id FROM t WHERE a = .5', fails: '`.5` accepted' },
  { id: 'R07', sql: 'SELECT id FROM t WHERE a = 5.', fails: '`5.` accepted' },
  { id: 'R08', sql: 'SELECT id FROM t WHERE c = NULL', fails: '`= NULL` accepted: never true, the agent reads "no rows" (R6b-10)', says: [/IS (\[NOT\] |NOT )?NULL/] },
  { id: 'R09', sql: 'SELECT id FROM t WHERE c <> NULL', fails: '`<> NULL` accepted', says: [/IS (\[NOT\] |NOT )?NULL/] },
  { id: 'R10', sql: 'SELECT id FROM t WHERE c != NULL', fails: '`!= NULL` accepted (the other spelling of <>)', says: [/IS (\[NOT\] |NOT )?NULL/] },
  { id: 'R11', sql: 'SELECT id FROM t ORDER BY a, b DESC', fails: 'ORDER BY in two directions accepted (a is ascending when unmarked)' },
  { id: 'R12', sql: 'SELECT id FROM t ORDER BY a DESC, b ASC', fails: 'ORDER BY DESC then ASC accepted' },
  { id: 'R13', sql: 'SELECT t.* FROM t', fails: '`t.*` accepted (B5: `*` stands alone)' },
  { id: 'R14', sql: 'SELECT x.* FROM t AS x JOIN u ON u.t_id = x.id', fails: '`alias.*` accepted in a JOIN' },
  // Still refused, each with a true reason.
  { id: 'R15', sql: "SELECT id FROM t WHERE s = 'C:\\dir'", fails: 'a backslash in a text accepted, or refused for a reason that names no backslash', says: [/backslash|\\/i], notSays: [/comment/i] },
  { id: 'R16', sql: 'SELECT id FROM t WHERE 2fa = 1', fails: 'a bare name that starts with a digit accepted, or called a number (R6b-17: it is a name)', notSays: [/is not a number/i, /comment/i] },
  { id: 'R17', sql: 'SELECT t.id FROM t JOIN u ON (u.t_id = t.id)', fails: '`ON (...)` in brackets accepted, or refused with a reason about something the text does not hold', notSays: [/comment|subquer|function|\bcall/i] },
  { id: 'R18', sql: 'SELECT app.t.id FROM t', fails: '`db.table.column` accepted', notSays: [/comment|function|\bcall/i, /(^|[\s:])\.(?=[.\s]|$)/] },
  { id: 'R19', sql: 'SELECT id FROM t WHERE a IS TRUE', fails: '`IS TRUE` accepted', notSays: [/comment|function|\bcall/i] },
  { id: 'R20', sql: 'SELECT id FROM t WHERE 1 = a', fails: 'a literal on the left of a comparison accepted', notSays: [/comment|function|\bcall/i] },
  { id: 'R21', sql: 'SELECT ALL id FROM t', fails: '`SELECT ALL` accepted', notSays: [/comment|function|\bcall|no column named/i] },
  // PD-6 (R6b-17): `--` not before a space is arithmetic, not a comment; the read takes no operators.
  { id: 'R22', sql: 'SELECT id FROM t WHERE a = 1--1', fails: 'PD-6: `1--1` refused as "a comment"; MySQL reads 1 - -1', says: [/operator/i], notSays: [/comment/i] },
  { id: 'R23', sql: 'SELECT id FROM t WHERE a = 2-1', fails: 'a subtraction accepted, or refused without saying the read takes no operators', says: [/operator/i], notSays: [/comment/i] },
  // R6b-17: a word before a quoted text is not always "a typed or prefixed literal".
  { id: 'R24', sql: "SELECT id FROM t WHERE a = 1 LIKE 'x'", fails: 'refused as "a typed or prefixed literal": LIKE before a text is no prefix (R6b-17)', notSays: [/typed or prefixed literal/i, /comment/i] },
]);

// Fails when: a refusal shows the token `.` bare, where it reads as the sentence's full stop (R4-8, D-6).
test('MY-R4-LIT-W01: a refusal that names the token `.` shows it in quotes', async () => {
  await serveAnswers();
  for (const sql of ['SELECT app.t.id.x FROM t', 'SELECT id FROM app.t.u', 'SELECT id FROM t WHERE t.a.b = 1']) {
    const text = await refusedBeforeAnyConnection(s, sql, anchor);
    assert.doesNotMatch(text.split(' The read takes one statement')[0]!, /(^|[\s:(])\.(?=[.,\s)]|$)/, `a bare "." in: ${text.slice(0, 300)}`);
  }
});

// Fails when: the refusal of a LIMIT above the limit shows a clamped number, not the agent's (PD-5).
test('MY-R4-LIT-W02 (PD-5): a refusal quotes the agent\'s own number, however large', async () => {
  await serveAnswers();
  for (const n of ['18446744073709551616', '99999999999999999999999999', '1001']) {
    const text = await refusedBeforeAnyConnection(s, `SELECT id FROM t LIMIT ${n}`, anchor);
    assert.ok(text.includes(n), `the refusal does not show ${n}: ${text.slice(0, 300)}`);
    assert.doesNotMatch(text, /18446744073709551615/, `a clamped number: ${text.slice(0, 300)}`);
  }
});

// Fails when: a table or database name in another case is refused on a server that folds names (B5), or Chopmark sends the agent's spelling instead of the configuration's;
// or, on a server that keeps names as written (0, Linux), such a name is read as the table of the configuration, or the refusal does not say plainly that the name is not one of the tables.
// Ruling R9 of the owner's decisions (21 December 2026): the value is read from the server and this case states what holds for it. Before R9 it asserted that the server folds names, and failed on Linux.
test('MY-R4-LIT-W03 (B5, R9): a table and a database name in another case are read where the server folds names (1, 2), and Chopmark writes the configuration\'s names; where it keeps them as written (0), they are not one of the tables', async () => {
  await serveAnswers();
  const lower = await s.db.value('SELECT @@lower_case_table_names');
  if (lower === '0') {
    // MySQL itself reads no table T here: the configuration's table is t.
    for (const [sql, named] of [
      ["SELECT id FROM T WHERE s = 'case_tok_1'", /`T`/],
      ["SELECT x.id FROM APP.T AS x JOIN App.U AS y ON y.t_id = x.id WHERE x.s = 'case_tok_2'", /`APP`\.`T`|`App`\.`U`/],
      ['SELECT ID FROM T WHERE A = 1 ORDER BY ID', /`T`/],
    ] as const) {
      const text = await refusedBeforeAnyConnection(s, sql, anchor, { why: 'with 0 a name in other capitals is another name' });
      assert.match(text, /is not one of the tables this installation reads/, `the refusal does not say plainly that the name is not one of the tables: ${text.slice(0, 400)}`);
      assert.match(text, named, `the refusal does not name the table as the agent wrote it: ${text.slice(0, 400)}`);
    }
    return;
  }
  for (const [sql, token] of [["SELECT id FROM T WHERE s = 'case_tok_1'", 'case_tok_1'], ["SELECT x.id FROM APP.T AS x JOIN App.U AS y ON y.t_id = x.id WHERE x.s = 'case_tok_2'", 'case_tok_2']] as const) {
    const mark = (await generalLogOf(s.db, READER)).length;
    const answer = await within(30_000, 'the read', s.agent.raw('read', { sql }));
    assert.ok(!answer.isError, `refused: ${answer.text.slice(0, 300)}`);
    assert.deepEqual(JSON.parse(answer.text).rows, []);
    const sent = statementsOf((await generalLogOf(s.db, READER)).slice(mark)).filter((e) => carries(e.argument, token));
    assert.equal(sent.length, 1, 'the statement is in the general log once');
    assert.match(sent[0]!.argument, /`app`\.`t`/, `the configuration's names, in backticks: ${sent[0]!.argument}`);
    assert.doesNotMatch(sent[0]!.argument, /`APP`|`App`|`T`|`U`/, `the agent's spelling reached the server: ${sent[0]!.argument}`);
  }
  const rows = JSON.parse((await s.agent.raw('read', { sql: 'SELECT ID FROM T WHERE A = 1 ORDER BY ID' })).text).rows;
  assert.deepEqual(rows, [['1'], ['2']]);
});
