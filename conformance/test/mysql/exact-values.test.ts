// Twin of ../exact-values.test.ts on MySQL (engines plan 8.2 (a): "the MySQL type set of 6.8"),
// carrying MY-V-01 (the text form of every validated type), MY-V-02 (the decider for value
// encoding), MY-V-06 (DECIMAL rounding) and MY-V-14 (NULL, the text NULL and the empty string).
// Promise 1, exact values: every value travels as MySQL's own text (the text protocol's bytes,
// plan 6.2 row 1), from the database to the agent, to the review page, into the write.
//
// Bugs these catch: a client that parses numbers or dates (BIGINT UNSIGNED past 2^53,
// DECIMAL(65,30), TIME past 24 hours or negative, TIMESTAMP shifted by a zone, JSON integers
// past 2^53 rounded); prepared statements whose binary results Chopmark would render itself;
// NULL and '' or the text NULL made one; a value written as SQL text that MySQL reads
// differently from a quoted literal (a hex literal read as a number, '0x41' or '1e3' turned
// into a number, a backslash or a quote escaping), plan 6.2 row 2; an apply that rewrites a
// cell nobody asked about; a rounded DECIMAL shown as asked.
//
// Assumptions: A2, A9, A12, A13, A15, A16, A28, A29 (ASSUMPTIONS.md); A-C1, A-C2, A-C13, A-C14 (group C notes).

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { decodeHtml } from '../helpers/chopmark.ts';
import { columnsOf, hexText, markers, rowArrays, rowsAsText } from './helpers/inspect.ts';
import { literal, type TextConnection } from './helpers/mysql-server.ts';
import { readerSessionDuringRead } from './helpers/narrow.ts';
import { assertCellsAreText, changeFiles, PASSPHRASE, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

/** Chopmark's fixed sql_mode (plan 6.7), as MySQL reads it back (it keeps the flags in its own order). */
const FIXED_SQL_MODE_SET = 'STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION,NO_AUTO_VALUE_ON_ZERO';
const FIXED_SQL_MODE_READ = 'NO_AUTO_VALUE_ON_ZERO,STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

/** The validated types of plan 6.8, one column each, for MY-V-02. */
const ENC_TYPES: [string, string][] = [
  ['ti', 'TINYINT'],
  ['tiu', 'TINYINT UNSIGNED'],
  ['si', 'SMALLINT'],
  ['mi', 'MEDIUMINT'],
  ['i', 'INT'],
  ['bi', 'BIGINT'],
  ['biu', 'BIGINT UNSIGNED'],
  ['dec', 'DECIMAL(10,2)'],
  ['ch', 'CHAR(5)'],
  ['vc', 'VARCHAR(20)'],
  ['vcb', 'VARCHAR(20) COLLATE utf8mb4_bin'],
  ['tt', 'TINYTEXT'],
  ['tx', 'TEXT'],
  ['mt', 'MEDIUMTEXT'],
  ['lt', 'LONGTEXT'],
  ['dt', 'DATE'],
  ['tm', 'TIME(6)'],
  ['dtm', 'DATETIME(6)'],
  ['ts', 'TIMESTAMP(6) NULL'],
  ['en', "ENUM('alpha','beta','0')"],
  ['js', 'JSON'],
];

/** The texts MY-V-02 asks for, each into every type: the plan's list and a few more. */
const ENC_TEXTS = ['0', '-0', '1e3', '0x41', "'", '\\', 'NULL', '', '1.005', ' 7 ', '2024-02-29 12:34:56.1234567', '12:34:56', 'beta', '{"b":1,"a":2}', '😀'];

const SCHEMA = `
CREATE TABLE vals (
  id INT PRIMARY KEY,
  ti TINYINT, tiu TINYINT UNSIGNED, si SMALLINT, siu SMALLINT UNSIGNED, mi MEDIUMINT, miu MEDIUMINT UNSIGNED,
  i INT, iu INT UNSIGNED, bi BIGINT, biu BIGINT UNSIGNED,
  d65 DECIMAL(65,30), d DECIMAL(10,2),
  ch CHAR(5), vc VARCHAR(40), tt TINYTEXT, tx TEXT, mt MEDIUMTEXT, lt LONGTEXT,
  dt DATE, tm TIME(6), dtm DATETIME(6), ts TIMESTAMP(6) NULL,
  en ENUM('alpha','beta','in between'), js JSON,
  note VARCHAR(40)
) ENGINE=InnoDB;
INSERT INTO vals VALUES
 (1, -128, 255, -32768, 65535, -8388608, 16777215, -2147483648, 4294967295, -9223372036854775808, 18446744073709551615,
  12345678901234567890123456789012345.123456789012345678901234567890, 1.10,
  'ab', 'trailing  ', '  lead', 'Zürich 東京 Ελληνικά עברית 😀', CONCAT('line one', CHAR(10), 'line two'), 'long text',
  '2024-02-29', '-838:59:59.000000', '2024-02-29 12:34:56.789012', '2024-02-29 12:34:56.789012', 'in between',
  '{"n": {"deep": [1, 2.50]}, "big": 9007199254740993, "neg": -9223372036854775808}', 'first'),
 (2, 127, 0, 32767, 0, 8388607, 0, 2147483647, 0, 9223372036854775807, 0,
  -0.000000000000000000000000000001, 0.00,
  '', '', '', '', '', '',
  '1000-01-01', '838:59:59.000000', '9999-12-31 23:59:59.999999', '1970-01-01 00:00:01.000000', 'alpha',
  '[]', 'second'),
 (3, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'third');
CREATE TABLE prices (id INT PRIMARY KEY, price DECIMAL(10,2), label VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO prices VALUES (1, 2.50, 'widget');
CREATE TABLE ledger (id INT PRIMARY KEY, amount DECIMAL(65,30), memo VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO ledger VALUES
 (1, 0.333333333333333333333333333333, 'a'),
 (2, 98765432109876543210987654321098765.000000000000000000000000000001, 'b');
CREATE TABLE kinds (id INT PRIMARY KEY, c_int INT, c_big BIGINT, c_ubig BIGINT UNSIGNED, c_dec DECIMAL(3,2), c_float FLOAT, c_double DOUBLE, c_true TINYINT(1), c_false TINYINT(1),
  c_date DATE, c_time TIME(3), c_ts TIMESTAMP NULL, c_json JSON, c_hex VARBINARY(4), c_bit BIT(3), c_null VARCHAR(5) NULL, c_empty VARCHAR(5), c_char CHAR(3), c_negzero DOUBLE, c_tiny DOUBLE, c_year YEAR) ENGINE=InnoDB;
INSERT INTO kinds VALUES (1, 1, 9007199254740993, 18446744073709551615, 1.50, 0.1, 0.1, TRUE, FALSE, '2024-02-29', '12:34:56.789', '2024-02-29 12:34:56',
  '{"a": 1, "big": 9007199254740993}', X'00ff', b'101', NULL, '', 'x', -0.0, 1e-300, 2024);
CREATE TABLE three (id INT PRIMARY KEY, v VARCHAR(10)) ENGINE=InnoDB;
INSERT INTO three VALUES (1, NULL), (2, 'NULL'), (3, '');
CREATE TABLE enc (id INT PRIMARY KEY, ${ENC_TYPES.map(([name, type]) => `\`${name}\` ${type}`).join(', ')}) ENGINE=InnoDB;
INSERT INTO enc (id) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${ENC_TEXTS.length}) SELECT i FROM n;
INSERT INTO enc (id) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${ENC_TEXTS.length}) SELECT 1000 + i FROM n;
INSERT INTO enc (id) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${ENC_TEXTS.length}) SELECT 2000 + i FROM n;
INSERT INTO enc (id) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${ENC_TYPES.length}) SELECT 3000 + i FROM n;
`;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({
    schema: SCHEMA,
    tables: ['app.vals', 'app.prices', 'app.ledger', 'app.three', 'app.enc', 'app.kinds'],
    // MY-V-02 leaves a few hundred changes pending.
    serveEnv: { CHOPMARK_LIMIT_MAX_PENDING_CHANGES: '2000' },
  });
});

after(async () => {
  await s?.stop();
});

async function approve(id: string): Promise<any> {
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  return s.agent.call('status', { change_id: id });
}

/** A connection of the test's own with Chopmark's fixed settings (plan 6.7), for writes that must read as Chopmark's do. */
async function fixedSession(): Promise<TextConnection> {
  const c = await s.mysql.root('app');
  await c.exec(`SET SESSION sql_mode = '${FIXED_SQL_MODE_SET}', time_zone = '+00:00', collation_connection = utf8mb4_0900_bin`);
  return c;
}

/**
 * Reads the cell texts the page shows for one row of the rows table (design section 26.6):
 * the key in the row's header, each cell the change leaves as it is, and each changed cell's
 * before and after. (As ../exact-values.test.ts reads them.)
 */
function pageCells(html: string, row = 0): { key: string | null; cells: Map<string, { before?: string | null; after?: string | null; value?: string | null }> } {
  const out = new Map<string, { before?: string | null; after?: string | null; value?: string | null }>();
  const code = (markup: string): string | null => {
    if (/^<code class="null(?: [ab])?" data-null="true"><\/code>/.test(markup)) return null;
    if (/^<code class="empty(?: [ab])?" data-text=""><\/code>/.test(markup)) return '';
    const m = /^<code data-text=""(?: class="[ab]")?>([\s\S]*?)<\/code>/.exec(markup);
    assert.ok(m, `unexpected cell markup: ${markup.slice(0, 120)}`);
    return decodeHtml(m[1]!.replace(/<[^>]*>/g, ''));
  };
  const tr = new RegExp(`<tr class="[^"]*" id="row-${row}">([\\s\\S]*?)</tr>`).exec(html);
  assert.ok(tr, `no row ${row} in the rows table`);
  const key = /<th scope="row" class="k[^"]*" data-col="[^"]*"[^>]*>(?:<svg [\s\S]*?<\/svg>)?(<code[\s\S]*?<\/code>)/.exec(tr[1]!);
  for (const m of tr[1]!.matchAll(/<td class="([^"]*)" data-col="([^"]*)" data-kind="([^"]*)"[^>]*>([\s\S]*?)<\/td>/g)) {
    const inner = m[4]!.replace(/^<span class="cn" aria-hidden="true"><span class="name">[\s\S]*?<\/span><\/span>/, '');
    if (m[3] === 'unchanged') {
      out.set(decodeHtml(m[2]!), { value: code(inner.replace(/^<span class="cv-b">/, '')) });
    } else {
      const before = /<span class="del">(<code[\s\S]*?<\/code>)<\/span>/.exec(inner)?.[1];
      const after = /<span class="ins">(<code[\s\S]*?<\/code>)<\/span>/.exec(inner)?.[1];
      assert.ok(before && after, `a changed cell without its two values: ${inner.slice(0, 160)}`);
      out.set(decodeHtml(m[2]!), { before: code(before), after: code(after) });
    }
  }
  return { key: key ? code(key[1]!) : null, cells: out };
}

/**
 * The whole of app.vals as the read tool gives it. Fix round 4 (Addendum 2, C3): one read names at
 * most two columns of unbounded type, and app.vals has five (tt, tx, mt, lt, js), so `SELECT *` is
 * refused; the table is read in three reads (every other column with tt and tx; mt and lt; js) and
 * put together by row, in the table's column order. Every value still comes from the read tool.
 */
async function readVals(): Promise<{ columns: { name: string; type?: string }[]; rows: (string | null)[][]; rowCount: number; truncated: boolean }> {
  const all = (await s.db.query('SELECT * FROM app.vals LIMIT 0')).columns;
  const parts = [all.filter((c) => !['mt', 'lt', 'js'].includes(c)), ['id', 'mt', 'lt'], ['id', 'js']];
  const reads = [];
  for (const names of parts) reads.push(await s.agent.call('read', { sql: `SELECT ${names.join(', ')} FROM app.vals ORDER BY id` }));
  const from = (name: string) => (parts[0]!.includes(name) ? 0 : parts[1]!.includes(name) ? 1 : 2);
  for (const r of reads) assert.deepEqual(r.rows.map((row: (string | null)[]) => row[0]), reads[0].rows.map((row: (string | null)[]) => row[0]), 'the three reads give the same rows, in order');
  return {
    columns: all.map((name) => reads[from(name)].columns[parts[from(name)]!.indexOf(name)]),
    rows: reads[0].rows.map((_: unknown, i: number) => all.map((name) => reads[from(name)].rows[i][parts[from(name)]!.indexOf(name)])),
    rowCount: reads[0].rowCount,
    truncated: reads.some((r) => r.truncated),
  };
}

test('exact values: read returns every awkward value as the text MySQL sends, null distinct from empty text (MY-V-01)', async () => {
  const read = await readVals();
  const mine = await s.db.query('SELECT * FROM app.vals ORDER BY id');
  assert.deepEqual(read.columns.map((c: { name: string }) => c.name), mine.columns);
  assert.deepEqual(read.rows, mine.rows);
  assert.equal(read.rowCount, 3);
  assert.equal(read.truncated, false);
  const at = (name: string) => mine.columns.indexOf(name);
  const one = read.rows[0];
  // The extremes, to the digit, and each type's own text.
  assert.deepEqual(
    [one[at('tiu')], one[at('si')], one[at('iu')], one[at('bi')], one[at('biu')]],
    ['255', '-32768', '4294967295', '-9223372036854775808', '18446744073709551615'],
  );
  assert.equal(one[at('d65')], '12345678901234567890123456789012345.123456789012345678901234567890');
  assert.equal(one[at('d')], '1.10');
  // MySQL's text of CHAR has no trailing padding (plan 6.2 row 18); VARCHAR keeps its spaces.
  assert.equal(one[at('ch')], 'ab');
  assert.equal(one[at('vc')], 'trailing  ');
  assert.equal(one[at('tt')], '  lead');
  assert.equal(one[at('tx')], 'Zürich 東京 Ελληνικά עברית 😀');
  assert.equal(one[at('mt')], 'line one\nline two');
  assert.equal(one[at('tm')], '-838:59:59.000000');
  assert.equal(one[at('dtm')], '2024-02-29 12:34:56.789012');
  // TIMESTAMP in UTC (plan 6.7: time_zone '+00:00'); the fixture wrote it in UTC.
  assert.equal(one[at('ts')], '2024-02-29 12:34:56.789012');
  assert.equal(one[at('en')], 'in between');
  // JSON as MySQL normalised it: integers past 2^53 to the digit, 2.50 as 2.5, keys in its own order.
  assert.equal(one[at('js')], '{"n": {"deep": [1, 2.5]}, "big": 9007199254740993, "neg": -9223372036854775808}');
  assert.equal(read.rows[1][at('tm')], '838:59:59.000000');
  assert.equal(read.rows[1][at('ts')], '1970-01-01 00:00:01.000000');
  // Empty text and NULL stay two things.
  assert.deepEqual([read.rows[1][at('tx')], read.rows[2][at('tx')]], ['', null]);
  // describe gives each column's type as MySQL declares it (A13).
  const described = await s.agent.call('describe', {});
  const vals = described.tables.find((t: { table: string }) => t.table === 'app.vals');
  assert.ok(vals, 'describe lists app.vals');
  const declared = await s.db.rows("SELECT COLUMN_NAME, COLUMN_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'app' AND TABLE_NAME = 'vals' ORDER BY ORDINAL_POSITION");
  assert.equal(declared.length, 26);
  assert.deepEqual(vals.columns.map((c: { name: string; type: string }) => [c.name, c.type]), declared);
  assert.deepEqual(vals.primary_key, ['id']);
});

test('exact values: the preview, the page data and the page show every cell as MySQL text; after approval every cell not asked is byte-identical (MY-V-01)', async () => {
  const beforeRows = await rowsAsText(s.db, 'app.vals');
  const beforeArrays = await rowArrays(s.db, 'app.vals');
  const proposal = await s.agent.call('propose', {
    table: 'app.vals',
    reason: 'Correct the note on row 1.',
    operations: [{ key: { id: '1' }, set: { note: 'corrected' } }],
  });
  assert.deepEqual(proposal.rows[0].cells, [
    { column: 'note', type: 'varchar(40)', kind: 'asked', note: 'stored as asked', before: 'first', after: 'corrected', asked: 'corrected' },
  ]);

  // The record holds the whole row as the owner reads it, before and after.
  const record = changeFiles(s.dataDir).find((c) => c.id === proposal.change_id);
  assert.deepEqual(record.columns.map((c: { name: string }) => c.name), await columnsOf(s.db, 'app.vals'));
  assert.deepEqual(record.rows[0].before, beforeArrays[0]);
  const noteAt = record.columns.findIndex((c: { name: string }) => c.name === 'note');
  assert.deepEqual(record.rows[0].after, beforeArrays[0]!.map((v, i) => (i === noteAt ? 'corrected' : v)));

  // The page's data: every untouched cell equals the column's text in the database.
  const data = await s.browser.changeJson(proposal.change_id);
  const row1 = beforeRows[0]!;
  const untouched = Object.fromEntries(data.rows[0].untouched.map((c: { column: string; before: string | null }) => [c.column, c.before]));
  const expectedUntouched = Object.fromEntries(Object.entries(row1).filter(([column]) => column !== 'note' && column !== 'id'));
  assert.equal(Object.keys(expectedUntouched).length, 24);
  for (const [column, text] of Object.entries(expectedUntouched)) assert.equal(untouched[column], text, `page data for ${column}`);

  // The page itself: the same texts, escaped; the key heads the row.
  const page = await s.browser.open(proposal.change_id);
  const { key, cells } = pageCells(page.html);
  assert.equal(key, '1', 'the key heads the row');
  assert.equal(cells.get('id'), undefined, 'the key is not an untouched cell');
  assert.equal([...cells.values()].filter((c) => 'value' in c).length, 24, '24 untouched cells of row 1');
  for (const [column, text] of Object.entries(expectedUntouched)) assert.equal(cells.get(column)?.value, text, `page shows ${column}`);
  assert.deepEqual(cells.get('note'), { before: 'first', after: 'corrected' });

  // Approve; then compare every cell of every row by the test's own connection.
  const status = await approve(proposal.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
  const afterRows = await rowsAsText(s.db, 'app.vals');
  assert.deepEqual(afterRows[1], beforeRows[1], 'the other rows are byte-identical');
  assert.deepEqual(afterRows[2], beforeRows[2]);
  assert.deepEqual(afterRows[0], { ...beforeRows[0], note: 'corrected' });
  assert.equal((await markers(s.db, proposal.change_id)).length, 1);
});

test('asked value stored differently: 1.005 into DECIMAL(10,2) shows both texts, and the stored value equals the previewed one (MY-V-06)', async () => {
  const proposal = await s.agent.call('propose', {
    table: 'app.prices',
    reason: 'Set the widget price.',
    operations: [{ key: { id: '1' }, set: { price: '1.005' } }],
  });
  const cell = proposal.rows[0].cells.find((c: { column: string }) => c.column === 'price');
  // Strict mode rounds DECIMAL to its scale with a Note, not an error (plan 6.2 row 19).
  assert.deepEqual(cell, {
    column: 'price',
    type: 'decimal(10,2)',
    kind: 'asked-differs',
    note: 'asked, but the database stored a different text',
    before: '2.50',
    after: '1.01',
    asked: '1.005',
  });
  assert.equal(proposal.counts.stored_differently, 1);
  const page = await s.browser.open(proposal.change_id);
  assert.match(page.html, /Asked for <code data-text="">1\.005<\/code>\. The database stores <code data-text="">1\.01<\/code>\./);
  assert.deepEqual(pageCells(page.html).cells.get('price'), { before: '2.50', after: '1.01' });
  const status = await approve(proposal.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
  assert.deepEqual(await rowsAsText(s.db, 'app.prices'), [{ id: '1', price: '1.01', label: 'widget' }]);
});

test('a two-row change leaves an untouched high-precision DECIMAL(65,30) exactly as it was', async () => {
  const beforeRows = await rowsAsText(s.db, 'app.ledger');
  assert.deepEqual(
    beforeRows.map((r) => r.amount),
    ['0.333333333333333333333333333333', '98765432109876543210987654321098765.000000000000000000000000000001'],
  );
  const proposal = await s.agent.call('propose', {
    table: 'app.ledger',
    reason: 'Rename both memos.',
    operations: [
      { key: { id: '2' }, set: { memo: 'B' } },
      { key: { id: '1' }, set: { memo: 'A' } },
    ],
  });
  assert.equal(proposal.counts.rows, 2);
  assert.deepEqual(proposal.rows.map((r: { key: { id: string } }) => r.key.id), ['1', '2'], 'rows are in primary-key order');
  const status = await approve(proposal.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
  assert.deepEqual(await rowsAsText(s.db, 'app.ledger'), [
    { id: '1', amount: beforeRows[0]!.amount, memo: 'A' },
    { id: '2', amount: beforeRows[1]!.amount, memo: 'B' },
  ]);
});

test('driver rule: every cell in reads, previews, the page data, statuses, receipts and the change files is a string or null', async () => {
  let checked = 0;
  const read = await readVals();
  checked += assertCellsAreText(read, 'read');
  const proposal = await s.agent.call('propose', {
    table: 'app.vals',
    reason: 'Touch every kind of value.',
    operations: [{ key: { id: '2' }, set: { d65: '1e-30', biu: '18446744073709551615', js: '{"x": 1e3}', tm: '-1:00:00', tx: null, ti: '0' } }],
  });
  checked += assertCellsAreText(proposal, 'propose');
  const status = await approve(proposal.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
  checked += assertCellsAreText(status, 'status and receipt');
  const files = changeFiles(s.dataDir);
  assert.ok(files.length >= 2);
  for (const change of await Promise.all(files.map((c) => s.browser.changeJson(c.id)))) checked += assertCellsAreText(change, 'page data');
  for (const file of files) checked += assertCellsAreText(file, 'change file');
  assert.ok(checked > 200, `only ${checked} cells were checked`);
  // And the values written are MySQL's text for what was asked.
  const row = (await rowsAsText(s.db, 'app.vals'))[1]!;
  assert.deepEqual(
    [row.d65, row.biu, row.js, row.tm, row.tx, row.ti],
    ['0.000000000000000000000000000001', '18446744073709551615', '{"x": 1000.0}', '-01:00:00.000000', null, '0'],
  );
});

// Sixth round (ruling R3-1, the narrow read): the values were made by expressions in the items
// (CAST, typed literals, X'..', b'..'), and the session settings were read as `@@session`
// variables, all now refused before any connection. The same kinds of value are now stored in
// app.kinds (one column each, the types Chopmark does not change included: FLOAT, DOUBLE, BIT,
// YEAR, VARBINARY) and read with `SELECT *`; the session settings are read from outside, in
// performance_schema.variables_by_thread, while the read waits on the table's metadata lock
// (helpers/narrow.ts, readerSessionDuringRead; booleans read ON or OFF there).
// Fails when: a cell arrives as a number or boolean, differs from the owner's text, or a read connection runs with settings other than Chopmark's fixed ones.
test('driver rule through read: values of every kind, including types Chopmark does not change, arrive as strings or null; read connections use the fixed session settings (plan 6.6, 6.7)', async () => {
  const read = await s.agent.call('read', { sql: 'SELECT * FROM kinds' });
  assert.equal(read.rows.length, 1);
  assert.equal(read.rows[0].length, 21);
  read.rows[0].forEach((value: unknown, i: number) => {
    assert.ok(value === null || typeof value === 'string', `column ${read.columns[i].name} arrived as ${typeof value}`);
  });
  // The same text the owner's session reads for the same columns.
  assert.deepEqual(read.rows, await s.db.rows('SELECT * FROM app.kinds'));
  const at = (name: string) => read.columns.findIndex((c: { name: string }) => c.name === name);
  assert.deepEqual(
    ['c_big', 'c_ubig', 'c_float', 'c_true', 'c_hex', 'c_bit', 'c_null', 'c_empty', 'c_ts', 'c_dec'].map((n) => read.rows[0][at(n)]),
    ['9007199254740993', '18446744073709551615', '0.1', '1', '\\x00ff', '\\x05', null, '', '2024-02-29 12:34:56', '1.50'],
  );
  // A binary column's type says how its cells are shown (A29).
  assert.match(read.columns[at('c_hex')].type, /, shown as hex$/);
  const { variables } = await readerSessionDuringRead(s, 'app.three', 'SELECT id FROM three WHERE id = 1', [
    'time_zone', 'sql_mode', 'character_set_results', 'character_set_client', 'character_set_connection', 'collation_connection', 'foreign_key_checks', 'unique_checks',
    'sql_select_limit', 'max_join_size', 'sql_auto_is_null', 'explicit_defaults_for_timestamp', 'div_precision_increment', 'lc_time_names', 'group_concat_max_len',
  ]);
  assert.deepEqual(variables, {
    time_zone: '+00:00',
    sql_mode: FIXED_SQL_MODE_READ,
    character_set_results: 'utf8mb4',
    character_set_client: 'utf8mb4',
    character_set_connection: 'utf8mb4',
    collation_connection: 'utf8mb4_0900_bin',
    foreign_key_checks: 'ON',
    unique_checks: 'ON',
    sql_select_limit: '18446744073709551615',
    max_join_size: '18446744073709551615',
    sql_auto_is_null: 'OFF',
    explicit_defaults_for_timestamp: 'ON',
    div_precision_increment: '4',
    lc_time_names: 'en_US',
    group_concat_max_len: '1024',
  });
});

test('MY-V-14: NULL, the text NULL and the empty string stay three different things from read to preview to read back', async () => {
  const read = await s.agent.call('read', { sql: 'SELECT id, v FROM app.three ORDER BY id' });
  assert.deepEqual(read.rows, [['1', null], ['2', 'NULL'], ['3', '']]);
  const proposal = await s.agent.call('propose', {
    table: 'app.three',
    reason: 'Rotate the three empties.',
    operations: [
      { key: { id: '1' }, set: { v: 'NULL' } },
      { key: { id: '2' }, set: { v: '' } },
      { key: { id: '3' }, set: { v: null } },
    ],
  });
  assert.deepEqual(
    proposal.rows.map((r: any) => r.cells.map((c: any) => [c.column, c.before, c.after, c.kind])),
    [[['v', null, 'NULL', 'asked']], [['v', 'NULL', '', 'asked']], [['v', '', null, 'asked']]],
  );
  const record = changeFiles(s.dataDir).find((c) => c.id === proposal.change_id);
  assert.deepEqual(record.rows.map((r: any) => [r.before, r.after]), [
    [['1', null], ['1', 'NULL']],
    [['2', 'NULL'], ['2', '']],
    [['3', ''], ['3', null]],
  ]);
  const status = await approve(proposal.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
  assert.deepEqual(await s.db.rows('SELECT id, v, v IS NULL FROM app.three ORDER BY id'), [['1', 'NULL', '0'], ['2', '', '0'], ['3', null, '1']]);
});

test('MY-V-02 (decider): a value the agent gives is stored exactly as the same text given to MySQL as a quoted literal, for every validated type; where the literal is an error, the proposal is refused', async (t) => {
  const lit = await fixedSession();
  try {
    let equalForms = 0;
    let differentForms = 0;
    const results: { column: string; text: string; literal: string }[] = [];
    // The owner writes each text as a quoted literal into rows 1001.., and (to report the engine's
    // own behaviour) as CONVERT(X'..' USING utf8mb4), the plan's encoding, into rows 2001...
    for (const [column, type] of ENC_TYPES) {
      const character = /CHAR|TEXT|ENUM/.test(type);
      for (const [k, text] of ENC_TEXTS.entries()) {
        const asLiteral = await lit.exec(`UPDATE app.enc SET \`${column}\` = ${literal(text)} WHERE id = ${1001 + k}`).then(
          async () => (await lit.value(`SELECT \`${column}\` FROM app.enc WHERE id = ${1001 + k}`)) ?? 'NULL STORED',
          (e: { errno?: number }) => `ERROR ${e.errno}`,
        );
        const collate = character ? ` COLLATE ${column === 'vcb' ? 'utf8mb4_bin' : 'utf8mb4_0900_ai_ci'}` : '';
        const asHex = await lit.exec(`UPDATE app.enc SET \`${column}\` = ${hexText(text)}${collate} WHERE id = ${2001 + k}`).then(
          async () => (await lit.value(`SELECT \`${column}\` FROM app.enc WHERE id = ${2001 + k}`)) ?? 'NULL STORED',
          (e: { errno?: number }) => `ERROR ${e.errno}`,
        );
        if (asHex === asLiteral) equalForms++;
        else differentForms++;
        results.push({ column, text, literal: asLiteral });
      }
    }
    t.diagnostic(`MY-V-02 engine fact on MySQL ${await s.db.value('SELECT VERSION()')}: CONVERT(X'..' USING utf8mb4) stored what the quoted literal stored in ${equalForms} of ${equalForms + differentForms} type and text pairs`);
    assert.equal(results.length, ENC_TYPES.length * ENC_TEXTS.length);
    const refusedByMySql = results.filter((r) => r.literal.startsWith('ERROR ')).length;
    assert.ok(refusedByMySql > 0 && refusedByMySql < results.length, 'the grid holds both texts MySQL takes and texts it refuses');

    // The agent asks for each text in the same column of rows 1.. .
    const firstWritten = new Map<string, string>();
    for (const r of results) {
      const k = ENC_TEXTS.indexOf(r.text);
      const answer = await s.agent.raw('propose', { table: 'app.enc', reason: 'Encoding probe.', operations: [{ key: { id: String(1 + k) }, set: { [r.column]: r.text } }] });
      if (r.literal.startsWith('ERROR ')) {
        assert.ok(answer.isError, `${r.column} <- ${JSON.stringify(r.text)}: MySQL refused the literal (${r.literal}), and Chopmark proposed it: ${answer.text.slice(0, 300)}`);
        assert.match(answer.text, /^The database refused the change in the preview: /, `${r.column} <- ${JSON.stringify(r.text)}`);
        continue;
      }
      assert.ok(!answer.isError, `${r.column} <- ${JSON.stringify(r.text)}: MySQL stored ${JSON.stringify(r.literal)} from the literal, and Chopmark refused: ${answer.text.slice(0, 300)}`);
      const cell = JSON.parse(answer.text).rows[0].cells.find((c: { column: string }) => c.column === r.column);
      assert.deepEqual(
        [cell.after, cell.asked, cell.kind],
        [r.literal, r.text, r.literal === r.text ? 'asked' : 'asked-differs'],
        `${r.column} <- ${JSON.stringify(r.text)}`,
      );
      if (!firstWritten.has(r.column)) firstWritten.set(r.column, r.text);
    }
    // And apply stores it: one change per type, each on its own row (3001..), approved.
    assert.equal(firstWritten.size, ENC_TYPES.length, 'every type took at least one text');
    for (const [j, [column]] of ENC_TYPES.entries()) {
      const text = firstWritten.get(column)!;
      const proposal = await s.agent.call('propose', { table: 'app.enc', reason: 'Encoding written.', operations: [{ key: { id: String(3001 + j) }, set: { [column]: text } }] });
      const status = await approve(proposal.change_id);
      assert.equal(status.status, 'applied', `${column}: ${status.status_reason}`);
      const expected = results.find((r) => r.column === column && r.text === text)!.literal;
      assert.equal(await s.db.value(`SELECT \`${column}\` FROM app.enc WHERE id = ${3001 + j}`), expected, `${column} <- ${JSON.stringify(text)}`);
    }
  } finally {
    await lit.end();
  }
});
