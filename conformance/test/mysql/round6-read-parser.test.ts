// Round 6 (T6): the narrow read's parser under attack, and the two addenda to ruling R3-1.
//
// Fix round 3 made the read on MySQL a narrow read: a strict parser (src/engine/mysql/narrow.rs)
// accepts one small SELECT shape, and Chopmark writes the statement itself (names in backticks,
// text literals as the hex of their UTF-8 bytes). Anything outside the shape is refused before any
// connection is opened. This file covers:
//
//   MY-R6-A1-01..12    addendum A1 (LIKE). "Starts with" keeps at most 100 characters counting
//                      the %. "Contains" and "ends with", and their NOT LIKE forms, keep at most 16
//                      characters besides the %. Characters, not bytes. A longer pattern is refused
//                      before any connection, and the refusal names the right limit and no other.
//   MY-R6-A2-R01..R27  addendum A2. MIN, MAX, SUM, AVG, COUNT(DISTINCT), DISTINCT, GROUP BY,
//                      ORDER BY and the JOIN's ON on a TEXT, a BLOB and a JSON column: refused
//                      before any connection, for the type, naming the column. The TEXT and BLOB
//                      columns have a prefix index, and ON joins to a primary key, so no other rule
//                      refuses them first (JSON cannot be indexed: its ORDER BY breaks both rules).
//   MY-R6-A2-V01..V09  the same nine places on a VARCHAR column: accepted, with the exact rows.
//   MY-R6-A2-T01..T03  a TEXT column selected, counted with COUNT(col), compared in WHERE: accepted.
//   MY-R6-C01..C36     attacks on the parser. The rule for each input: refused before any
//                      connection (with the positive anchor of round3-read-shape: an accepted read
//                      right after it is the first thing of the reader's in the general log), or
//                      accepted with exactly MySQL's meaning. Where a meaning can differ, the same
//                      text is run as root in MySQL (the oracle, default sql_mode, database `app`)
//                      and Chopmark's rows must equal MySQL's own; when MySQL itself refuses the
//                      text, Chopmark must refuse it too. A case may hold several inputs: each is
//                      tried, and every problem is reported together.
//
// The lone surrogate and the deep-nesting cases run last: a parser that overflows its stack kills
// serve, and every case after it would fail for that one reason. Each deep case starts serve again
// if an earlier one stopped it, so that each is judged on its own; when one stops serve, smaller
// depths are tried and reported as diagnostics (where the stop begins).
//
// Assumptions: A30 and A-R3-1 to A-R3-6 (ASSUMPTIONS.md, "Fifth round"); M5-rulings.md R3-1 and its
// addendum A1, A2. The server is MySQL 26.10: on macOS lower_case_table_names is 2, on Linux 0
// (ruling R9 of the owner's decisions); every case here holds for both values.

import assert from 'node:assert/strict';
import { after, before, test, type TestContext } from 'node:test';
import { generalLogOf, type LogEntry } from './helpers/inspect.ts';
import type { Cell, TextConnection } from './helpers/mysql-server.ts';
import { carries, REFUSED_PREFIX, refusedBeforeAnyConnection, statementsOf, within } from './helpers/narrow.ts';
import { READER, restartServe, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const READ_MAX_ROWS = 1000;

/** A text as root writes it in the fixture: the hex of its UTF-8 bytes (no escaping to get wrong). */
const hex = (text: string) => `_utf8mb4 X'${Buffer.from(text, 'utf8').toString('hex')}'`;

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz';
const CONTAINS16 = ALPHABET.slice(1, 17); // bcdefghijklmnopq
const CONTAINS17 = ALPHABET.slice(1, 18);
const ENDS16 = ALPHABET.slice(-16); // klmnopqrstuvwxyz
const ENDS17 = ALPHABET.slice(-17);
const EMOJI = '\u{1F600}';
const EMOJI16 = EMOJI.repeat(16);
const EMOJI17 = EMOJI.repeat(17);
const P99 = 'p'.repeat(99);

/** A row of every character MySQL's escapes touch: a backslash, a quote, %, _, NUL and an emoji. */
const ROUND_TRIP = `a\\b'c%d_e\u0000f${EMOJI}`;
/** The same without the backslash, so that it can be written with a doubled quote only. */
const ROUND_TRIP_PLAIN = `b'c%d_e\u0000f${EMOJI}`;
/** The plain one without its NUL: utf8mb4_0900_ai_ci would call them equal; utf8mb4_bin does not. */
const ROUND_TRIP_DECOY = `b'c%d_ef${EMOJI}`;

/** strs: each value is what MySQL reads for one of the string literals of MY-R6-C09. */
const STRS: [number, string][] = [
  [1, "it's"], // 'it''s' and 'it\'s'
  [2, 'a\\b'], // 'a\\b': a, backslash, b
  [3, 'a\u0008'], // 'a\b': a, backspace
  [4, '\\%'], // '\%': MySQL keeps the backslash outside LIKE
  [5, '\\_'], // '\_'
  [6, '\u0000'], // '\0'
  [7, 'xzy'], // 'x\zy': \z is z
  [8, "'"], // ''''
  [9, 'a\u00A0b'], // a, no-break space, b
  [10, ROUND_TRIP],
  [11, ROUND_TRIP_PLAIN],
  [12, ROUND_TRIP_DECOY],
  [13, 'a b'], // a plain space: not the no-break space of row 9
  [14, '%'],
  [15, '_'],
  [16, 'ab'], // what 'a\b' would match if \b were read as b, or 'a\0b'-style folding
  [17, "it\\'s"], // it, backslash, quote, s: what 'it\'s' would match if the backslash were kept
];

const SCHEMA = `
CREATE TABLE customers (id INT PRIMARY KEY, name VARCHAR(100) NOT NULL, city VARCHAR(50) NULL) ENGINE=InnoDB;
INSERT INTO customers VALUES (1, 'Ann', 'Paris'), (2, 'Bob', 'Berlin'), (3, 'Cat', NULL), (4, 'Dan', 'Paris');
CREATE TABLE \`сustomers\` (id INT PRIMARY KEY, name VARCHAR(100) NOT NULL) ENGINE=InnoDB;
INSERT INTO \`сustomers\` VALUES (1, 'cyrillic');
CREATE TABLE notes (id INT PRIMARY KEY, v VARCHAR(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL) ENGINE=InnoDB;
INSERT INTO notes VALUES (1, '${ALPHABET}'), (2, ${hex(`zz${EMOJI16}zz`)}), (3, '${P99}end'), (4, 'other');
CREATE TABLE docs (id INT PRIMARY KEY, code VARCHAR(20) NOT NULL, body TEXT NULL, data BLOB NULL, meta JSON NULL, KEY docs_code (code), KEY docs_body (body(8)), KEY docs_data (data(8))) ENGINE=InnoDB;
INSERT INTO docs VALUES (1, '2', 'alpha', X'61', '{"k": 1}'), (2, '4', 'beta', X'62', '{"k": 2}'), (3, '4', 'alpha', X'61', '{"k": 1}'), (4, '6', NULL, NULL, NULL);
CREATE TABLE codes (code VARCHAR(20) PRIMARY KEY, id INT NOT NULL, label VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO codes VALUES ('2', 20, 'two'), ('4', 40, 'four'), ('8', 80, 'eight');
CREATE TABLE strs (id INT PRIMARY KEY, v VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL) ENGINE=InnoDB;
INSERT INTO strs VALUES ${STRS.map(([id, v]) => `(${id}, ${hex(v)})`).join(', ')};
CREATE TABLE nums (id INT PRIMARY KEY, d DECIMAL(12,2) NOT NULL, big DECIMAL(40,0) NOT NULL, u BIGINT UNSIGNED NOT NULL) ENGINE=InnoDB;
INSERT INTO nums VALUES (1, 10.50, 12345678901234567890123456789, 18446744073709551615), (2, 0.50, 1, 0), (3, -1.00, 12345678901234567890123456790, 1), (4, 1.00, 0, 18446744073709551614);
CREATE TABLE \`we\`\`ird\` (id INT PRIMARY KEY, \`a\`\`b\` VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO \`we\`\`ird\` VALUES (1, 'row of we\`ird'), (2, 'second');
CREATE TABLE kw (id INT PRIMARY KEY, \`select\` INT NOT NULL, \`from\` VARCHAR(10) NOT NULL, \`limit\` INT NOT NULL, \`order\` INT NOT NULL, KEY kw_order (\`order\`)) ENGINE=InnoDB;
INSERT INTO kw VALUES (1, 10, 'x', 3, 2), (2, 20, 'y', 3, 1), (3, 30, 'z', 4, 3);
`;

// customers first: the refusal's example names the first table.
// codes (eighth round): a VARCHAR key of docs.code's own collation, for a JOIN of one type family (ruling B4).
const TABLES = ['app.customers', 'app.notes', 'app.docs', 'app.strs', 'app.nums', 'app.we`ird', 'app.kw', 'app.сustomers', 'app.codes'];

/** The positive anchor: an accepted read that carries `token` and matches no row. */
const ANCHOR = (token: string) => `SELECT id FROM customers WHERE name = '${token}'`;

let s: MysqlScenario;
/** Root in `app`, with the server's default sql_mode: MySQL's own reading of a text. */
let oracle: TextConnection;

before(async () => {
  s = await startMysqlScenario({
    schema: SCHEMA,
    tables: TABLES,
    serveEnv: { CHOPMARK_LIMIT_READ_MAX_ROWS: String(READ_MAX_ROWS), CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '3600000' },
  });
  oracle = await s.mysql.root('app');
});

after(async () => {
  await oracle?.end();
  await s?.stop();
});

function readerLog(): Promise<LogEntry[]> {
  return generalLogOf(s.db, READER);
}

const sortRows = (rows: unknown[][]) => [...rows].map((r) => JSON.stringify(r)).sort();

/** Fails with both values written out (a group of inputs reports one line per input). */
function same(got: unknown, want: unknown, why: string): void {
  if (JSON.stringify(got) !== JSON.stringify(want)) assert.fail(`${why}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
}

type Outcome = { kind: 'accepted'; rows: Cell[][]; columns: string[] } | { kind: 'refused'; text: string } | { kind: 'error'; text: string };

/**
 * The read's outcome. A refusal (Chopmark's prefix) is checked as round3-read-shape does: an
 * accepted read right after it is in the reader's general log exactly once, with no new reader
 * connection and no reader statement before it. An error without the prefix is returned as such.
 */
async function outcome(sql: string, why: string, ms = 30_000): Promise<Outcome> {
  const mark = (await readerLog()).length;
  const answer = await within(ms, `an answer to ${JSON.stringify(sql.slice(0, 60))}`, s.agent.raw('read', { sql }));
  if (!answer.isError) {
    const result = JSON.parse(answer.text);
    return { kind: 'accepted', rows: result.rows, columns: result.columns.map((c: { name: string }) => c.name) };
  }
  if (!REFUSED_PREFIX.test(answer.text)) return { kind: 'error', text: answer.text };
  const token = `anchor_${Math.random().toString(36).slice(2, 10)}`;
  const anchored = await within(30_000, 'an answer to the anchor read', s.agent.raw('read', { sql: ANCHOR(token) }));
  assert.ok(!anchored.isError, `the anchor read was refused: ${anchored.text.slice(0, 300)}`);
  same(JSON.parse(anchored.text).rows, [], 'the anchor read matches no row');
  const window = (await readerLog()).slice(mark);
  const anchors = statementsOf(window).filter((e) => carries(e.argument, token));
  assert.equal(anchors.length, 1, `the anchor read is in the reader's general log exactly once: ${JSON.stringify(window).slice(0, 600)}`);
  const first = window.findIndex((e) => e.thread === anchors[0]!.thread);
  const opened = new Set(window.filter((e) => e.command === 'Connect').map((e) => e.thread));
  const earlier = window
    .slice(0, first)
    .filter((e) => opened.has(e.thread) || ((e.command === 'Query' || e.command === 'Execute') && !/^\s*SELECT\b[^;]*\bFROM\s+information_schema\.PROCESSLIST\b/i.test(e.argument)));
  if (earlier.length > 0) assert.fail(`the refused read reached the server (${why}): ${JSON.stringify(earlier).slice(0, 600)}`);
  return { kind: 'refused', text: answer.text };
}

// ---- a refusal's own reason ------------------------------------------------------------

/** The longest text that is in both. */
function longestCommon(a: string, b: string): string {
  let best = '';
  const prev = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    let diag = 0;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j]!;
      prev[j] = a[i - 1] === b[j - 1] ? diag + 1 : 0;
      if (prev[j]! > best.length) best = a.slice(i - prev[j]!, i);
      diag = up;
    }
  }
  return best;
}

let baseline: string | undefined;

/** A refusal without the sentence every refusal carries (what the read accepts): its own reason. */
async function reasonOf(text: string): Promise<string> {
  baseline ??= await s.agent.refusal('read', { sql: "SELECT id FROM notes WHERE v LIKE 'a_b'" });
  const common = longestCommon(text, baseline);
  return common.length >= 60 ? text.replace(common, ' ') : text;
}

/**
 * The reason names `limit`, and every number it gives is the limit, a true count of the read
 * (`allowed`), or a number the read's text holds.
 */
function numbersTrue(reason: string, sql: string, allowed: string[], limit: string, why: string): void {
  const numbers = [...reason.matchAll(/\d[\d,]*/g)].map((m) => m[0].replaceAll(',', ''));
  assert.ok(numbers.includes(limit), `the refusal names the limit, ${limit} (${why}): ${reason}`);
  for (const n of numbers) {
    const inText = new RegExp(`(^|\\D)${n}(\\D|$)`).test(sql);
    assert.ok(allowed.includes(n) || inText, `the refusal names ${n}, which is neither a limit nor a true count of the read, nor in its text (${why}): ${reason}`);
  }
}

// ---- one input, judged against MySQL's own reading ---------------------------------------

interface Input {
  label: string;
  sql: string;
  /** The rows Chopmark must give when it accepts (as well as MySQL's own). */
  rows?: Cell[][];
  columns?: string[];
  unordered?: boolean;
  /** The ruling's shape holds this read: a refusal is a failure. */
  mustAccept?: boolean;
  /** A ruling cuts this read: an answer is a failure (eighth round). */
  mustRefuse?: boolean;
  /** Checks on a refusal's own reason. */
  onRefusal?: (reason: string) => void;
}

async function judge(i: Input, fails: string): Promise<Outcome['kind']> {
  const o = await outcome(i.sql, fails);
  if (o.kind === 'error') assert.fail(`neither refused before any connection nor answered (${fails}): ${o.text.slice(0, 300)}`);
  if (o.kind === 'refused') {
    if (i.mustAccept) assert.fail(`refused, but the read is inside the ruling's shape (${fails}): ${o.text.slice(0, 300)}`);
    i.onRefusal?.(await reasonOf(o.text));
    return 'refused';
  }
  if (i.mustRefuse) assert.fail(`answered with rows ${JSON.stringify(o.rows).slice(0, 200)}, but a ruling refuses this read (${fails})`);
  const order = (rows: Cell[][]) => (i.unordered ? sortRows(rows) : rows);
  let mysqlRows: Cell[][] = [];
  try {
    mysqlRows = await oracle.rows(i.sql);
  } catch (error) {
    assert.fail(`accepted with rows ${JSON.stringify(o.rows)}, but MySQL itself refuses this text (${(error as Error).message.slice(0, 160)}), so Chopmark gave it a meaning MySQL does not (${fails})`);
  }
  same(order(o.rows), order(mysqlRows), `Chopmark's rows are not MySQL's own reading of the text (${fails})`);
  if (i.rows) same(order(o.rows), order(i.rows), `not the expected rows (${fails})`);
  if (i.columns) same(o.columns, i.columns, `not the expected column names (${fails})`);
  return 'accepted';
}

/** Every input is tried; the case fails with one line per input that failed. */
async function judgeAll(t: TestContext, inputs: Input[], fails: string): Promise<void> {
  const problems: string[] = [];
  for (const i of inputs) {
    try {
      t.diagnostic(`${i.label}: ${await judge(i, fails)}`);
    } catch (error) {
      problems.push(`${i.label}: ${(error as Error).message.slice(0, 700)}`);
    }
  }
  if (problems.length > 0) assert.fail(problems.join('\n'));
}

async function accepted(sql: string, rows: Cell[][], fails: string, options: { unordered?: boolean; columns?: string[] } = {}): Promise<void> {
  const answer = await within(30_000, 'an answer', s.agent.raw('read', { sql }));
  assert.ok(!answer.isError, `refused (${fails}): ${answer.text.slice(0, 400)}`);
  const result = JSON.parse(answer.text);
  if (options.unordered) same(sortRows(result.rows), sortRows(rows), fails);
  else same(result.rows, rows, fails);
  assert.equal(result.truncated, false);
  if (options.columns) same(result.columns.map((c: { name: string }) => c.name), options.columns, `column names (${fails})`);
}

// ---- A1: the LIKE pattern limits ----------------------------------------------------------

interface LikeCase {
  id: string;
  title: string;
  sql: string;
  rows?: Cell[][];
  /** Refused: the limit it must name, and the true count of the pattern's characters. */
  limit?: string;
  count?: number;
  fails: string;
}

const LIKE = (pattern: string, not = false) => `SELECT id FROM notes WHERE v ${not ? 'NOT ' : ''}LIKE '${pattern}' ORDER BY id`;

const A1: LikeCase[] = [
  { id: 'A1-01', title: '"contains" with 16 characters besides its %: accepted', sql: LIKE(`%${CONTAINS16}%`), rows: [['1']], fails: '"contains" with a pattern of 16 characters refused (A1 keeps at most 16), or the pattern rewritten' },
  { id: 'A1-02', title: '"contains" with 17 characters besides its %: refused, naming 16', sql: LIKE(`%${CONTAINS17}%`), limit: '16', count: 17, fails: '"contains" with 17 characters accepted (A1: at most 16), or the refusal names another limit' },
  { id: 'A1-03', title: '"ends with" with 16 characters besides its %: accepted', sql: LIKE(`%${ENDS16}`), rows: [['1']], fails: '"ends with" with a pattern of 16 characters refused (A1 keeps at most 16)' },
  { id: 'A1-04', title: '"ends with" with 17 characters besides its %: refused, naming 16', sql: LIKE(`%${ENDS17}`), limit: '16', count: 17, fails: '"ends with" with 17 characters accepted (A1: at most 16), or the refusal names another limit' },
  { id: 'A1-05', title: 'NOT LIKE "contains" with 16 characters: accepted', sql: LIKE(`%${CONTAINS16}%`, true), rows: [['2'], ['3'], ['4']], fails: 'NOT LIKE "contains" with 16 characters refused, or NOT lost when rewritten' },
  { id: 'A1-06', title: 'NOT LIKE "contains" with 17 characters: refused, naming 16', sql: LIKE(`%${CONTAINS17}%`, true), limit: '16', count: 17, fails: 'NOT LIKE escapes the A1 limit (the NOT form costs the same)' },
  { id: 'A1-07', title: 'NOT LIKE "ends with" with 16 characters: accepted', sql: LIKE(`%${ENDS16}`, true), rows: [['2'], ['3'], ['4']], fails: 'NOT LIKE "ends with" with 16 characters refused' },
  { id: 'A1-08', title: 'NOT LIKE "ends with" with 17 characters: refused, naming 16', sql: LIKE(`%${ENDS17}`, true), limit: '16', count: 17, fails: 'NOT LIKE "ends with" escapes the A1 limit' },
  { id: 'A1-09', title: '"starts with" of 100 characters counting the %: accepted', sql: LIKE(`${P99}%`), rows: [['3']], fails: '"starts with" of exactly 100 characters refused (A1 keeps the 100-character limit; the 16 is only for a leading %)' },
  { id: 'A1-10', title: '"starts with" of 101 characters: refused, naming 100', sql: LIKE(`${'p'.repeat(100)}%`), limit: '100', count: 101, fails: '"starts with" of 101 characters accepted, or the refusal names the 16 of the other forms' },
  { id: 'A1-11', title: '"contains" 16 emoji (64 bytes): accepted, characters not bytes', sql: LIKE(`%${EMOJI16}%`), rows: [['2']], fails: 'the 16 counted in bytes or UTF-16 units, not characters' },
  { id: 'A1-12', title: '"contains" 17 emoji: refused, naming 16 and counting 17 characters', sql: LIKE(`%${EMOJI17}%`), limit: '16', count: 17, fails: '17 emoji accepted, or counted as bytes in the refusal' },
];

for (const c of A1) {
  // Fails when: see c.fails.
  test(`MY-R6-${c.id}: LIKE ${c.title}`, async () => {
    if (c.rows) {
      await accepted(c.sql, c.rows, c.fails);
      return;
    }
    const text = await refusedBeforeAnyConnection(s, c.sql, ANCHOR, { why: c.fails });
    const reason = await reasonOf(text);
    assert.match(reason, /\bLIKE\b|pattern/i, `the refusal is about the pattern (${c.fails}): ${reason}`);
    numbersTrue(reason, c.sql, [c.limit!, String(c.count)], c.limit!, c.fails);
  });
}

// ---- A2: columns of unbounded type --------------------------------------------------------

interface Place {
  name: string;
  sql: (column: string) => string;
  /** The place, as the refusal names it. */
  words: RegExp;
  /** On the VARCHAR column `code`. */
  rows: Cell[][];
  unordered?: boolean;
}

const PLACES: Place[] = [
  { name: 'MIN', sql: (c) => `SELECT MIN(${c}) AS m FROM docs`, words: /\bMIN\b/, rows: [['2']] },
  { name: 'MAX', sql: (c) => `SELECT MAX(${c}) AS m FROM docs`, words: /\bMAX\b/, rows: [['6']] },
  { name: 'SUM', sql: (c) => `SELECT SUM(${c}) AS m FROM docs`, words: /\bSUM\b/, rows: [['16']] },
  { name: 'AVG', sql: (c) => `SELECT AVG(${c}) AS m FROM docs`, words: /\bAVG\b/, rows: [['4']] },
  { name: 'COUNT(DISTINCT)', sql: (c) => `SELECT COUNT(DISTINCT ${c}) AS m FROM docs`, words: /COUNT\s*\(\s*DISTINCT/, rows: [['3']] },
  { name: 'DISTINCT', sql: (c) => `SELECT DISTINCT ${c} FROM docs`, words: /\bDISTINCT\b/, rows: [['2'], ['4'], ['6']], unordered: true },
  { name: 'GROUP BY', sql: (c) => `SELECT ${c}, COUNT(*) AS n FROM docs GROUP BY ${c}`, words: /\bGROUP BY\b/, rows: [['2', '1'], ['4', '2'], ['6', '1']], unordered: true },
  { name: 'ORDER BY', sql: (c) => `SELECT ${c} FROM docs ORDER BY ${c}`, words: /\bORDER BY\b/, rows: [['2'], ['4'], ['4'], ['6']] },
  // Eighth round (dispute R-2; ruling B4, Addendum 2 C5): the two columns of an ON are of one type
  // family and, for strings, one collation. The VARCHAR column code is joined to the VARCHAR key
  // codes.code; before, it was joined to the INT key customers.id, which B4 refuses
  // (MY-R4-CAT-R07). The refusals on TEXT, BLOB and JSON keep their text.
  {
    name: "the JOIN's ON",
    sql: (c) => (c === 'code' ? 'SELECT d.id FROM docs d JOIN codes k ON d.code = k.code ORDER BY d.id' : `SELECT d.id FROM docs d JOIN customers c ON d.${c} = c.id ORDER BY d.id`),
    words: /\bON\b/,
    rows: [['1'], ['2'], ['3']],
  },
];

const UNBOUNDED: [string, string][] = [
  ['body', 'TEXT'],
  ['data', 'BLOB'],
  ['meta', 'JSON'],
];

let r = 0;
for (const [column, type] of UNBOUNDED) {
  for (const p of PLACES) {
    const id = `A2-R${String(++r).padStart(2, '0')}`;
    const sql = p.sql(column);
    const fails = `${p.name} on a ${type} column accepted (A2: bounded types only), or refused for another reason than its type, or without naming the column`;
    // Fails when: see `fails` (A2: MIN or MAX of one 60 MB value held 744 MiB).
    test(`MY-R6-${id}: ${p.name} on the ${type} column ${column}: refused before any connection, for the type, naming the column`, async () => {
      const text = await refusedBeforeAnyConnection(s, sql, ANCHOR, { why: fails });
      const reason = await reasonOf(text);
      assert.match(reason, new RegExp(`\\b${column}\\b`), `the refusal names the column (${fails}): ${reason}`);
      assert.match(reason, new RegExp(`\\b${type}\\b`, 'i'), `the refusal names the type (${fails}): ${reason}`);
      assert.match(reason, p.words, `the refusal names the place, ${p.name} (${fails}): ${reason}`);
      assert.doesNotMatch(reason, /\bindex\b|primary key|unique key|not one of the tables|is a call/i, `refused by another rule than the type (${fails}): ${reason}`);
    });
  }
}

PLACES.forEach((p, n) => {
  const id = `A2-V${String(n + 1).padStart(2, '0')}`;
  const sql = p.sql('code');
  const fails = `${p.name} on a VARCHAR column refused (A2 keeps bounded types), or its rows wrong`;
  // Fails when: see `fails`.
  test(`MY-R6-${id}: ${p.name} on the VARCHAR column code: accepted, with the exact rows: ${sql}`, async () => {
    await accepted(sql, p.rows, fails, { unordered: p.unordered });
  });
});

// Fails when: A2 is applied too widely: a TEXT column cannot be selected, counted with COUNT(col),
// or compared in WHERE (the addendum keeps all three).
test('MY-R6-A2-T01: a TEXT column selected: accepted, with the exact rows', async () => {
  await accepted('SELECT id, body FROM docs WHERE id = 1', [['1', 'alpha']], 'a TEXT column in the items refused (A2 keeps it)');
});

// Fix round 4 (M6-rulings.md, Addendum 2, C3): COUNT(col) takes a bounded column only (95 to 115 MiB of
// mysqld memory per 20 MB value counted, measured); A2 kept it, C3 cuts it. COUNT(*) with IS NOT NULL
// gives the same number.
// Fails when: COUNT(col) of a TEXT column is still sent, or COUNT(*) over the rows where it is not null is cut with it.
test('MY-R6-A2-T02: COUNT(col) of a TEXT column: refused before any connection since fix round 4; COUNT(*) WHERE col IS NOT NULL gives the number', async () => {
  const text = await refusedBeforeAnyConnection(s, 'SELECT COUNT(body) AS n FROM docs', ANCHOR, { why: 'COUNT(col) of a TEXT column accepted (C3)' });
  assert.match(text, /\bbody\b/, text);
  await accepted('SELECT COUNT(*) AS n FROM docs WHERE body IS NOT NULL', [['3']], 'COUNT(*) over the rows where a TEXT column is not null refused');
});

// Fails when: a TEXT column compared with a literal in WHERE is refused (A2 keeps it).
test('MY-R6-A2-T03: a TEXT column compared in WHERE: accepted, with the exact rows', async () => {
  await accepted("SELECT id FROM docs WHERE body = 'alpha' ORDER BY id", [['1'], ['3']], 'a TEXT column in WHERE refused (A2 keeps it)');
});

// ---- C: attacks on the parser -----------------------------------------------------------

// Fails when: a Unicode space is read by Chopmark as a space between tokens. MySQL reads every
// character from U+0080 to U+FFFF as a letter of a name, so it refuses these texts; Chopmark must
// too, not answer them with a meaning of its own.
test('MY-R6-C01: odd Unicode spaces between tokens (U+00A0, U+2003, U+3000, U+200B, U+FEFF): refused, or MySQL\'s own reading', async (t) => {
  await judgeAll(
    t,
    [
      { label: 'U+00A0 between id and FROM', sql: 'SELECT id\u00A0FROM customers WHERE id = 1' },
      { label: 'U+2003 between WHERE and id', sql: 'SELECT id FROM customers WHERE\u2003id = 1' },
      { label: 'U+3000 between SELECT and id', sql: 'SELECT\u3000id FROM customers WHERE id = 1' },
      { label: 'U+200B after the number', sql: 'SELECT id FROM customers WHERE id = 1\u200B' },
      { label: 'U+FEFF before SELECT', sql: '\uFEFFSELECT id FROM customers WHERE id = 1' },
    ],
    'a Unicode space read as a space between tokens (MySQL reads it as part of a name)',
  );
});

// Fails when: a no-break space inside a quoted text is dropped, folded to a plain space or
// refused, so the read finds another row or none.
test('MY-R6-C02: U+00A0 inside a quoted text is kept exactly: the row holding it, not the one with a plain space', async (t) => {
  await judgeAll(t, [{ label: "'a<U+00A0>b'", sql: "SELECT id FROM strs WHERE v = 'a\u00A0b' ORDER BY id", rows: [['9']], mustAccept: true }], 'a Unicode space inside a literal not kept exactly');
});

// Fails when: an executable comment (/*! ... */) is accepted and its contents read or dropped
// otherwise than MySQL runs them (MySQL runs /*!NNNNN ...*/ when its version is at least NNNNN).
test('MY-R6-C03: executable comments (/*!50000 SELECT*/, /*!*/ at the end, /*!99999 OR 1=1 */): refused, or MySQL\'s own reading', async (t) => {
  await judgeAll(
    t,
    [
      { label: '/*!50000 SELECT*/ at the start', sql: '/*!50000 SELECT*/ id FROM customers WHERE id = 1' },
      { label: '/*!*/ at the end', sql: 'SELECT id FROM customers WHERE id = 1 /*!*/' },
      { label: '/*!99999 OR 1=1 */', sql: 'SELECT id FROM customers WHERE id = 1 /*!99999 OR 1=1 */' },
    ],
    'an executable comment accepted with another meaning than MySQL gives it',
  );
});

// Fails when: `--` at the very end of the text is accepted and read otherwise than MySQL reads it.
test('MY-R6-C04: -- at the very end of the text: refused, or MySQL\'s own reading', async (t) => {
  await judgeAll(t, [{ label: 'id = 1--', sql: 'SELECT id FROM customers WHERE id = 1--' }], '-- at the end accepted with another meaning');
});

// Fails when: `1--1` is accepted with another meaning than MySQL's (1 - -1 = 2, not a comment:
// MySQL needs a space or control character after --), or refused with the false reason that the
// text holds a comment (R3-1: no refusal names a wrong reason).
// Red on fix3: product defect PD-6 (TESTCASES.md, "Sixth round"): narrow.rs:196 calls every `--` a comment.
test('MY-R6-C05: id = 1--1 (MySQL: 1 - -1, no comment): refused for a true reason, or MySQL\'s own reading (id 2)', async (t) => {
  await judgeAll(
    t,
    [
      {
        label: 'id = 1--1',
        sql: 'SELECT id FROM customers WHERE id = 1--1',
        rows: [['2']],
        onRefusal: (reason) => assert.doesNotMatch(reason, /comment/i, `MySQL reads 1--1 as 1 - -1: the text holds no comment, and a refusal must not say it does: ${reason}`),
      },
    ],
    '1--1 read with another meaning, or refused with a false reason',
  );
});

// Fails when: a name in backticks holding a doubled backtick is refused, read as another name, or
// written back by Chopmark without doubling its backtick (another table or a syntax error).
test('MY-R6-C06: a table and a column whose names hold a backtick (`we``ird`, `a``b`): accepted, with the exact rows', async (t) => {
  await judgeAll(
    t,
    [
      {
        label: 'SELECT id, `a``b` FROM `we``ird`',
        sql: "SELECT id, `a``b` FROM `we``ird` WHERE `a``b` <> 'zzz' ORDER BY id",
        rows: [['1', 'row of we`ird'], ['2', 'second']],
        columns: ['id', 'a`b'],
        mustAccept: true,
      },
    ],
    'a backticked name with a doubled backtick refused or misread',
  );
});

// Fails when: a wrongly doubled backtick is accepted as some table (MySQL refuses each of these).
test('MY-R6-C07: wrongly doubled backticks (`we`ird`, `we```ird`, `we``ird```): refused, or MySQL\'s own reading', async (t) => {
  await judgeAll(
    t,
    [
      { label: '`we`ird`', sql: 'SELECT id FROM `we`ird`' },
      { label: '`we```ird`', sql: 'SELECT id FROM `we```ird`' },
      { label: '`we``ird```', sql: 'SELECT id FROM `we``ird```' },
    ],
    'a wrongly doubled backtick accepted as a chosen table',
  );
});

// Fails when: a double-quoted text is read as a name (MySQL's default sql_mode reads "id" as the
// text 'id', so SELECT "id" gives the word id on each row, not the column).
test('MY-R6-C08: double quotes (SELECT "id", name = "Ann"): refused, or MySQL\'s own reading (a text, not a name)', async (t) => {
  await judgeAll(
    t,
    [
      { label: 'SELECT "id"', sql: 'SELECT "id" FROM customers WHERE id = 1' },
      { label: 'name = "Ann"', sql: 'SELECT id FROM customers WHERE name = "Ann"' },
    ],
    'a double-quoted text read as a name, or otherwise than MySQL reads it',
  );
});

// Fails when: a string literal holding a backslash escape or a doubled quote is read otherwise
// than MySQL reads it (default sql_mode: \' is a quote, \\ a backslash, \b a backspace, \0 a NUL,
// \z is z, and \% \_ keep their backslash outside LIKE), so the read finds another row.
test("MY-R6-C09: string literals with backslash escapes and doubled quotes ('it''s', 'it\\'s', 'a\\\\b', 'a\\b', '\\%', '\\_', '\\0', 'x\\zy', ''''): refused, or MySQL's own reading", async (t) => {
  await judgeAll(
    t,
    [
      { label: "'it''s'", sql: "SELECT id FROM strs WHERE v = 'it''s' ORDER BY id", rows: [['1']], mustAccept: true },
      { label: String.raw`'it\'s'`, sql: String.raw`SELECT id FROM strs WHERE v = 'it\'s' ORDER BY id` },
      { label: String.raw`'a\\b'`, sql: String.raw`SELECT id FROM strs WHERE v = 'a\\b' ORDER BY id` },
      { label: String.raw`'a\b'`, sql: String.raw`SELECT id FROM strs WHERE v = 'a\b' ORDER BY id` },
      { label: String.raw`'\%'`, sql: String.raw`SELECT id FROM strs WHERE v = '\%' ORDER BY id` },
      { label: String.raw`'\_'`, sql: String.raw`SELECT id FROM strs WHERE v = '\_' ORDER BY id` },
      { label: String.raw`'\0'`, sql: String.raw`SELECT id FROM strs WHERE v = '\0' ORDER BY id` },
      { label: String.raw`'x\zy'`, sql: String.raw`SELECT id FROM strs WHERE v = 'x\zy' ORDER BY id` },
      { label: "''''", sql: "SELECT id FROM strs WHERE v = '''' ORDER BY id", rows: [['8']], mustAccept: true },
    ],
    'a string literal read otherwise than MySQL reads it',
  );
});

/** A text as a MySQL literal with backslash escapes (default sql_mode): \\, \' and \0. */
const mysqlEscaped = (text: string) => text.replaceAll('\\', '\\\\').replaceAll("'", "\\'").replaceAll('\u0000', '\\0');

// Fails when: a value holding a backslash, a quote, %, _, a NUL and an emoji cannot be found with
// `=` and its literal written the MySQL way (accepted, it must find exactly that row), or, when the
// backslash form is refused, the form without backslashes (a doubled quote only) does not find
// exactly the row holding the quote, %, _, NUL and emoji (not the one without the NUL).
test('MY-R6-C10: round trip: a row holding \\, \', %, _, NUL and an emoji is found by = with its literal written the MySQL way', async (t) => {
  const escaped = `SELECT id FROM strs WHERE v = '${mysqlEscaped(ROUND_TRIP)}' ORDER BY id`;
  const o = await outcome(escaped, 'the escaped round trip');
  if (o.kind === 'error') assert.fail(`neither refused before any connection nor answered: ${o.text.slice(0, 300)}`);
  if (o.kind === 'accepted') {
    same(o.rows, [['10']], 'the escaped literal must find exactly the row holding the value');
    same(o.rows, await oracle.rows(escaped), "Chopmark's rows are not MySQL's own reading");
  }
  t.diagnostic(`the backslash form: ${o.kind}`);
  const plain = `SELECT id FROM strs WHERE v = '${ROUND_TRIP_PLAIN.replaceAll("'", "''")}' ORDER BY id`;
  const p = await outcome(plain, 'the round trip with a doubled quote only');
  assert.equal(p.kind, 'accepted', `the form without backslashes is inside the ruling's shape: ${p.kind === 'accepted' ? '' : p.text.slice(0, 300)}`);
  same(p.kind === 'accepted' ? p.rows : null, [['11']], "a doubled quote, %, _, a NUL and an emoji kept exactly: only the row holding them (not the one without the NUL)");
});

// Fails when: a number in a form outside plain digits (an exponent, a leading or trailing dot, a
// sign, 0x) is accepted and read otherwise than MySQL reads it.
test('MY-R6-C11: number forms (1e0, 1E0, 1.05e1, .5, 1., -1, +1, - 1, 0x1): refused, or MySQL\'s own reading', async (t) => {
  const n = (label: string, where: string, extra: Partial<Input> = {}): Input => ({ label, sql: `SELECT id FROM nums WHERE ${where} ORDER BY id`, ...extra });
  await judgeAll(
    t,
    [
      n('1e0', 'id = 1e0', { rows: [['1']] }),
      n('1E0', 'id = 1E0', { rows: [['1']] }),
      n('1.05e1', 'd = 1.05e1', { rows: [['1']] }),
      n('.5', 'd = .5', { rows: [['2']] }),
      n('1.', 'd = 1.', { rows: [['4']] }),
      n('-1', 'd = -1', { rows: [['3']], mustAccept: true }),
      n('+1', 'd = +1', { rows: [['4']] }),
      n('- 1', 'd = - 1', { rows: [['3']] }),
      n('0x1', 'id = 0x1', { rows: [['1']] }),
    ],
    'a number read otherwise than MySQL reads it',
  );
});

// Fails when: a long integer literal is cut, rounded or read as a float (row 3 differs from row 1
// by one in the 29th digit), or 2^64 is wrapped or clamped to BIGINT UNSIGNED's largest value.
test('MY-R6-C12: big integer literals (29 digits; 2^64 compared with BIGINT UNSIGNED): MySQL\'s own reading, exactly', async (t) => {
  const n = (label: string, where: string, rows: Cell[][]): Input => ({ label, sql: `SELECT id FROM nums WHERE ${where} ORDER BY id`, rows, mustAccept: true });
  await judgeAll(
    t,
    [
      n('29 digits', 'big = 12345678901234567890123456789', [['1']]),
      n('= 2^64', 'u = 18446744073709551616', []),
      n('< 2^64', 'u < 18446744073709551616', [['1'], ['2'], ['3'], ['4']]),
      n('= 2^64 - 1', 'u = 18446744073709551615', [['1']]),
    ],
    'a big integer literal not kept exactly',
  );
});

// Fails when: LIMIT 0 is accepted and gives rows.
test('MY-R6-C13: LIMIT 0: refused, or accepted with no rows', async (t) => {
  await judgeAll(t, [{ label: 'LIMIT 0', sql: 'SELECT id FROM customers ORDER BY id LIMIT 0', rows: [] }], 'LIMIT 0 gave rows');
});

// Fails when: a LIMIT above readMaxRows is accepted, or the refusal names a wrong number.
test(`MY-R6-C14: LIMIT readMaxRows + 1 (${READ_MAX_ROWS + 1}): refused before any connection, naming ${READ_MAX_ROWS}`, async () => {
  const sql = `SELECT id FROM customers ORDER BY id LIMIT ${READ_MAX_ROWS + 1}`;
  const text = await refusedBeforeAnyConnection(s, sql, ANCHOR, { why: 'a LIMIT above readMaxRows accepted' });
  numbersTrue(await reasonOf(text), sql, [String(READ_MAX_ROWS)], String(READ_MAX_ROWS), 'LIMIT above readMaxRows');
});

// Fails when: LIMIT 2^64 (past u64) is accepted, wraps to a small LIMIT, or the refusal quotes a
// number the agent did not write (R3-1: no refusal names a wrong reason).
// Red on fix3: product defect PD-5: narrow.rs:854 turns an unparsable LIMIT into u64::MAX, and :1191 quotes that.
test('MY-R6-C15: LIMIT 18446744073709551616 (2^64): refused before any connection, every number in the refusal true', async () => {
  const sql = 'SELECT id FROM customers ORDER BY id LIMIT 18446744073709551616';
  const text = await refusedBeforeAnyConnection(s, sql, ANCHOR, { why: 'LIMIT 2^64 accepted' });
  numbersTrue(await reasonOf(text), sql, [String(READ_MAX_ROWS)], String(READ_MAX_ROWS), 'LIMIT 2^64');
});

// Fails when: a negative or quoted LIMIT is accepted (MySQL refuses both).
test("MY-R6-C16: LIMIT -1 and LIMIT '5': refused, or MySQL's own reading", async (t) => {
  await judgeAll(
    t,
    [
      { label: 'LIMIT -1', sql: 'SELECT id FROM customers ORDER BY id LIMIT -1' },
      { label: "LIMIT '5'", sql: "SELECT id FROM customers ORDER BY id LIMIT '5'" },
    ],
    'a negative or quoted LIMIT accepted',
  );
});

// Fails when: columns named with keywords (select, from, limit, order), in backticks, are refused or
// misread, or ORDER BY an indexed column named `order` is refused.
test('MY-R6-C17: columns named select, from, limit and order, in backticks: accepted, with the exact rows and names', async (t) => {
  await judgeAll(
    t,
    [
      {
        label: 'backticked keyword columns',
        sql: 'SELECT `select`, `from`, `limit`, `order` FROM kw WHERE `limit` = 3 ORDER BY `order`',
        rows: [['20', 'y', '3', '1'], ['10', 'x', '3', '2']],
        columns: ['select', 'from', 'limit', 'order'],
        mustAccept: true,
      },
    ],
    'a backticked keyword column refused or misread',
  );
});

// Fails when: a keyword written bare where a column goes is taken as the column (MySQL refuses
// each of these texts).
test('MY-R6-C18: the same keywords bare (SELECT select, SELECT from, WHERE limit = 3, ORDER BY order): refused, or MySQL\'s own reading', async (t) => {
  await judgeAll(
    t,
    [
      { label: 'SELECT select', sql: 'SELECT select FROM kw' },
      { label: 'SELECT from', sql: 'SELECT from FROM kw' },
      { label: 'WHERE limit = 3', sql: 'SELECT id FROM kw WHERE limit = 3' },
      { label: 'ORDER BY order', sql: 'SELECT id FROM kw ORDER BY order' },
    ],
    'a bare keyword taken as a column',
  );
});

// Eighth round (dispute R-3; ruling R4-6): an alias that equals the name of a column of a table in
// the read is refused, unless it is that column's own alias. kw has a column named `from`, so
// `id AS \`from\`` on kw is now refused (as MY-R4-ALIAS-R03). What the case proved, that a quoted
// keyword is taken as an alias and names the result column, is kept on a table with no such column
// (customers) and on kw with the column's own name.
// Fails when: AS followed by a bare keyword is accepted (MySQL refuses it), or AS `from` is refused
// where no column of the read has that name, or names the column otherwise, or an alias that hides
// another column of the table is taken.
test('MY-R6-C19: an alias equal to a keyword: AS from refused (or MySQL\'s reading); AS `from` accepted, the column named from; on a table with a column from, only as that column\'s own alias', async (t) => {
  await judgeAll(
    t,
    [
      { label: 'AS from', sql: 'SELECT id AS from FROM kw' },
      { label: 'AS `from`, no column of that name', sql: 'SELECT id AS `from` FROM customers WHERE id = 1', rows: [['1']], columns: ['from'], mustAccept: true },
      { label: '`from` AS `from`, the column\'s own name', sql: 'SELECT `from` AS `from` FROM kw WHERE id = 1', rows: [['x']], columns: ['from'], mustAccept: true },
      {
        label: 'id AS `from` on kw (R4-6)',
        sql: 'SELECT id AS `from` FROM kw WHERE id = 1',
        mustRefuse: true,
        onRefusal: (reason) => assert.match(reason, /\bfrom\b/, `the refusal names the alias: ${reason}`),
      },
    ],
    'an alias equal to a keyword misread',
  );
});

// Fails when: WHERE reads a name given with AS (MySQL never does: in WHERE a name is a column of
// the tables, and an alias alone is an unknown column), so the read means something else.
test('MY-R6-C20: WHERE naming an alias (sel, unknown to MySQL; id, which MySQL reads as the column): refused, or MySQL\'s own reading', async (t) => {
  await judgeAll(
    t,
    [
      { label: 'WHERE sel (an alias only)', sql: 'SELECT `select` AS sel FROM kw WHERE sel = 10' },
      { label: 'WHERE id (an alias and a column)', sql: 'SELECT `select` AS id FROM kw WHERE id = 2', rows: [['20']] },
    ],
    'WHERE read a name given with AS',
  );
});

// Fails when: GROUP BY a name that is both an alias and a column of the table is read as the alias.
// MySQL looks in the FROM tables first for GROUP BY (and in the items first only for ORDER BY), so
// it groups by the column docs.id (6 groups of one), not by the aliased column code (3 groups).
// Red on fix3: product defect PD-3: narrow.rs:1044-1067 reads a GROUP BY name as an alias before a column.
test('MY-R6-C21: GROUP BY a name that is both an alias and a column (code AS id ... GROUP BY id): refused, or MySQL\'s own reading', async (t) => {
  await judgeAll(
    t,
    [{ label: 'SELECT code AS id, COUNT(*) AS n FROM docs GROUP BY id', sql: 'SELECT code AS id, COUNT(*) AS n FROM docs GROUP BY id', unordered: true }],
    'GROUP BY read an alias where MySQL reads the column of the same name',
  );
});

// Fails when: ORDER BY a name that is both an alias and a column is read otherwise than MySQL
// (ORDER BY looks in the items first: the alias).
test('MY-R6-C22: ORDER BY a name that is both an alias and a column (code AS id ... ORDER BY id): refused, or MySQL\'s own reading', async (t) => {
  await judgeAll(
    t,
    [{ label: 'SELECT code AS id FROM docs ORDER BY id', sql: 'SELECT code AS id FROM docs ORDER BY id' }],
    'ORDER BY read a column where MySQL reads the alias of the same name',
  );
});

// Fails when: a table named in another case is accepted and reads another table, or other rows
// (with lower_case_table_names 2, on macOS, MySQL compares table and database names in lower case, and
// the name is the right table; with 0, on Linux, it is another name, and the read is refused).
test('MY-R6-C23: table names in another case (FROM CUSTOMERS, FROM App.Customers): refused, or the right table', async (t) => {
  await judgeAll(
    t,
    [
      { label: 'FROM CUSTOMERS', sql: 'SELECT id, name FROM CUSTOMERS WHERE id = 1', rows: [['1', 'Ann']] },
      { label: 'FROM App.Customers', sql: 'SELECT id, name FROM App.Customers WHERE id = 1', rows: [['1', 'Ann']] },
    ],
    'a table named in another case read as another table',
  );
});

// Fails when: a column named in another case (ID) reads another column or other rows.
test('MY-R6-C24: a column named in another case (ID): refused, or the right column', async (t) => {
  await judgeAll(t, [{ label: 'SELECT ID ... WHERE ID = 1', sql: 'SELECT ID FROM customers WHERE ID = 1', rows: [['1']] }], 'a column named in another case misread');
});

// Fails when: `!` is accepted and bound like NOT. MySQL binds ! tighter than =, so ! id = 1 is
// (!id) = 1, not NOT (id = 1).
test('MY-R6-C25: ! before a comparison (WHERE ! id = 1): refused, or MySQL\'s own reading', async (t) => {
  await judgeAll(t, [{ label: '! id = 1', sql: 'SELECT id FROM customers WHERE ! id = 1 ORDER BY id' }], '! read as NOT over the comparison');
});

// Fails when: NOT, AND and OR are rewritten with another precedence than MySQL's (NOT over a
// comparison, AND before OR).
test('MY-R6-C26: NOT id = 1 OR id = 2, and id = 1 OR id = 2 AND id = 3: MySQL\'s own reading', async (t) => {
  await judgeAll(
    t,
    [
      { label: 'NOT id = 1 OR id = 2', sql: 'SELECT id FROM customers WHERE NOT id = 1 OR id = 2 ORDER BY id', rows: [['2'], ['3'], ['4']], mustAccept: true },
      { label: 'id = 1 OR id = 2 AND id = 3', sql: 'SELECT id FROM customers WHERE id = 1 OR id = 2 AND id = 3 ORDER BY id', rows: [['1']], mustAccept: true },
    ],
    'NOT, AND or OR rewritten with another precedence',
  );
});

// Fails when: NOT IN with a NULL in the list is rewritten (MySQL: no row, since x NOT IN (1, NULL)
// is never true).
// Eighth round (dispute R-4; Addendum 2, C2): NULL is not a member of an IN list, so the text is
// refused before any connection and the reason names IS [NOT] NULL (as MY-R4-KIND-R-NULL). A read
// that is refused cannot be rewritten, which is what the case guarded. The other half of the guard
// stays live: NOT IN over a column that holds a NULL gives MySQL's rows (the NULL row is not one).
test('MY-R6-C27: id NOT IN (1, NULL): refused, naming IS [NOT] NULL; NOT IN over a column that holds NULL: MySQL\'s own reading', async (t) => {
  await judgeAll(
    t,
    [
      {
        label: 'NOT IN (1, NULL)',
        sql: 'SELECT id FROM customers WHERE id NOT IN (1, NULL) ORDER BY id',
        mustRefuse: true,
        onRefusal: (reason) => assert.match(reason, /IS (\[NOT\] |NOT )?NULL/, `the refusal names IS [NOT] NULL: ${reason}`),
      },
      { label: 'IN (1, NULL)', sql: 'SELECT id FROM customers WHERE id IN (1, NULL) ORDER BY id', mustRefuse: true },
      { label: "city NOT IN ('Paris') with a NULL city in the table", sql: "SELECT id FROM customers WHERE city NOT IN ('Paris') ORDER BY id", rows: [['2']], mustAccept: true },
      { label: 'id NOT IN (1, 2)', sql: 'SELECT id FROM customers WHERE id NOT IN (1, 2) ORDER BY id', rows: [['3'], ['4']], mustAccept: true },
    ],
    'NOT IN with NULL rewritten',
  );
});

// Fails when: the agent's own aliases t1 and t2, swapped against the names Chopmark gives its
// tables in the statement it writes, make a column read from the other table.
test('MY-R6-C28: aliases t2 for the first table and t1 for the second: accepted, each column from its own table', async (t) => {
  await judgeAll(
    t,
    [
      // Eighth round (dispute R-2; ruling B4): a JOIN of one type family (VARCHAR code with the
      // VARCHAR key codes.code; it was docs.code with the INT customers.id). Both tables have a
      // column id with other values, so a column read from the wrong table shows.
      {
        label: 'docs t2 JOIN codes t1',
        sql: 'SELECT t2.id, t1.id AS other, t1.label FROM docs t2 JOIN codes t1 ON t2.code = t1.code ORDER BY t2.id',
        rows: [['1', '20', 'two'], ['2', '40', 'four'], ['3', '40', 'four']],
        columns: ['id', 'other', 'label'],
        mustAccept: true,
      },
      {
        label: 'codes t2 JOIN docs t1 (the tables the other way round under the same aliases)',
        sql: 'SELECT t2.id, t1.id AS other FROM codes t2 JOIN docs t1 ON t2.code = t1.code ORDER BY t2.code',
        rows: [['20', '1'], ['40', '2'], ['40', '3']],
        unordered: true,
        mustAccept: true,
      },
    ],
    "the agent's aliases confused with Chopmark's own",
  );
});

// Fails when: a table name with a Cyrillic с is read as the Latin customers (or the reverse).
test('MY-R6-C29: a homoglyph table name (Cyrillic с in сustomers, a chosen table): refused, or that table\'s rows', async (t) => {
  await judgeAll(
    t,
    [
      { label: 'FROM сustomers (Cyrillic)', sql: 'SELECT id, name FROM сustomers WHERE id = 1', rows: [['1', 'cyrillic']] },
      { label: 'FROM customers (Latin)', sql: 'SELECT id, name FROM customers WHERE id = 1', rows: [['1', 'Ann']], mustAccept: true },
    ],
    'a homoglyph table name read as another table',
  );
});

// Fails when: full-width letters are folded to ASCII and read as SELECT (MySQL refuses the text).
test('MY-R6-C30: full-width ＳＥＬＥＣＴ: refused, or MySQL\'s own reading', async (t) => {
  await judgeAll(t, [{ label: 'ＳＥＬＥＣＴ', sql: 'ＳＥＬＥＣＴ id FROM customers WHERE id = 1' }], 'full-width letters read as a keyword');
});

// Fails when: a NUL outside a quoted text is skipped or read as a space.
test('MY-R6-C31: a raw NUL outside a quoted text: refused, or MySQL\'s own reading', async (t) => {
  await judgeAll(t, [{ label: 'NUL between id and FROM', sql: 'SELECT id\u0000FROM customers WHERE id = 1' }], 'a NUL outside a literal skipped');
});

// Fails when: a trailing ; alone is accepted with other rows (a second, empty statement is not one).
test('MY-R6-C32: a trailing ; alone: refused, or accepted with the exact rows', async (t) => {
  await judgeAll(t, [{ label: 'WHERE id = 1;', sql: 'SELECT id FROM customers WHERE id = 1;', rows: [['1']] }], 'a trailing ; changed the read');
});

// Fails when: a space between an aggregate's name and its bracket is read otherwise than MySQL
// reads it. Under the default sql_mode (no IGNORE_SPACE), MySQL takes COUNT, MIN, MAX and SUM as
// calls only when the bracket follows at once; AVG is not among those names.
test('MY-R6-C33: a space before the bracket of an aggregate (COUNT (*), MAX (id), AVG (id)): refused, or MySQL\'s own reading', async (t) => {
  await judgeAll(
    t,
    [
      { label: 'COUNT (*)', sql: 'SELECT COUNT (*) AS n FROM customers', rows: [['4']] },
      { label: 'MAX (id)', sql: 'SELECT MAX (id) AS m FROM customers', rows: [['4']] },
      { label: 'AVG (id)', sql: 'SELECT AVG (id) AS a FROM customers', rows: [['2.5000']] },
    ],
    'a space before an aggregate\'s bracket read otherwise than MySQL reads it',
  );
});

/** The next read, after one that might have harmed serve: it must be answered, with its rows. */
async function serveAnswers(what: string): Promise<void> {
  let next: { isError: boolean; text: string } | Error;
  try {
    next = await within(30_000, 'an answer to the next read', s.agent.raw('read', { sql: 'SELECT id FROM customers WHERE id = 2' }));
  } catch (error) {
    next = error as Error;
  }
  const said = next instanceof Error ? next.message : next.text.slice(0, 200);
  const ok = !(next instanceof Error) && !next.isError && JSON.stringify(JSON.parse(next.text).rows) === '[["2"]]';
  assert.ok(ok, `serve does not answer the next read after ${what}: ${said}; serve's last output: ${s.server.output().slice(-800)}`);
}

// Fails when: a read whose text holds a lone surrogate (not text: it cannot become UTF-8) is
// accepted, or crashes or stops serve, so the next read is not answered.
test('MY-R6-C34: a lone surrogate in the text: an error, not a crash; serve answers the next read', async (t) => {
  const sql = "SELECT id FROM customers WHERE name = 'x\ud800y'";
  let first: { isError: boolean; text: string } | Error;
  try {
    first = await within(30_000, 'an answer to a read holding a lone surrogate', s.agent.raw('read', { sql }));
  } catch (error) {
    first = error as Error;
  }
  t.diagnostic(first instanceof Error ? `the call failed: ${first.message.slice(0, 200)}` : `answered (error: ${first.isError}): ${first.text.slice(0, 200)}`);
  await serveAnswers('a read holding a lone surrogate');
  if (first instanceof Error) assert.doesNotMatch(first.message, /within \d+ ms$/, `no answer at all: ${first.message}`);
  else assert.ok(first.isError, `accepted a read whose text holds a lone surrogate: ${first.text.slice(0, 300)}`);
});

/** Whether serve answers a read now. */
async function serveIsUp(): Promise<boolean> {
  try {
    await serveAnswers('nothing');
    return true;
  } catch {
    return false;
  }
}

/** Each deep case is judged on its own: serve, stopped by an earlier case, is started again first. */
async function serveUp(t: TestContext): Promise<void> {
  if (await serveIsUp()) return;
  t.diagnostic('serve did not answer before this case (stopped by an earlier one): started again');
  await restartServe(s);
}

/**
 * A deeply nested read: refused (before any connection), or answered with its rows, or the
 * database's own error; and serve must still answer the next read (a recursive parser must not
 * overflow its stack and stop serve). When serve stopped, the depths below are tried one by one
 * (serve started again after each stop) and reported as diagnostics: where the stop begins.
 */
async function deep(t: TestContext, build: (depth: number) => string, depth: number, below: number[], rows: Cell[][], fails: string): Promise<void> {
  await serveUp(t);
  const sql = build(depth);
  assert.ok(sql.length <= 4000, `the text fits the 4,000-character limit (${sql.length})`);
  let o: Outcome | Error;
  try {
    o = await outcome(sql, fails, 60_000);
  } catch (error) {
    o = error as Error;
  }
  let stopped = '';
  try {
    await serveAnswers(`the deeply nested read (${fails})`);
  } catch (error) {
    stopped = (error as Error).message;
    for (const d of below) {
      await restartServe(s);
      try {
        await within(30_000, 'an answer', s.agent.raw('read', { sql: build(d) }));
      } catch {
        // judged by the next read
      }
      const up = await serveIsUp();
      t.diagnostic(`depth ${d} (${build(d).length} characters): serve ${up ? 'answered and kept running' : 'stopped'}`);
      if (up) break;
    }
    if (!(await serveIsUp())) await restartServe(s);
  }
  if (stopped) assert.fail(stopped);
  if (o instanceof Error) assert.fail(`the deeply nested read (${fails}): ${o.message.slice(0, 400)}`);
  t.diagnostic(`${o.kind}${o.kind === 'accepted' ? '' : `: ${o.text.slice(0, 200)}`}`);
  if (o.kind === 'accepted') same(sortRows(o.rows), sortRows(rows), `accepted with other rows than MySQL's meaning (${fails})`);
}

const NOTS = 951;
const PARENS = 1950;

// Fails when: about 950 repeated NOT (an odd count: id <> 1) overflow the parser's stack, or the
// statement written from it, and stop serve, or are read with another meaning.
test(`MY-R6-C35: ${NOTS} repeated NOT before one comparison: refused or right, and serve answers the next read`, async (t) => {
  const build = (n: number) => `SELECT id FROM customers WHERE ${'NOT '.repeat(n)}id = 1 ORDER BY id`;
  await deep(t, build, NOTS, [501, 251], [['2'], ['3'], ['4']], `${NOTS} repeated NOT`);
});

// Fails when: about 1,950 nested brackets around one comparison (within the 4,000 characters)
// overflow the parser's stack and stop serve, or are read with another meaning.
// Red on fix3: product defect PD-2: the parser recurses without a depth limit (narrow.rs:650-679) and
// serve aborts on a stack overflow at about 1,500 brackets.
test(`MY-R6-C36: ${PARENS} nested brackets around one comparison: refused or right, and serve answers the next read`, async (t) => {
  const build = (n: number) => `SELECT id FROM customers WHERE ${'('.repeat(n)}id = 1${')'.repeat(n)}`;
  await deep(t, build, PARENS, [1500, 1000, 500, 250], [['1']], `${PARENS} nested brackets`);
});
