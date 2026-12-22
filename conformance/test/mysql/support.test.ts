// MySQL's own support rules (engines plan 6.1, 6.2 rows 5, 8, 13, 14; 8.2 MY-S-01 to MY-S-04,
// MY-S-09, MY-S-10, MY-S-13, MY-S-14): which tables Chopmark may change on MySQL, and what is
// refused, with its reason, at init, in describe and at propose. A refused table can still be
// read.
//
// Bugs these catch: a MyISAM, MEMORY or ARCHIVE table changed although a rollback does not undo
// it (a preview would write for good); a partitioned table, a view or a table keyed only by a
// UNIQUE NOT NULL index taken as an ordinary table; the writer granted UPDATE or INSERT on a
// table it may only read; a generated column set by the agent, or its change hidden; a default
// that calls UUID(), RAND() or CURRENT_USER() run in a preview (its value differs at apply, or
// carries the server's node id or account); a CURRENT_TIMESTAMP default shown at one time and
// stored at another; a table of a system database given to init; a CHECK constraint refused
// though MySQL's CHECK runs no code, or a violation reported as anything but the server's own.
//
// Assumptions: A2, A7, A8, A12, A13, A16, A20, A22, A28 (ASSUMPTIONS.md); A-C1, A-C4, A-C7, A-C9 (group C notes).

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { decodeHtml } from '../helpers/chopmark.ts';
import { rowArrays, rowsAsText } from './helpers/inspect.ts';
import { changeFiles, PASSPHRASE, readConfig, reportOf, runInit, startMysqlScenario, unwrapped, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE fine (id INT PRIMARY KEY, v VARCHAR(10)) ENGINE=InnoDB;
INSERT INTO fine VALUES (1, 'a'), (2, 'b');
CREATE TABLE my_isam (id INT PRIMARY KEY, v VARCHAR(10)) ENGINE=MyISAM;
INSERT INTO my_isam VALUES (1, 'a');
CREATE TABLE mem (id INT PRIMARY KEY, v VARCHAR(10)) ENGINE=MEMORY;
INSERT INTO mem VALUES (1, 'a');
CREATE TABLE arch (id INT AUTO_INCREMENT PRIMARY KEY, v VARCHAR(10)) ENGINE=ARCHIVE;
INSERT INTO arch VALUES (1, 'a');
CREATE TABLE parted (id INT PRIMARY KEY, v VARCHAR(10)) ENGINE=InnoDB PARTITION BY HASH (id) PARTITIONS 2;
INSERT INTO parted VALUES (1, 'a'), (2, 'b');
CREATE VIEW v_fine AS SELECT id, v FROM fine;
CREATE VIEW v_agg AS SELECT COUNT(*) AS n FROM fine;
CREATE TABLE uniq (code VARCHAR(10) NOT NULL UNIQUE, v VARCHAR(10)) ENGINE=InnoDB;
INSERT INTO uniq VALUES ('a', 'x');
CREATE TABLE gen (id INT PRIMARY KEY, x INT, s INT AS (x * 2) STORED, g INT AS (x + 1) VIRTUAL, note VARCHAR(10)) ENGINE=InnoDB;
INSERT INTO gen (id, x, note) VALUES (1, 5, 'n');
CREATE TABLE defs (
  id INT PRIMARY KEY,
  state VARCHAR(10) DEFAULT 'new',
  made DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
  u VARCHAR(36) DEFAULT (UUID()),
  r DECIMAL(20,18) DEFAULT (RAND()),
  who VARCHAR(300) DEFAULT (CURRENT_USER()),
  must VARCHAR(10) NOT NULL,
  opt VARCHAR(10)
) ENGINE=InnoDB;
CREATE TABLE checked (id INT PRIMARY KEY, n INT, m INT, CONSTRAINT n_pos CHECK (n > 0), CONSTRAINT m_pos CHECK (m > 0) NOT ENFORCED) ENGINE=InnoDB;
INSERT INTO checked VALUES (1, 1, 1);
`;

const READ_ONLY_ENGINES: [string, string][] = [
  ['app.my_isam', 'MyISAM'],
  ['app.mem', 'MEMORY'],
  ['app.arch', 'ARCHIVE'],
];

let s: MysqlScenario;
let described: any;

before(async () => {
  s = await startMysqlScenario({
    schema: SCHEMA,
    // Eighth round (dispute R-7, M6-rulings Addendum 4): the two views are no longer given to this
    // init; init refuses a view by name (MY-S-03 gives them to an init of its own).
    tables: ['app.fine', 'app.my_isam', 'app.mem', 'app.arch', 'app.parted', 'app.uniq', 'app.gen', 'app.defs', 'app.checked'],
  });
  described = await s.agent.call('describe', {});
});

after(async () => {
  await s?.stop();
});

function table(name: string): any {
  const entry = described.tables.find((t: any) => t.table === name);
  assert.ok(entry, `describe lists ${name}: ${JSON.stringify(described.tables.map((t: any) => t.table))}`);
  return entry;
}

async function approve(id: string): Promise<any> {
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  return s.agent.call('status', { change_id: id });
}

/** The writer's grant lines on one table, as MySQL prints them. */
async function writerGrantsOn(name: string): Promise<string[]> {
  return (await s.db.rows(`SHOW GRANTS FOR '${WRITER}'@'localhost'`)).map((r) => r[0]!).filter((g) => g.includes(` ON \`app\`.\`${name}\` TO `));
}

/** A table every action of which is refused for one reason, at init, in describe, at propose; and read still works. */
async function readOnlyEverywhere(name: string, reason: RegExp): Promise<void> {
  const entry = table(name);
  assert.equal(entry.supported, false, name);
  assert.deepEqual([entry.actions.update.possible, entry.actions.insert.possible, entry.actions.delete.possible], [false, false, false], name);
  assert.equal(entry.reasons.filter((r: string) => reason.test(r)).length, 1, `${name}: ${JSON.stringify(entry.reasons)}`);
  const report = reportOf(s.initOutput, name);
  assert.equal(report.status, 'nothing (it can read the table)', `${name}: ${JSON.stringify(report)}`);
  assert.match(report.text, reason, name);
  const said = await s.agent.refusal('propose', { table: name, reason: 'Change it.', operations: [{ key: { id: '1' }, set: { v: 'z' } }] });
  assert.match(said, new RegExp(`Table ${name.replace('.', '\\.')} is not supported`));
  assert.match(said, reason);
  const sql = `SELECT * FROM ${name}`;
  const read = await s.agent.call('read', { sql });
  assert.deepEqual(read.rows, await s.db.rows(sql), `${name} can be read`);
  const config = readConfig(s.dataDir).tables.find((t: any) => `${t.schema}.${t.name}` === name);
  assert.ok(config, `config.json records ${name}`);
  assert.deepEqual(config.actions, [], `${name}: nothing granted for changes`);
}

test('MY-S-01: MyISAM, MEMORY and ARCHIVE tables are read only, "it is stored by <engine>, which does not roll back"; the InnoDB table beside them is changed', async () => {
  for (const [name, engine] of READ_ONLY_ENGINES) {
    assert.equal(await s.db.value(`SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'app' AND TABLE_NAME = '${name.slice(4)}'`), engine);
    await readOnlyEverywhere(name, new RegExp(`it is stored by ${engine}, which does not roll back`));
    // The plan gives the words (8.2 MY-S-01, A20): the reason is exactly this sentence.
    assert.ok(table(name).reasons.includes(`it is stored by ${engine}, which does not roll back`), JSON.stringify(table(name).reasons));
    assert.equal(reportOf(s.initOutput, name).text, `Not supported: it is stored by ${engine}, which does not roll back`);
    // The writer may read such a table, never change it (plan 6.5).
    // Exactly plan 6.5's line for a table no action is possible on: SELECT and TRIGGER (step 3 of
    // the review: "at most one line, none of them writing" also passed with no grant at all).
    assert.deepEqual(await writerGrantsOn(name.slice(4)), [`GRANT SELECT, TRIGGER ON \`app\`.\`${name.slice(4)}\` TO \`${WRITER}\`@\`localhost\``], name);
  }
  assert.deepEqual(await rowArrays(s.db, 'app.my_isam'), [['1', 'a']]);
  const fine = await s.agent.call('propose', { table: 'app.fine', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'z' } }] });
  const status = await approve(fine.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
  assert.deepEqual(await rowArrays(s.db, 'app.fine'), [['1', 'z'], ['2', 'b']]);
});

test('MY-S-02: a partitioned InnoDB table is refused with the reason; it can be read', async () => {
  assert.equal(await s.db.value("SELECT CREATE_OPTIONS FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'app' AND TABLE_NAME = 'parted'"), 'partitioned');
  await readOnlyEverywhere('app.parted', /partitioned/);
});

// Eighth round (dispute R-7; M6-rulings.md Addendum 4, ruling R-7). Until fix round 4 a view given
// to init was listed as read only and could be read. The narrow read cannot bound what a view
// computes or which tables it shows, so on MySQL a view is not read at all: init refuses a view by
// name, with a sentence that says why, and grants nothing on it. What the case proved before stays
// and is asserted on the running installation: nothing is written through a view, and no account
// of Chopmark's holds a privilege on one. (round5-views.test.ts holds the rest of the ruling: a
// chosen table replaced by a view, at serve start and under a running serve.)
// Assumption A-R8-1: "refuses" is init ending with status 1 before it makes anything, as for a
// table of a system database (MY-S-13).
// Fails when: init takes a view (an updatable one, or one with an aggregate) as a chosen object, grants on it, or refuses it without saying that it is a view and why; or a view can be read or written through.
test('MY-S-03: a view and an updatable view given to init are refused by name, with the reason; nothing is granted on them; they are not read and nothing is written through them', async () => {
  assert.deepEqual(await s.db.rows("SELECT TABLE_NAME, IS_UPDATABLE FROM information_schema.VIEWS WHERE TABLE_SCHEMA = 'app' ORDER BY TABLE_NAME"), [['v_agg', 'NO'], ['v_fine', 'YES']]);
  for (const [i, tables] of [['app.v_fine'], ['app.v_agg'], ['app.fine', 'app.v_fine']].entries()) {
    const view = tables[tables.length - 1]!;
    const prefix = `viewprobe${i}`;
    const result = await runInit(s.projectDir, { dir: join(s.projectDir, `view-${i}`), tables, url: s.appUrl, args: ['--role-prefix', prefix], clientConfig: null });
    assert.equal(result.code, 1, `init took ${tables.join(',')}: ${result.stdout}${result.stderr}`);
    const said = unwrapped(result.stderr);
    assert.match(said, /^chopmark: /m);
    assert.ok(said.includes(view), `${view} is named: ${said}`);
    assert.match(said, /\bview\b/, `the refusal says that ${view} is a view: ${said}`);
    assert.match(said, /bound|comput|which tables|what (it|a view) (shows|reads)/i, `the refusal says why a view is not taken: ${said}`);
    assert.deepEqual(await s.db.rows(`SELECT user FROM mysql.user WHERE user LIKE '${prefix}%'`), [], `${view}: no account was made`);
  }
  // No account holds a privilege on either view (the owner's own *.* grant aside).
  assert.deepEqual(await s.db.rows("SELECT User, Table_name FROM mysql.tables_priv WHERE Db = 'app' AND Table_name IN ('v_fine', 'v_agg') UNION ALL SELECT User, Table_name FROM mysql.columns_priv WHERE Db = 'app' AND Table_name IN ('v_fine', 'v_agg')"), []);
  assert.deepEqual(await writerGrantsOn('v_fine'), []);
  // On the running installation a view is no table of Chopmark's: not described, not read, not written through.
  assert.ok(!described.tables.some((t: any) => /v_fine|v_agg/.test(t.table)), 'describe lists a view');
  for (const name of ['app.v_fine', 'app.v_agg']) {
    const answer = await s.agent.raw('read', { sql: `SELECT * FROM ${name}` });
    assert.ok(answer.isError, `a view was read: ${answer.text.slice(0, 200)}`);
  }
  const said = await s.agent.refusal('propose', { table: 'app.v_fine', reason: 'Through the view.', operations: [{ key: { id: '2' }, set: { v: 'y' } }] });
  assert.ok(said.length > 0);
  assert.equal((await rowsAsText(s.db, 'app.fine'))[1]!.v, 'b', 'nothing was written through the view');
});

test('MY-S-04: a table with no primary key, only a UNIQUE NOT NULL key, is refused; it can be read', async () => {
  const entry = table('app.uniq');
  assert.equal(entry.supported, false);
  assert.equal(entry.reasons.filter((r: string) => /primary key/.test(r)).length, 1, JSON.stringify(entry.reasons));
  assert.equal(reportOf(s.initOutput, 'app.uniq').status, 'nothing (it can read the table)');
  const said = await s.agent.refusal('propose', { table: 'app.uniq', reason: 'By the unique key.', operations: [{ key: { code: 'a' }, set: { v: 'y' } }] });
  assert.match(said, /primary key/);
  assert.deepEqual((await s.agent.call('read', { sql: 'SELECT code, v FROM app.uniq' })).rows, [['a', 'x']]);
  assert.deepEqual(await s.db.rows('SELECT code, v FROM app.uniq'), [['a', 'x']]);
});

test('MY-S-09: generated columns, STORED and VIRTUAL, are never asked; a change to their source shows the STORED one "changed by the database" and not the VIRTUAL one (H1), and apply stores what was shown', async () => {
  assert.deepEqual(
    await s.db.rows("SELECT COLUMN_NAME, EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'app' AND TABLE_NAME = 'gen' AND EXTRA LIKE '%GENERATED' ORDER BY ORDINAL_POSITION"),
    [['s', 'STORED GENERATED'], ['g', 'VIRTUAL GENERATED']],
  );
  const entry = table('app.gen');
  for (const name of ['s', 'g']) {
    const column = entry.columns.find((c: any) => c.name === name);
    assert.deepEqual([column.changeable, column.note], [false, 'generated by the database'], name);
  }
  for (const name of ['s', 'g']) {
    const said = await s.agent.refusal('propose', { table: 'app.gen', reason: 'Set it.', operations: [{ key: { id: '1' }, set: { [name]: '99' } }] });
    assert.match(said, new RegExp(`column "${name}" is generated by the database and cannot be set`));
  }
  const proposal = await s.agent.call('propose', { table: 'app.gen', reason: 'Change the source.', operations: [{ key: { id: '1' }, set: { x: '7' } }] });
  assert.deepEqual(
    proposal.rows[0].cells.map((c: any) => [c.column, c.kind, c.note, c.before, c.after]),
    [
      ['x', 'asked', 'stored as asked', '5', '7'],
      ['s', 'database', 'not asked: changed by the database', '10', '14'],
    ],
    // Tenth round (dispute D-5; ruling H1): row images hold no virtual generated column (MySQL computes
    // one on every read), so the cells are x and the STORED s; the VIRTUAL g is not shown.
  );
  assert.equal(proposal.counts.changed_by_database, 1);
  // The page or describe says g is computed by MySQL and not shown (H1).
  const tells = (text: string) => /comput/i.test(text) && /\b(not|never|no)\b[^.;]*\bshow|\bhidden\b|\bleft out\b/i.test(text);
  const page = decodeHtml((await s.browser.open(proposal.change_id)).html);
  const said = JSON.stringify(entry.columns.find((c: any) => c.name === 'g'));
  assert.ok(tells(said) || tells(page), `neither describe (${said}) nor the change's page says g is computed by MySQL and not shown`);
  const status = await approve(proposal.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
  // The row as stored, g read by the test itself (MySQL computes it).
  assert.deepEqual(await rowArrays(s.db, 'app.gen'), [['1', '7', '14', '8', 'n']]);
});

test('MY-S-10: defaults: a constant and CURRENT_TIMESTAMP(3) are filled in the preview and stored as shown; UUID(), (RAND()) and CURRENT_USER() must be given; a NOT NULL column with no default must be given', async () => {
  const columns = Object.fromEntries(table('app.defs').columns.map((c: any) => [c.name, c]));
  assert.match(columns.made.insert, /^left out, the database sets the time when the change is proposed/);
  for (const name of ['u', 'r', 'who']) assert.match(columns[name].insert, /^must be given: /, name);

  // A default that the preview may not run: the agent must give the column.
  for (const name of ['u', 'r', 'who']) {
    const given: Record<string, string> = { id: '9', must: 'm', u: 'given-u', r: '0.5', who: 'given-who' };
    delete given[name];
    const said = await s.agent.refusal('propose', { table: 'app.defs', reason: 'Leave one out.', operations: [{ insert: given }] });
    assert.match(said, new RegExp(`^Operation 1: column "${name}" cannot be left to the database: .*Give it a value\\.`), said);
  }
  const noDefault = await s.agent.refusal('propose', { table: 'app.defs', reason: 'Leave must out.', operations: [{ insert: { id: '9', u: 'given-u', r: '0.5', who: 'given-who' } }] });
  assert.match(noDefault, /column "must"|'must'/);
  assert.match(noDefault, /must be given|cannot be left to the database|doesn't have a default value|cannot be null/);
  assert.deepEqual(await s.db.rows('SELECT COUNT(*) FROM app.defs'), [['0']], 'nothing was written by a refused preview');

  const proposal = await s.agent.call('propose', { table: 'app.defs', reason: 'Add one.', operations: [{ insert: { id: '1', must: 'm', u: 'given-u', r: '0.5', who: 'given-who' } }] });
  const cells: Record<string, any> = Object.fromEntries(proposal.rows[0].cells.map((c: any) => [c.column, c]));
  assert.deepEqual([cells.state.kind, cells.state.filled, cells.state.after], ['database', 'default', 'new']);
  assert.deepEqual([cells.made.kind, cells.made.filled], ['database', 'time']);
  assert.match(cells.made.after, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}$/);
  // The preview's time, in UTC (plan 6.7).
  assert.ok(Math.abs(Date.parse(cells.made.after.replace(' ', 'T') + 'Z') - Date.now()) < 120_000, `made ${cells.made.after} is not near now in UTC`);
  assert.deepEqual([cells.opt.kind, cells.opt.filled, cells.opt.after], ['database', 'null', null]);
  assert.deepEqual([cells.r.kind, cells.r.after], ['asked-differs', '0.500000000000000000']);
  assert.deepEqual([cells.u.after, cells.who.after, cells.must.after], ['given-u', 'given-who', 'm']);
  const page = await s.browser.open(proposal.change_id);
  // Ruling R3 of the owner's decisions (21 December 2026) changed what stood here (the sentence of
  // the flag on made, "Not asked: the database set it when the change was proposed. Approving
  // stores this same text, not the time of approval."): a default MySQL fills is not a flagged
  // value. The page still says that the database set the time when the change was proposed, and
  // that approving stores that same text.
  const shown = decodeHtml(page.html.replace(/<(script|style)\b[\s\S]*?<\/\1>/g, '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ');
  assert.match(shown, /\bset\b[^.]*\bwhen the change was proposed\b/i, 'the page says the database set the time when the change was proposed');
  assert.match(shown, /\bstores? (?:this|that|the) same (?:text|time)\b/i, 'the page says approving stores that same text');
  const flagsPanel = /<section class="flags"[\s\S]*?<\/section>/.exec(page.html)?.[0] ?? '';
  assert.doesNotMatch(flagsPanel, /<span class="name">made<\/span>/, 'made, which MySQL fills, is not a flagged value');
  // Approved a moment later, the stored row is byte for byte the reviewed one.
  await new Promise((r) => setTimeout(r, 1500));
  const status = await approve(proposal.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
  const stored = (await rowsAsText(s.db, 'app.defs'))[0]!;
  assert.deepEqual(proposal.rows[0].cells.map((c: any) => c.column).sort(), Object.keys(stored).sort());
  for (const c of proposal.rows[0].cells) assert.equal(stored[c.column], c.after, `column ${c.column}`);
});

test('MY-S-13: a table in mysql, sys, performance_schema or information_schema cannot be given to init; nothing is made', async () => {
  for (const [i, name] of ['mysql.user', 'sys.sys_config', 'performance_schema.threads', 'information_schema.TABLES'].entries()) {
    const prefix = `sysprobe${i}`;
    const result = await runInit(s.projectDir, {
      dir: join(s.projectDir, `system-${i}`),
      tables: [name],
      url: s.appUrl,
      args: ['--role-prefix', prefix],
      clientConfig: null,
    });
    assert.equal(result.code, 1, `${name}: ${result.stdout}${result.stderr}`);
    const said = unwrapped(result.stderr);
    assert.match(said, /^chopmark: /m);
    assert.ok(said.includes(name), `${name} is named: ${said}`);
    assert.match(said, /system database|cannot be given/, name);
    assert.deepEqual(await s.db.rows(`SELECT user FROM mysql.user WHERE user LIKE '${prefix}%'`), [], `${name}: no account was made`);
  }
});

test('MY-S-14: a CHECK constraint is allowed; a value that violates it refuses the preview with the server\'s message; a NOT ENFORCED check has no effect', async () => {
  const entry = table('app.checked');
  assert.deepEqual([entry.supported, entry.actions.update.possible, entry.actions.insert.possible], [true, true, true]);
  const said = await s.agent.refusal('propose', { table: 'app.checked', reason: 'Below zero.', operations: [{ key: { id: '1' }, set: { n: '-1' } }] });
  assert.match(said, /^The database refused the change in the preview: Check constraint 'n_pos' is violated\./);
  assert.ok(!changeFiles(s.dataDir).some((c) => c.table.name === 'checked'), 'nothing was proposed');
  const proposal = await s.agent.call('propose', { table: 'app.checked', reason: 'Below zero, not enforced.', operations: [{ key: { id: '1' }, set: { m: '-1' } }] });
  assert.deepEqual(proposal.rows[0].cells.map((c: any) => [c.column, c.before, c.after, c.kind]), [['m', '1', '-1', 'asked']]);
  const status = await approve(proposal.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
  assert.deepEqual(await rowArrays(s.db, 'app.checked'), [['1', '1', '-1']]);
});
