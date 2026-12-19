// Promise 1, exact values: every value travels as Postgres's own text, from the
// database to the agent, to the review page, into the write. Driven from outside.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { decodeHtml } from './helpers/chopmark.ts';
import { assertCellsAreText, changeFiles, PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = String.raw`
CREATE TYPE mood AS ENUM ('happy', 'sad', 'in between');
CREATE DOMAIN short_code AS text CHECK (length(VALUE) <= 12);
CREATE TABLE awkward (
  id     bigint PRIMARY KEY,
  n30    numeric,
  ntrail numeric(12,4),
  big    bigint,
  jb     jsonb,
  js     json,
  ts     timestamptz,
  iv     interval,
  bin    bytea,
  u      uuid,
  m      mood,
  arr    integer[],
  tarr   text[],
  code   short_code,
  nul    text,
  empty  text,
  spaced text,
  intl   text,
  flag   boolean,
  note   text
);
INSERT INTO awkward VALUES
 (1, 123456789012345678901234567890.123456789, 1.5000, 9007199254740993,
  '{"n": 123456789012345678901234567890, "f": 1.10, "s": "x"}',
  '{"a":1,  "a" : 2 ,"z":[1,2.50]}',
  '2024-02-29 12:34:56.789012+00', '1 year 2 mons 3 days 04:05:06.789',
  '\x00ff10', 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', 'in between',
  '{1,NULL,3}', '{"a b","c,d",NULL,""}', 'XYZ-1', NULL, '', '  padded  ',
  'Zürich 東京 Ελληνικά עברית 😀', true, 'first'),
 (2, 0.1000000000000000000000000000000000000001, 0.0000, -9223372036854775808,
  '{"big": 1.000000000000000000001, "neg": -0.0}',
  '[ 1.0 , 2.00 ]',
  '1999-12-31 23:59:59.999999+00', '-3 mons -0.000001 seconds',
  '\x', '00000000-0000-0000-0000-000000000000', 'happy',
  '{}', '{}', '', NULL, '', ' ', 'line one
line two', false, 'second');
CREATE TABLE prices (id integer PRIMARY KEY, price numeric(10,2), label text);
INSERT INTO prices VALUES (1, 2.50, 'widget');
CREATE TABLE ledger (id integer PRIMARY KEY, amount numeric, memo text);
INSERT INTO ledger VALUES
 (1, 0.3333333333333333333333333333333333333333333, 'a'),
 (2, 98765432109876543210.0000000000000000000001, 'b');
`;

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.awkward', 'public.prices', 'public.ledger'] });
});

after(async () => {
  await s?.stop();
});

/**
 * Reads the cell texts the page shows for one row of the rows table (design section 26.6):
 * the key in the row's header, each cell the change leaves as it is, and each changed cell's
 * before and after.
 */
function pageCells(html: string, row = 0): { key: string | null; cells: Map<string, { before?: string | null; after?: string | null; value?: string | null }> } {
  const out = new Map<string, { before?: string | null; after?: string | null; value?: string | null }>();
  // The token for what cannot be seen holds the characters themselves, so the code element's
  // text is the value; null and empty text are code elements of their own.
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
    // The phone's label for the cell comes first, hidden from a screen reader.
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

test('exact values: read returns every awkward value as the text Postgres sends, null distinct from empty text', async () => {
  const read = await s.agent.call('read', { sql: 'SELECT * FROM public.awkward ORDER BY id' });
  const mine = await s.db.query({ text: 'SELECT * FROM awkward ORDER BY id', rowMode: 'array' });
  assert.deepEqual(read.rows, mine.rows);
  assert.equal(read.rows[0][14], null);
  assert.equal(read.rows[0][15], '');
  assert.equal(read.rows[0][2], '1.5000');
  assert.equal(read.rows[0][3], '9007199254740993');
  assert.equal(read.rows[0][1], '123456789012345678901234567890.123456789');
  assert.equal(read.rows[0][5], '{"a":1,  "a" : 2 ,"z":[1,2.50]}');
  assert.equal(read.rows[0][16], '  padded  ');
  assert.deepEqual(
    read.columns.map((c: { type: string }) => c.type),
    // A result column of a domain type is described by Postgres with the domain's base type (text for short_code).
    // Since slice 4 read runs with search_path = pg_catalog, pg_temp, so a type outside pg_catalog is named with its schema.
    ['bigint', 'numeric', 'numeric(12,4)', 'bigint', 'jsonb', 'json', 'timestamp with time zone', 'interval', 'bytea', 'uuid', 'public.mood', 'integer[]', 'text[]', 'text', 'text', 'text', 'text', 'text', 'boolean', 'text'],
  );
  const described = await s.agent.call('describe', {});
  const awkward = described.tables.find((t: { table: string }) => t.table === 'public.awkward');
  assert.equal(awkward.columns.find((c: { name: string }) => c.name === 'code').type, 'public.short_code');
});

test('exact values: the preview, the page data and the page show every cell as Postgres text; after approval every cell not asked is byte-identical', async () => {
  const beforeRows = await rowsAsText(s.db, 'awkward');
  const proposal = await s.agent.call('propose', {
    table: 'public.awkward',
    reason: 'Correct the note on row 1.',
    operations: [{ key: { id: '1' }, set: { note: 'corrected' } }],
  });
  // The preview: the asked cell, before and after, as text.
  assert.deepEqual(proposal.rows[0].cells, [
    { column: 'note', type: 'text', kind: 'asked', note: 'stored as asked', before: 'first', after: 'corrected', asked: 'corrected' },
  ]);

  // The page's data: every untouched cell equals the column's text in the database.
  const data = await s.browser.changeJson(proposal.change_id);
  const row1 = beforeRows[0]!;
  const untouched = Object.fromEntries(data.rows[0].untouched.map((c: { column: string; before: string | null }) => [c.column, c.before]));
  for (const [column, text] of Object.entries(row1)) {
    if (column === 'note') continue;
    assert.ok(Object.prototype.hasOwnProperty.call(untouched, column), `page data lacks ${column}`);
    assert.equal(untouched[column], text, `page data for ${column}`);
  }

  // The page itself: the same texts, escaped, in the one table, the cells the change leaves
  // as they are in grey, which "Changed columns only" hides (design section 26.6). The key is
  // in the row's header and not listed again (design section 24.13, S15).
  const page = await s.browser.open(proposal.change_id);
  const { key, cells } = pageCells(page.html);
  assert.equal(key, '1', 'the key heads the row');
  assert.equal(cells.get('id'), undefined, 'the key is not an untouched cell');
  assert.equal([...cells.values()].filter((c) => 'value' in c).length, 18, '18 untouched cells of row 1');
  // Over 8 columns, "Changed columns only" is on at first (design section 26.14): the untouched
  // cells are still in the page, each value exact, and the stylesheet hides their columns.
  assert.match(page.html, /data-act="only" aria-pressed="true" data-on="[^"]+" data-off="[^"]+\?cols=all"><span class="sw"><\/span>Changed columns only<\/a>/);
  assert.match(page.html, /<p class="colnote cols" id="colsLine"><svg/);
  for (const [column, text] of Object.entries(row1)) {
    if (column === 'note' || column === 'id') continue;
    assert.equal(cells.get(column)?.value, text, `page shows ${column}`);
  }
  assert.deepEqual(cells.get('note'), { before: 'first', after: 'corrected' });

  // Approve; then compare every cell of both rows by the test's own connection.
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: proposal.change_id })).status, 'applied');
  const afterRows = await rowsAsText(s.db, 'awkward');
  assert.deepEqual(afterRows[1], beforeRows[1], 'the other row is byte-identical');
  for (const [column, text] of Object.entries(beforeRows[0]!)) {
    if (column === 'note') assert.equal(afterRows[0]![column], 'corrected');
    else assert.equal(afterRows[0]![column], text, `${column} is byte-identical`);
  }
});

test('asked value stored differently: 1.005 into numeric(10,2) shows both texts, and the stored value equals the previewed one', async () => {
  const proposal = await s.agent.call('propose', {
    table: 'public.prices',
    reason: 'Set the widget price.',
    operations: [{ key: { id: '1' }, set: { price: '1.005' } }],
  });
  const cell = proposal.rows[0].cells.find((c: { column: string }) => c.column === 'price');
  assert.deepEqual(cell, {
    column: 'price',
    type: 'numeric(10,2)',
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

  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: proposal.change_id })).status, 'applied');
  assert.equal((await rowsAsText(s.db, 'prices'))[0]!.price, '1.01');
});

test('a two-row change leaves an untouched high-precision numeric exactly as it was', async () => {
  const beforeRows = await rowsAsText(s.db, 'ledger');
  const proposal = await s.agent.call('propose', {
    table: 'public.ledger',
    reason: 'Rename both memos.',
    operations: [
      { key: { id: '2' }, set: { memo: 'B' } },
      { key: { id: '1' }, set: { memo: 'A' } },
    ],
  });
  assert.equal(proposal.counts.rows, 2);
  assert.deepEqual(proposal.rows.map((r: { key: { id: string } }) => r.key.id), ['1', '2'], 'rows are in primary-key order');
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: proposal.change_id })).status, 'applied');
  const afterRows = await rowsAsText(s.db, 'ledger');
  assert.equal(afterRows[0]!.amount, beforeRows[0]!.amount);
  assert.equal(afterRows[1]!.amount, beforeRows[1]!.amount);
  assert.equal(afterRows[0]!.amount, '0.3333333333333333333333333333333333333333333');
  assert.equal(afterRows[1]!.amount, '98765432109876543210.0000000000000000000001');
  assert.deepEqual([afterRows[0]!.memo, afterRows[1]!.memo], ['A', 'B']);
});

test('driver rule: every cell in reads, previews, the page data, statuses, receipts and the change files is a string or null', async () => {
  let checked = 0;
  const read = await s.agent.call('read', { sql: 'SELECT * FROM public.awkward ORDER BY id' });
  checked += assertCellsAreText(read, 'read');
  const proposal = await s.agent.call('propose', {
    table: 'public.awkward',
    reason: 'Touch every kind of value.',
    operations: [{ key: { id: '2' }, set: { n30: '1e-40', big: '9223372036854775807', jb: '{"x": 1e3}', arr: '{7}', nul: null, flag: 'true' } }],
  });
  checked += assertCellsAreText(proposal, 'propose');
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(status.status, 'applied');
  checked += assertCellsAreText(status, 'status and receipt');
  for (const change of (await Promise.all(changeFiles(s.dataDir).map((c) => s.browser.changeJson(c.id))))) {
    checked += assertCellsAreText(change, 'page data');
  }
  for (const file of changeFiles(s.dataDir)) checked += assertCellsAreText(file, 'change file');
  assert.ok(checked > 200, `only ${checked} cells were checked`);
  // And the values written are Postgres's text for what was asked (a boolean's own text is t or f).
  const row = (await rowsAsText(s.db, 'awkward'))[1]!;
  assert.deepEqual([row.n30, row.big, row.jb, row.arr, row.nul, row.flag], ['0.0000000000000000000000000000000000000001', '9223372036854775807', '{"x": 1000}', '{7}', null, 't']);
});

test('driver rule through read: values of every type, including types Chopmark does not change, arrive as strings or null; read connections use the fixed session settings', async () => {
  const read = await s.agent.call('read', {
    sql: String.raw`SELECT 1::int2, 2::int4, 9007199254740993::int8, 1.50::numeric, 0.1::float4, 0.1::float8, true, false,
       '2024-02-29'::date, '12:34:56.789'::time, '12:34:56+05:30'::timetz, '2024-02-29 12:34:56'::timestamp,
       '2024-02-29 12:34:56.123456+00'::timestamptz, '1 mon 2 days'::interval, 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid,
       '\x00ff'::bytea, '{"a": 1}'::json, '{"a": 1}'::jsonb, '{1,2}'::int[], '{{1.5}}'::numeric[], '{t,f}'::bool[],
       '(1,2)'::point, '12.34'::money, '10.0.0.1/8'::inet, '<a/>'::xml, 'a b'::tsvector, '[1,5)'::int4range, 42::oid,
       row(1, 'x'), null::int, ''::text, B'101'::bit(3), 'x'::char(3), 'NaN'::float8, 'Infinity'::numeric`,
  });
  assert.equal(read.rows[0].length, 35);
  read.rows[0].forEach((value: unknown, i: number) => {
    assert.ok(value === null || typeof value === 'string', `column ${i + 1} (${read.columns[i].type}) arrived as ${typeof value}`);
  });
  assert.deepEqual(
    [read.rows[0][2], read.rows[0][6], read.rows[0][13], read.rows[0][15], read.rows[0][22], read.rows[0][29], read.rows[0][30]],
    ['9007199254740993', 't', 'P1M2D', '\\x00ff', '$12.34', null, ''],
  );
  const settings = await s.agent.call('read', {
    sql: "SELECT current_setting('TimeZone'), current_setting('DateStyle'), current_setting('IntervalStyle'), current_setting('bytea_output'), current_setting('extra_float_digits'), current_setting('lc_monetary'), current_setting('client_encoding')",
  });
  assert.deepEqual(settings.rows[0], ['UTC', 'ISO, YMD', 'iso_8601', 'hex', '3', 'C', 'UTF8']);
});
