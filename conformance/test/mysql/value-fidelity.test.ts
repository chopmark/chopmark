// Twin of ../value-fidelity.test.ts on MySQL (engines plan 8.2 (a)), carrying MY-V-03 (collations
// and exact keys), MY-V-04 (names), MY-V-11 (refused types), MY-V-12 (invisible columns) and
// MY-V-13 (the page's flags on MySQL values). Every value is shown as MySQL's own text: white
// space inside a value is kept, a carriage return stays one, a flag covers both sides of a
// value, and a flag on a key links to a target that exists. Every Chopmark connection of this
// file goes through the fault proxy, which holds one apply open for MY-V-03.
//
// Bugs these catch: a row found by MySQL's collation and taken as the reviewed one ('abc' for
// 'ABC' under utf8mb4_0900_ai_ci, 'abc ' for 'abc' under the PAD SPACE utf8mb4_bin); a key
// written with COLLATE ..._bin on the column side, which defeats the index so the locking read
// locks every row it scans; an "Illegal mix of collations" error from a value written without
// the column's collation; a name quoted with the wrong character, or two names that print the
// same; an invisible column left out of the images (SELECT * leaves it out); a type whose text
// form was never checked (FLOAT, BIT, SET, a latin1 column) accepted for changes; a page that
// flags hidden characters on Postgres but not on MySQL.
//
// Assumptions: A2, A9, A12, A13, A16, A21, A32 (ASSUMPTIONS.md); A-C1, A-C4, A-C5, A-C6, A-C12 (group C notes).

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { decodeHtml, waitFor } from '../helpers/chopmark.ts';
import { columnsOf, dataLocks, generalLogOf, historyMark, rowArrays, statementsSince } from './helpers/inspect.ts';
import { changeFiles, PASSPHRASE, READER, readConfig, reportOf, restartServe, startMysqlScenario, WRITER, writeConfig, type MysqlScenario } from './helpers/scenario.ts';

const ZW = '​';

/** Refused types (MY-V-11): table name, column definition. */
const REFUSED: [string, string][] = [
  ['t_float', 'FLOAT'],
  ['t_double', 'DOUBLE'],
  ['t_bit', 'BIT(8)'],
  ['t_binary', 'BINARY(4)'],
  ['t_varbinary', 'VARBINARY(8)'],
  ['t_blob', 'BLOB'],
  ['t_set', "SET('a','b')"],
  ['t_year', 'YEAR'],
  ['t_point', 'POINT'],
  ['t_zerofill', 'INT(5) ZEROFILL'],
];

const SCHEMA = `
CREATE TABLE notes (id INT PRIMARY KEY, body TEXT) ENGINE=InnoDB;
INSERT INTO notes WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 9) SELECT i, 'a b' FROM n;
CREATE TABLE tags (code VARCHAR(20) COLLATE utf8mb4_0900_bin PRIMARY KEY, label VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO tags VALUES ('pro${ZW}', 'hidden'), ('plain', 'shown');
CREATE TABLE flagged (id INT PRIMARY KEY, a VARCHAR(40), b VARCHAR(40), c VARCHAR(40), d VARCHAR(40), e VARCHAR(40)) ENGINE=InnoDB;
INSERT INTO flagged VALUES (1, 'x', 'x', 'x', 'x', 'x');
CREATE TABLE kci (k VARCHAR(10) COLLATE utf8mb4_0900_ai_ci PRIMARY KEY, v VARCHAR(10)) ENGINE=InnoDB;
INSERT INTO kci VALUES ('ABC', '1'), ('abc ', '2'), ('other', '3');
CREATE TABLE kbin (k VARCHAR(10) COLLATE utf8mb4_bin PRIMARY KEY, v VARCHAR(10)) ENGINE=InnoDB;
INSERT INTO kbin VALUES ('abc', '1');
CREATE TABLE k0900bin (k VARCHAR(10) COLLATE utf8mb4_0900_bin PRIMARY KEY, v VARCHAR(10)) ENGINE=InnoDB;
INSERT INTO k0900bin VALUES ('abc', '1'), ('abc ', '2');
CREATE TABLE \`odd name\` (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO \`odd name\` VALUES (1, 'row of odd name');
CREATE TABLE \`we\`\`ird\` (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO \`we\`\`ird\` VALUES (1, 'row of we\`ird');
CREATE TABLE \`a.b\` (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO \`a.b\` VALUES (1, 'row of a.b');
CREATE TABLE \`Upper\` (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO \`Upper\` VALUES (1, 'row of Upper');
CREATE TABLE customers (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO customers VALUES (1, 'latin');
CREATE TABLE \`сustomers\` (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO \`сustomers\` VALUES (1, 'cyrillic');
CREATE TABLE cols (id INT PRIMARY KEY, \`col\`\`tick\` VARCHAR(10), \`col space\` VARCHAR(10), \`col.dot\` VARCHAR(10), \`Upper\` VARCHAR(10), \`uрper\` VARCHAR(10), plain VARCHAR(10)) ENGINE=InnoDB;
INSERT INTO cols VALUES (1, 't', 's', 'd', 'U', 'p', 'x');
${REFUSED.map(([name, type]) => `CREATE TABLE ${name} (id INT PRIMARY KEY, c ${type}, note VARCHAR(10)) ENGINE=InnoDB;`).join('\n')}
CREATE TABLE t_latin1 (id INT PRIMARY KEY, c VARCHAR(10) CHARACTER SET latin1, note VARCHAR(10)) ENGINE=InnoDB;
INSERT INTO t_float VALUES (1, 0.1, 'n');
INSERT INTO t_double VALUES (1, 0.1, 'n');
INSERT INTO t_bit VALUES (1, b'10100101', 'n');
INSERT INTO t_binary VALUES (1, X'00ff80c3', 'n');
INSERT INTO t_varbinary VALUES (1, X'80', 'n');
INSERT INTO t_blob VALUES (1, X'deadbeef', 'n');
INSERT INTO t_set VALUES (1, 'b,a', 'n');
INSERT INTO t_year VALUES (1, 2026, 'n');
INSERT INTO t_point VALUES (1, ST_GeomFromText('POINT(1 2)'), 'n');
INSERT INTO t_zerofill VALUES (1, 42, 'n');
INSERT INTO t_latin1 VALUES (1, 'café', 'n');
CREATE TABLE inv (id INT PRIMARY KEY, v VARCHAR(10), secret VARCHAR(10) INVISIBLE) ENGINE=InnoDB;
INSERT INTO inv (id, v, secret) VALUES (1, 'a', 's1'), (2, 'b', 's2');
SET SESSION sql_generate_invisible_primary_key = ON;
CREATE TABLE gipk (v VARCHAR(10)) ENGINE=InnoDB;
SET SESSION sql_generate_invisible_primary_key = OFF;
INSERT INTO gipk (v) VALUES ('a'), ('b');
`;

const TABLES = [
  'app.notes', 'app.tags', 'app.flagged', 'app.kci', 'app.kbin', 'app.k0900bin',
  'app.odd name', 'app.we`ird', 'app.Upper', 'app.customers', 'app.сustomers', 'app.cols',
  ...REFUSED.map(([name]) => `app.${name}`), 'app.t_latin1', 'app.inv', 'app.gipk',
];

let s: MysqlScenario;
let mark: string;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: TABLES, viaProxy: true, serveEnv: { CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '20000' } });
  mark = await historyMark(s.db);
});

after(async () => {
  await s?.stop();
});

async function approve(id: string): Promise<any> {
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  return s.agent.call('status', { change_id: id });
}

/** The texts of the code elements of a page, as a browser reads them (tags inside removed). */
function codeTexts(html: string): string[] {
  return [...html.matchAll(/<code\b[^>]*>((?:[^<]|<span class="tok"[^>]*><span class="vh">[^<]*<\/span><\/span>)*)<\/code>/g)].map((m) => decodeHtml(m[1]!.replace(/<[^>]*>/g, '')));
}

/** As ../page-flags.test.ts reads them: the flags of the cell whose new value is exactly this text, as [kind, value, words]. */
function flagsAfter(html: string, text: string): string[][] {
  const flags: string[][] = [];
  let found = 0;
  const panel = /<section class="flags" aria-labelledby="flH">([\s\S]*?)<\/section>/.exec(html)?.[1] ?? '';
  for (const td of html.matchAll(/<td class="c-chg([^"]*)" data-col="[^"]*" data-kind="[^"]*" id="(c-\d+-\d+)" tabindex="-1">([\s\S]*?)<\/td>/g)) {
    const after = /<span class="ins"><code data-text="" class="a">([\s\S]*?)<\/code><\/span>/.exec(td[3]!)?.[1];
    if (after === undefined || decodeHtml(after.replace(/<[^>]*>/g, '')) !== text) continue;
    found++;
    for (const row of panel.matchAll(/<div class="flag-row" data-flag="[^"]+">([\s\S]*?)<\/div>/g)) {
      if (!row[1]!.includes(`href="#${td[2]}" data-act="show">Show in table</a>`)) continue;
      assert.match(td[1]!, /\bflag\b/, `the cell ${td[2]} is marked flag`);
      const note = /<span class="note flag" data-(unseen|mixed)="([^"]*)">([\s\S]*)<\/span><\/span><a class="f-go/.exec(row[1]!);
      if (note) flags.push([note[1]!, note[2]!, decodeHtml(note[3]!.replace(/<[^>]*>/g, ''))]);
    }
  }
  // The cell itself must be on the page: an empty list for a cell not found would pass for "no flag".
  assert.equal(found, 1, `the changed cell holding ${JSON.stringify(text)} is on the page once`);
  return flags;
}

test('white space inside a value is kept: two spaces and a line break are shown as they are', async () => {
  const proposal = await s.agent.call('propose', {
    table: 'app.notes',
    reason: 'Spaces and a line break.',
    operations: [
      { key: { id: '1' }, set: { body: 'a  b' } },
      { key: { id: '2' }, set: { body: 'a\nb' } },
    ],
  });
  for (const view of ['', '?decide=reject', '?in=history']) {
    const page = await s.browser.open(proposal.change_id, view);
    const texts = codeTexts(page.html);
    assert.ok(texts.includes('a  b'), `${view}: the two spaces are in the markup`);
    assert.ok(texts.includes('a\nb'), `${view}: the line break is in the markup`);
  }
  const table = await s.browser.open(proposal.change_id);
  assert.match(table.html, /<td class="c-chg" data-col="body" data-kind="asked" id="c-1-1" tabindex="-1"><span class="cn" aria-hidden="true"><span class="name">body<\/span><\/span><div class="cv-pair stacked"><div class="dv dv-old">/);
  const record = changeFiles(s.dataDir).find((c) => c.id === proposal.change_id);
  assert.deepEqual(record.rows.map((r: any) => r.after), [['1', 'a  b'], ['2', 'a\nb']]);
});

test('a hidden character on the before side is listed in the flagged values, linked to its cell', async () => {
  await s.db.exec(`UPDATE app.notes SET body = CONCAT('pro', _utf8mb4 X'e2808b') WHERE id = 3`);
  assert.equal(await s.db.value('SELECT body FROM app.notes WHERE id = 3'), `pro${ZW}`);
  const proposal = await s.agent.call('propose', { table: 'app.notes', reason: 'Clean it.', operations: [{ key: { id: '3' }, set: { body: 'pro' } }] });
  const page = await s.browser.open(proposal.change_id);
  assert.doesNotMatch(page.html, /Nothing on this change is flagged|No hidden characters or look-alike letters/);
  const panel = /<section class="flags" aria-labelledby="flH">([\s\S]*?)<\/section>/.exec(page.html)?.[1] ?? '';
  assert.match(panel, /<div class="flag-row" data-flag="unseen">/);
  assert.match(decodeHtml(panel.replace(/<[^>]*>/g, '')), /The text before holds a character that does not show: U\+200B\./);
  assert.match(panel, /href="#c-0-1" data-act="show">Show in table<\/a>/);
  assert.match(page.html, /<td class="c-chg flag" data-col="body" data-kind="asked" id="c-0-1" tabindex="-1">[\s\S]*?<span class="del"><code data-text="" class="b">pro<span class="tok" data-u="U\+200B"/);
  assert.equal((page.html.match(/data-unseen="U\+200B"/g) ?? []).length, 1);
});

test('a flag on a primary-key value of an inserted row links to a target that exists', async () => {
  // Deletes are refused on MySQL tonight (plan 6.1); an inserted row's key takes the place of
  // the Postgres file's deleted one. The delete form is below, skipped.
  const ins = await s.agent.call('propose', { table: 'app.tags', reason: 'Add one.', operations: [{ insert: { code: `new${ZW}`, label: 'added' } }] });
  for (const view of ['', '?decide=approve']) {
    const page = await s.browser.open(ins.change_id, view);
    const panel = /<section class="flags" aria-labelledby="flH">([\s\S]*?)<\/section>/.exec(page.html)?.[1] ?? '';
    const hrefs = [...panel.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]!).filter((h) => h.startsWith('c-'));
    assert.ok(hrefs.includes('c-0-0'), `${view}: the key's flag is listed and links to the key: ${JSON.stringify(hrefs)}`);
    for (const id of hrefs) {
      const tag = new RegExp(`<[a-z0-9]+\\b[^>]*\\bid="${id}"[^>]*>`).exec(page.html)?.[0];
      assert.ok(tag, `${view}: no element with id ${id}`);
      assert.match(tag, /tabindex="-1"/);
    }
    assert.match(page.html, /<th scope="row" class="k[^"]*\bflag\b[^"]*" data-col="code" id="c-0-0" tabindex="-1">/);
  }
  assert.equal((await s.browser.decide(ins.change_id, 'reject', PASSPHRASE)).status, 303);
});

test(
  'a flag on a primary-key value of a deleted row links to a target that exists',
  { skip: 'waits for open decision 2 (engines plan 10.1): deletes on MySQL are refused tonight, because MySQL hides foreign keys declared on tables Chopmark was not given (plan 6.3)' },
  async () => {
    const del = await s.agent.call('propose', { table: 'app.tags', reason: 'Remove it.', operations: [{ delete: { code: `pro${ZW}` } }] });
    for (const view of ['', '?decide=approve']) {
      const page = await s.browser.open(del.change_id, view);
      const panel = /<section class="flags" aria-labelledby="flH">([\s\S]*?)<\/section>/.exec(page.html)?.[1] ?? '';
      const hrefs = [...panel.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]!).filter((h) => h.startsWith('c-'));
      assert.ok(hrefs.includes('c-0-0'), `${view}: the key's cell is the target`);
      for (const id of hrefs) {
        const tag = new RegExp(`<[a-z0-9]+\\b[^>]*\\bid="${id}"[^>]*>`).exec(page.html)?.[0];
        assert.ok(tag, `${view}: no element with id ${id}`);
        assert.match(tag, /tabindex="-1"/);
      }
      assert.match(page.html, /<th scope="row" class="k flag" data-col="code" id="c-0-0" tabindex="-1">/);
    }
  },
);

test('a carriage return inside a value stays one: it is written as a character reference, so the parser keeps it', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.notes', reason: 'A carriage return.', operations: [{ key: { id: '4' }, set: { body: 'a\rb' } }] });
  for (const view of ['', '?in=history']) {
    const page = await s.browser.open(proposal.change_id, view);
    assert.ok(!page.html.includes('\r'), `${view}: no literal carriage return in the markup`);
    assert.ok(codeTexts(page.html).includes('a\rb'), `${view}: the value's text is exact`);
  }
  const json = await s.browser.changeJson(proposal.change_id);
  assert.equal(json.rows[0].changed[0].after, 'a\rb');
  const status = await approve(proposal.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
  assert.equal(await s.db.value('SELECT HEX(body) FROM app.notes WHERE id = 4'), '610D62');
});

test('MY-V-03: collations and exact keys: a key MySQL\'s collation would match is "no row with that exact key"; no collation error anywhere; an apply locks exactly the one reviewed record', async () => {
  // What MySQL itself matches, for the record.
  assert.deepEqual(await s.db.rows("SELECT k FROM app.kci WHERE k = 'abc'"), [['ABC']]);
  assert.deepEqual(await s.db.rows("SELECT k FROM app.kbin WHERE k = 'abc '"), [['abc']]);
  assert.deepEqual(await s.db.rows("SELECT k FROM app.k0900bin WHERE k = 'abc ' ORDER BY k"), [['abc ']]);

  const ci = await s.agent.refusal('propose', { table: 'app.kci', reason: 'Case only.', operations: [{ key: { k: 'abc' }, set: { v: 'x' } }] });
  assert.match(ci, /No row of app\.kci has exactly the primary key text \["abc"\]/);
  const pad = await s.agent.refusal('propose', { table: 'app.kbin', reason: 'Padding only.', operations: [{ key: { k: 'abc ' }, set: { v: 'x' } }] });
  assert.match(pad, /No row of app\.kbin has exactly the primary key text \["abc "\]/);
  for (const said of [ci, pad]) assert.doesNotMatch(said, /Illegal mix of collations|collation/i);

  // Under a NO PAD binary collation each key reaches its own row.
  const nopad = await s.agent.call('propose', {
    table: 'app.k0900bin',
    reason: 'Both rows.',
    operations: [
      { key: { k: 'abc ' }, set: { v: 'spaced' } },
      { key: { k: 'abc' }, set: { v: 'plain' } },
    ],
  });
  assert.deepEqual(nopad.rows.map((r: any) => [r.key.k, r.cells[0].before]), [['abc', '1'], ['abc ', '2']]);
  assert.equal((await approve(nopad.change_id)).status, 'applied');
  assert.deepEqual(await s.db.rows('SELECT k, v FROM app.k0900bin ORDER BY k'), [['abc', 'plain'], ['abc ', 'spaced']]);

  // The exact key under the case-insensitive collation, held at COMMIT: one record lock on the table.
  const exact = await s.agent.call('propose', { table: 'app.kci', reason: 'The exact key.', operations: [{ key: { k: 'ABC' }, set: { v: 'x' } }] });
  const page = await s.browser.open(exact.change_id, '?decide=approve');
  const fired = s.proxy!.arm('COMMIT', 'pause');
  const approval = s.browser.post(s.browser.path(`/changes/${exact.change_id}/approve`), { csrf: page.csrf, digest: page.digest, passphrase: PASSPHRASE });
  assert.match(await fired, /pausing COMMIT/);
  try {
    const locks = (await dataLocks(s.db, WRITER)).filter((l) => l.table === 'app.kci');
    assert.deepEqual(
      locks.map((l) => [l.type, l.mode, l.status, l.data]),
      [
        ['RECORD', 'X,REC_NOT_GAP', 'GRANTED', "'ABC'"],
        ['TABLE', 'IX', 'GRANTED', null],
      ],
    );
  } finally {
    s.proxy!.release('forward');
  }
  assert.equal((await approval).status, 303);
  assert.equal((await s.agent.call('status', { change_id: exact.change_id })).status, 'applied');
  assert.deepEqual(await s.db.rows('SELECT k, v FROM app.kci ORDER BY k'), [['ABC', 'x'], ['abc ', '2'], ['other', '3']]);

  // Nothing Chopmark sent met a collation error (ER_CANT_AGGREGATE_2COLLATIONS, 1267, or 1270).
  const statements = await statementsSince(s.db, mark, [s.db]);
  assert.ok(statements.length > 0, 'the history holds Chopmark\'s statements');
  assert.deepEqual(statements.filter((st) => st.errno === '1267' || st.errno === '1270' || st.errno === '1271'), []);
});

test('MY-V-04: names with a backtick, a space, a dot, upper case and a look-alike letter are quoted right, shown distinctly, and proposed by their shown names', async () => {
  // A table with a dot in its name cannot be given through --tables (it splits on the dot), so it
  // is added as init would record it, with the grants init made for app.notes (as ../hands-on.test.ts S5 does).
  const config = readConfig(s.dataDir);
  const notes = config.tables.find((t: any) => t.schema === 'app' && t.name === 'notes');
  assert.ok(notes, 'init recorded app.notes');
  config.tables.push({ ...notes, name: 'a.b' });
  await s.agent.close().catch(() => {});
  await s.server.stop();
  writeConfig(s.dataDir, config);
  for (const account of [READER, WRITER]) {
    const grants = (await s.db.rows(`SHOW GRANTS FOR '${account}'@'localhost'`)).map((r) => r[0]!).filter((g) => g.includes(' ON `app`.`notes` TO '));
    assert.equal(grants.length, 1, `${account}: ${JSON.stringify(grants)}`);
    // The writer's UPDATE names notes' changeable columns (dispute DC-6); a.b's only one is `v`.
    // Granted otherwise than init would, serve would not start (the grants check).
    let granted = grants[0]!.replace(' ON `app`.`notes` TO ', ' ON `app`.`a.b` TO ');
    if (account === WRITER) {
      assert.match(granted, /, UPDATE \(`[^)]+`\), /, granted);
      granted = granted.replace(/, UPDATE \(`[^)]+`\), /, ', UPDATE (`v`), ');
    }
    await s.db.exec(granted);
  }
  await restartServe(s);

  const described = await s.agent.call('describe', {});
  const shown: string[] = described.tables.map((t: any) => t.table);
  for (const want of ['app.`odd name`', 'app.`we``ird`', 'app.`a.b`', 'app.`Upper`', 'app.customers', 'app.`сustomers`']) {
    assert.ok(shown.includes(want), `describe shows ${want}: ${JSON.stringify(shown)}`);
  }
  assert.equal(new Set(shown).size, shown.length, `two tables print the same: ${JSON.stringify(shown)}`);
  const cols = described.tables.find((t: any) => t.table === 'app.cols');
  assert.deepEqual(cols.columns.map((c: any) => c.name), ['id', '`col``tick`', '`col space`', '`col.dot`', '`Upper`', '`uрper`', 'plain']);

  // Each table is reached by its shown name, and only it.
  for (const [table, value] of [
    ['app.`odd name`', 'row of odd name'],
    ['app.`we``ird`', 'row of we`ird'],
    ['app.`a.b`', 'row of a.b'],
    ['app.`Upper`', 'row of Upper'],
    ['app.customers', 'latin'],
    ['app.`сustomers`', 'cyrillic'],
  ] as const) {
    const proposal = await s.agent.call('propose', { table, reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'changed' } }] });
    assert.equal(proposal.table, table);
    assert.equal(proposal.rows[0].cells.find((c: any) => c.column === 'v').before, value, `the proposal for ${table} reached another table`);
    const page = await s.browser.open(proposal.change_id);
    assert.ok(decodeHtml(/<h2 class="d-title"[^>]*>([\s\S]*?)<\/h2>/.exec(page.html)![1]!.replace(/<[^>]*>/g, '')).endsWith(` ${table}`), `the title of the change names ${table}`);
    const status = await approve(proposal.change_id);
    assert.equal(status.status, 'applied', `${table}: ${status.status_reason}`);
  }
  for (const name of ['odd name', 'we`ird', 'a.b', 'Upper', 'customers', 'сustomers']) {
    assert.equal(await s.db.value(`SELECT v FROM app.\`${name.replaceAll('`', '``')}\` WHERE id = 1`), 'changed', name);
  }

  // Columns by their shown names.
  const proposal = await s.agent.call('propose', {
    table: 'app.cols',
    reason: 'Every odd column.',
    operations: [{ key: { id: '1' }, set: { '`col``tick`': 'T', '`col space`': 'S', '`col.dot`': 'D', '`Upper`': 'UP', '`uрper`': 'P', plain: 'X' } }],
  });
  assert.deepEqual(
    proposal.rows[0].cells.map((c: any) => [c.column, c.before, c.after]),
    [
      ['`col``tick`', 't', 'T'],
      ['`col space`', 's', 'S'],
      ['`col.dot`', 'd', 'D'],
      ['`Upper`', 'U', 'UP'],
      ['`uрper`', 'p', 'P'],
      ['plain', 'x', 'X'],
    ],
  );
  assert.equal((await approve(proposal.change_id)).status, 'applied');
  assert.deepEqual(await rowArrays(s.db, 'app.cols'), [['1', 'T', 'S', 'D', 'UP', 'P', 'X']]);
  // Chopmark's own SQL quoted each name with backticks, inner backticks doubled (plan 6.2 row 3).
  const written = (await generalLogOf(s.db, WRITER)).filter((e) => e.command === 'Query').map((e) => e.argument);
  for (const quoted of ['`we``ird`', '`col``tick`', '`col space`', '`col.dot`', '`a.b`', '`uрper`']) {
    assert.ok(written.some((sql) => sql.includes(quoted)), `no statement of the writer quotes ${quoted}`);
  }
});

test('MY-V-11: refused types: each table is "not supported" with the column and its type, at init, describe and propose; the agent can still read it', async () => {
  const described = await s.agent.call('describe', {});
  for (const [name] of [...REFUSED, ['t_latin1', '']]) {
    const table = `app.${name}`;
    const declared = await s.db.value(`SELECT COLUMN_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'app' AND TABLE_NAME = '${name}' AND COLUMN_NAME = 'c'`);
    const reason =
      name === 't_latin1'
        ? /^column c: .*latin1.*not supported in this release$/
        : new RegExp(`^column c: type ${declared!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} is not one whose text form Chopmark has checked on MySQL; not supported in this release$`);
    // describe
    const entry = described.tables.find((t: any) => t.table === table);
    assert.ok(entry, `describe lists ${table}`);
    assert.equal(entry.supported, false, table);
    assert.deepEqual([entry.actions.update.possible, entry.actions.insert.possible, entry.actions.delete.possible], [false, false, false], table);
    assert.equal(entry.reasons.filter((r: string) => reason.test(r)).length, 1, `${table}: ${JSON.stringify(entry.reasons)}`);
    // init
    const report = reportOf(s.initOutput, table);
    assert.equal(report.status, 'nothing (it can read the table)', table);
    assert.match(report.text.replace(/^Not supported: /, ''), reason, `${table}: ${report.text}`);
    // propose
    const refusal = await s.agent.refusal('propose', { table, reason: 'Touch the note.', operations: [{ key: { id: '1' }, set: { note: 'm' } }] });
    assert.match(refusal, new RegExp(`Table ${table.replace('.', '\\.')} is not supported`));
    // read
    const read = await s.agent.call('read', { sql: `SELECT * FROM ${table}` });
    assert.deepEqual(read.rows, await s.db.rows(`SELECT * FROM ${table}`), table);
  }
  // A few of those texts, as read gives them: binary kinds in hex, never U+FFFD (plan 6.6). Sixth
  // round: one narrow read per table (the subqueries that put them in one row are now refused).
  const hex: unknown[] = [];
  for (const name of ['t_bit', 't_binary', 't_varbinary', 't_set', 't_float', 't_latin1']) {
    const one = await s.agent.call('read', { sql: `SELECT c FROM app.${name} WHERE id = 1` });
    assert.ok(!JSON.stringify(one).includes('�'), `${name}: ${JSON.stringify(one)}`);
    hex.push(one.rows[0][0]);
  }
  assert.deepEqual(hex, ['\\xa5', '\\x00ff80c3', '\\x80', 'a,b', '0.1', 'café']);
  assert.equal(changeFiles(s.dataDir).filter((c) => /^t_/.test(c.table.name)).length, 0, 'no change was made on a refused table');
});

test('MY-V-12: invisible columns are in the images and in describe; a table with a generated invisible primary key takes updates by my_row_id', async () => {
  assert.deepEqual(await columnsOf(s.db, 'app.inv'), ['id', 'v', 'secret']);
  assert.deepEqual(await s.db.rows('SELECT * FROM app.inv ORDER BY id'), [['1', 'a'], ['2', 'b']], 'SELECT * leaves the invisible column out');
  const described = await s.agent.call('describe', {});
  const inv = described.tables.find((t: any) => t.table === 'app.inv');
  assert.deepEqual(inv.columns.map((c: any) => c.name), ['id', 'v', 'secret']);
  const gipk = described.tables.find((t: any) => t.table === 'app.gipk');
  assert.deepEqual(gipk.primary_key, ['my_row_id']);
  assert.deepEqual(gipk.columns.map((c: any) => [c.name, c.type]), [['my_row_id', 'bigint unsigned'], ['v', 'varchar(10)']]);
  assert.equal(gipk.actions.update.possible, true);

  const proposal = await s.agent.call('propose', { table: 'app.inv', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'A' } }] });
  const record = changeFiles(s.dataDir).find((c) => c.id === proposal.change_id);
  assert.deepEqual(record.columns.map((c: any) => c.name), ['id', 'v', 'secret']);
  assert.deepEqual([record.rows[0].before, record.rows[0].after], [['1', 'a', 's1'], ['1', 'A', 's1']]);
  const data = await s.browser.changeJson(proposal.change_id);
  // Every column the change leaves as it is, the key and the invisible column included (dispute D3).
  assert.deepEqual(data.rows[0].untouched.map((c: any) => [c.column, c.before]), [['id', '1'], ['secret', 's1']]);
  assert.equal((await approve(proposal.change_id)).status, 'applied');
  assert.deepEqual(await rowArrays(s.db, 'app.inv'), [['1', 'A', 's1'], ['2', 'b', 's2']]);

  const byRowId = await s.agent.call('propose', { table: 'app.gipk', reason: 'Change v.', operations: [{ key: { my_row_id: '2' }, set: { v: 'B' } }] });
  assert.deepEqual(byRowId.rows[0].key, { my_row_id: '2' });
  assert.equal((await approve(byRowId.change_id)).status, 'applied');
  assert.deepEqual(await s.db.rows('SELECT my_row_id, v FROM app.gipk ORDER BY my_row_id'), [['1', 'a'], ['2', 'B']]);
});

test('MY-V-13: characters that do not show, words that mix alphabets and white space at either end are flagged on the page as on Postgres', async () => {
  const values = {
    a: 'blank⠀here￰',
    b: 'pаypal',
    c: 'привет мир',
    d: 'Αdmin',
    e: ' edge ',
  };
  const proposal = await s.agent.call('propose', { table: 'app.flagged', reason: 'Values a person must look at closely.', operations: [{ key: { id: '1' }, set: values }] });
  const { html } = await s.browser.open(proposal.change_id);
  const a = flagsAfter(html, values.a);
  assert.equal(a.length, 1, JSON.stringify(a));
  assert.deepEqual(a[0]!.slice(0, 2), ['unseen', 'U+2800 U+FFF0']);
  assert.match(a[0]![2]!, /do not show/);
  const b = flagsAfter(html, values.b);
  assert.equal(b.length, 1, JSON.stringify(b));
  assert.deepEqual(b[0]!.slice(0, 2), ['mixed', 'U+0430']);
  assert.equal(b[0]![2]!, `${values.b} mixes Latin and Cyrillic letters: the а is the Cyrillic letter U+0430.`);
  assert.match(html, /<td class="c-chg" data-col="c" data-kind="asked" id="c-0-3" tabindex="-1">[\s\S]*?<span class="ins"><code data-text="" class="a">привет мир<\/code><\/span>/);
  assert.deepEqual(flagsAfter(html, values.c), []);
  assert.deepEqual(flagsAfter(html, values.d)[0]!.slice(0, 2), ['mixed', 'U+0391']);
  // White space at either end is drawn as its token, in the cell.
  assert.match(html, /<td class="c-chg[^"]*" data-col="e" data-kind="asked" id="c-0-5" tabindex="-1">[\s\S]*?<span class="ins"><code data-text="" class="a"><span class="tok" data-u="space"[^>]*><span class="vh"> <\/span><\/span>edge<span class="tok" data-u="space"[^>]*><span class="vh"> <\/span><\/span><\/code><\/span>/);
  assert.equal((await s.browser.decide(proposal.change_id, 'reject', PASSPHRASE)).status, 303);
});
