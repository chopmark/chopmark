// Twin of ../inserts.test.ts on MySQL (engines plan 8.2 (a): "AUTO_INCREMENT instead of
// sequences; no domains"), with MY-S-10, MY-S-11 and the insert part of MY-S-07 (plan 6.2
// rows 9, 10, 11, 14, 15). The previewed row is the row stored: apply runs no default again,
// but inserts every column that is not generated with the reviewed text, the AUTO_INCREMENT
// number and the preview's time included, and compares every cell after. Which defaults may
// run in a preview (a constant, CURRENT_TIMESTAMP at any precision, AUTO_INCREMENT; nothing
// else), what the agent may give, keys out of reach, the order of rows, and the hourly limit
// on numbers a preview takes.
//
// Bugs these catch: an apply that lets MySQL fill a column again (a later time, the next
// number), so the stored row is not the reviewed one; UUID(), RAND() or CURRENT_USER() run in
// a preview, handing the agent server state; an agent-given AUTO_INCREMENT value; numbers
// burned past the hourly limit; a key to a table not given that leaks whether a row exists
// there; a foreign key error that only shows at COMMIT; rows inserted out of the given order;
// a counter moved back that makes Chopmark hand out a number twice.
//
// Assumptions: A9, A12, A13, A16, A24, A28 (ASSUMPTIONS.md); A-F6, A-F7.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { decodeHtml } from '../helpers/chopmark.ts';
import { historyMark, markers, openTransactions, rowsAsText, statementsSince } from './helpers/inspect.ts';
import { approve, changeFiles, PASSPHRASE, restartServe, startMysqlScenario, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE notes (
  id INT AUTO_INCREMENT PRIMARY KEY,
  body VARCHAR(200) NOT NULL,
  code CHAR(4),
  amount DECIMAL(10,2) DEFAULT 1.50,
  state VARCHAR(10) DEFAULT 'new',
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  body_length INT GENERATED ALWAYS AS (CHAR_LENGTH(body)) STORED
) ENGINE=InnoDB;
CREATE TABLE things (id BIGINT AUTO_INCREMENT PRIMARY KEY, label VARCHAR(20)) ENGINE=InnoDB;
CREATE TABLE plain (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO plain VALUES (1, 'a');
CREATE TABLE secrets (code VARCHAR(20) PRIMARY KEY) ENGINE=InnoDB;
INSERT INTO secrets VALUES ('known');
CREATE TABLE links (
  id INT PRIMARY KEY, secret_code VARCHAR(20), plain_id INT, note VARCHAR(20),
  CONSTRAINT links_secret_code_fkey FOREIGN KEY (secret_code) REFERENCES secrets (code),
  CONSTRAINT links_plain_id_fkey FOREIGN KEY (plain_id) REFERENCES plain (id)
) ENGINE=InnoDB;
CREATE TABLE links_default (
  id INT PRIMARY KEY, secret_code VARCHAR(20) DEFAULT 'known',
  CONSTRAINT links_default_secret_code_fkey FOREIGN KEY (secret_code) REFERENCES secrets (code)
) ENGINE=InnoDB;
CREATE TABLE tree (id INT PRIMARY KEY, up INT, v VARCHAR(20), CONSTRAINT tree_up_fkey FOREIGN KEY (up) REFERENCES tree (id)) ENGINE=InnoDB;
INSERT INTO tree VALUES (1, NULL, 'root');
CREATE TABLE counted (id INT AUTO_INCREMENT PRIMARY KEY, v VARCHAR(10) NOT NULL) ENGINE=InnoDB;
CREATE TABLE ordered (id INT AUTO_INCREMENT PRIMARY KEY, v VARCHAR(10) NOT NULL) ENGINE=InnoDB;
INSERT INTO ordered (v) VALUES ('first');
CREATE TABLE dflt (
  id INT PRIMARY KEY,
  c_req VARCHAR(10) NOT NULL,
  c_uuid VARCHAR(36) DEFAULT (UUID()),
  c_rand DECIMAL(20,18) DEFAULT (RAND()),
  c_user VARCHAR(300) DEFAULT (CURRENT_USER()),
  c_ts DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
  c_const VARCHAR(10) DEFAULT 'fixed'
) ENGINE=InnoDB;
`;

const TABLES = ['app.notes', 'app.things', 'app.plain', 'app.links', 'app.links_default', 'app.tree', 'app.counted', 'app.ordered', 'app.dflt'];

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: TABLES });
  // information_schema.TABLES.AUTO_INCREMENT is cached for up to a day unless this is 0 (plan 6.2 row 15).
  await s.db.exec('SET SESSION information_schema_stats_expiry = 0');
});

after(async () => {
  await s?.stop();
});

/** The pane of the page, which must be there. */
function pane(html: string): string {
  const at = html.indexOf('<section class="detail-pane"');
  assert.ok(at >= 0, 'no detail pane');
  return html.slice(at);
}

/**
 * The table's AUTO_INCREMENT counter now: the number MySQL hands out next. For a table no row
 * was ever inserted into, information_schema gives NULL, and MySQL's first number is 1
 * (dispute D5; checked on 26.10).
 */
async function counter(table: string): Promise<number> {
  const value = await s.db.value(`SELECT AUTO_INCREMENT FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'app' AND TABLE_NAME = '${table}'`);
  return value === null ? 1 : Number(value);
}

test('insert: the previewed row is the row stored, sequence number, defaults and the preview time included', async () => {
  const proposal = await s.agent.call('propose', {
    table: 'app.notes',
    reason: 'Add a note.',
    operations: [{ insert: { body: 'hello', code: 'ab', amount: '2.005' } }],
  });
  assert.equal(proposal.action, 'insert');
  assert.match(proposal.message, /AUTO_INCREMENT/);
  assert.equal(proposal.rows.length, 1);
  const cells: Record<string, any> = Object.fromEntries(proposal.rows[0].cells.map((c: any) => [c.column, c]));
  assert.deepEqual(Object.keys(cells).sort(), ['amount', 'body', 'body_length', 'code', 'created_at', 'id', 'state']);
  assert.ok(!('before' in cells.body), 'a new row has no before');
  assert.equal(cells.body.kind, 'asked');
  assert.equal(cells.amount.kind, 'asked-differs');
  assert.equal(cells.amount.after, '2.01');
  assert.equal(cells.code.after, 'ab', 'MySQL keeps no CHAR padding in its text');
  assert.equal(cells.id.kind, 'database');
  assert.equal(cells.id.filled, 'sequence');
  assert.match(cells.id.after, /^[1-9]\d*$/);
  assert.equal(cells.created_at.filled, 'time');
  assert.match(cells.created_at.after, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{6}$/);
  assert.equal(cells.state.filled, 'default');
  assert.equal(cells.state.after, 'new');
  assert.equal(cells.body_length.filled, 'generated');
  assert.equal(cells.body_length.after, '5');
  // Nothing was written by the preview, though the counter moved on.
  assert.deepEqual(await rowsAsText(s.db, 'app.notes'), []);
  assert.ok((await counter('notes')) > Number(cells.id.after), 'the preview took its number');
  const page = await s.browser.open(proposal.change_id);
  assert.match(page.html, /<h2 class="d-title" id="dTitle" tabindex="-1" data-action="insert">Insert 1 row into <span class="mono"><span class="name">app\.<wbr>notes<\/span><\/span><\/h2><p class="d-sub">Adds 1 new row\. Nothing else changes\.<\/p>/);
  assert.match(pane(page.html), /<tr class="r-ins" id="row-0">/);
  assert.doesNotMatch(pane(page.html), /class="del"|dv-old|lv-old/);
  assert.match((await s.browser.open(proposal.change_id, '?decide=approve')).html, /<button type="submit" class="btn lg primary">Write 1 row <kbd aria-hidden="true">↵<\/kbd><\/button>/);
  // Approved a second later, the stored row is byte for byte the reviewed one: the number, the time.
  await new Promise((r) => setTimeout(r, 1100));
  const status = await approve(s, proposal.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
  const stored = await rowsAsText(s.db, 'app.notes');
  assert.equal(stored.length, 1);
  // Every column of the stored row is compared: the new row's cells are all of them.
  assert.deepEqual(proposal.rows[0].cells.map((c: any) => c.column).sort(), Object.keys(stored[0]!).sort());
  for (const c of proposal.rows[0].cells) assert.equal(stored[0]![c.column], c.after, `column ${c.column}`);
});

test('insert: the agent cannot give a serial or an identity column; left out, the database fills it', async () => {
  const before = await counter('notes');
  for (const id of ['999', '0']) {
    const said = await s.agent.refusal('propose', { table: 'app.notes', reason: 'Pick an id.', operations: [{ insert: { id, body: 'x' } }] });
    assert.match(said, /^Operation 1: column "id" cannot be given: .*AUTO_INCREMENT/, `id ${id}: ${said}`);
  }
  assert.equal(await counter('notes'), before, 'a refusal before the preview takes no number');
  const proposal = await s.agent.call('propose', { table: 'app.things', reason: 'Add two.', operations: [{ insert: { label: 'one' } }, { insert: { label: 'two' } }] });
  const keys = proposal.rows.map((r: any) => r.key.id);
  assert.equal(keys.length, 2);
  assert.equal(Number(keys[1]), Number(keys[0]) + 1, `MySQL gave consecutive numbers in the order given: ${keys}`);
  const status = await approve(s, proposal.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
  assert.deepEqual(
    (await rowsAsText(s.db, 'app.things')).map((r) => [r.id, r.label]),
    [
      [keys[0], 'one'],
      [keys[1], 'two'],
    ],
  );
});

test('insert: a column of a key to a table the agent was not given must be null; one with a default must be given as null (A4)', async () => {
  const said = await s.agent.refusal('propose', { table: 'app.links', reason: 'Probe.', operations: [{ insert: { id: '1', secret_code: 'known' } }] });
  assert.match(said, /Operation 1: column "secret_code" must be null in an inserted row: it is part of the foreign key "links_secret_code_fkey", which points to app\.secrets, a table the agent was not given/);
  assert.doesNotMatch(said, /foreign key constraint fails|violates|1452/);
  const left = await s.agent.refusal('propose', { table: 'app.links_default', reason: 'Probe.', operations: [{ insert: { id: '1' } }] });
  assert.match(left, /column "secret_code" must be given as null: it is part of the foreign key "links_default_secret_code_fkey"/);
  const ok = await s.agent.call('propose', { table: 'app.links', reason: 'A link to a chosen row.', operations: [{ insert: { id: '1', secret_code: null, plain_id: '1', note: 'x' } }] });
  assert.equal((await approve(s, ok.change_id)).status, 'applied');
  assert.deepEqual(await rowsAsText(s.db, 'app.links'), [{ id: '1', secret_code: null, plain_id: '1', note: 'x' }]);
  const described = await s.agent.call('describe', {});
  const links = described.tables.find((t: any) => t.table === 'app.links');
  assert.match(links.columns.find((c: any) => c.name === 'secret_code').insert, /must be null in an inserted row/);
  assert.equal(links.actions.insert.possible, true);
});

test('MY-S-07: a key to a chosen table is checked in the preview, at the INSERT itself, not at COMMIT (InnoDB defers no check)', async () => {
  const mark = await historyMark(s.db);
  const missing = await s.agent.refusal('propose', { table: 'app.links', reason: 'A missing parent.', operations: [{ insert: { id: '2', plain_id: '77' } }] });
  assert.match(
    missing,
    /^The database refused the change in the preview: Cannot add or update a child row: a foreign key constraint fails \(`app`\.`links`, CONSTRAINT `links_plain_id_fkey` FOREIGN KEY \(`plain_id`\) REFERENCES `plain` \(`id`\)\)/,
  );
  // What reached the server: the preview's own INSERT failed with 1452, and that connection sent no COMMIT.
  const statements = await statementsSince(s.db, mark, [s.db]);
  const failing = statements.filter((st) => st.errno === '1452');
  assert.equal(failing.length, 1, JSON.stringify(statements.map((st) => [st.thread, st.sql, st.errno])));
  assert.match(failing[0]!.sql!, /^INSERT\s+INTO\s+`?app`?\.`?links`?/i);
  assert.deepEqual(
    statements.filter((st) => st.thread === failing[0]!.thread && /^\s*COMMIT\b/i.test(st.sql!)),
    [],
    'the preview never commits',
  );
  assert.deepEqual(await rowsAsText(s.db, 'app.links'), [{ id: '1', secret_code: null, plain_id: '1', note: 'x' }]);
});

test('insert: a parent and its child in one change are inserted in the order given', async () => {
  const proposal = await s.agent.call('propose', {
    table: 'app.tree',
    reason: 'Add a branch.',
    operations: [{ insert: { id: '2', up: '1', v: 'branch' } }, { insert: { id: '3', up: '2', v: 'leaf' } }],
  });
  assert.deepEqual(
    proposal.rows.map((r: any) => r.key.id),
    ['2', '3'],
  );
  assert.equal((await approve(s, proposal.change_id)).status, 'applied');
  assert.deepEqual(
    (await rowsAsText(s.db, 'app.tree')).map((r) => [r.id, r.up, r.v]),
    [
      ['1', null, 'root'],
      ['2', '1', 'branch'],
      ['3', '2', 'leaf'],
    ],
  );
});

test('insert: a row with a reviewed key inserted by another session before the apply makes the change stale', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.plain', reason: 'Add one.', operations: [{ insert: { id: '50', v: 'mine' } }] });
  await s.db.exec("INSERT INTO app.plain VALUES (50, 'theirs')");
  const status = await approve(s, proposal.change_id);
  assert.equal(status.status, 'stale');
  assert.match(status.status_reason, /A row with primary key \["50"\] exists already/);
  assert.equal((await rowsAsText(s.db, 'app.plain')).find((r) => r.id === '50')!.v, 'theirs');
  assert.deepEqual(await markers(s.db, proposal.change_id), []);
});

test('insert (MySQL): an AUTO_INCREMENT counter moved back behind a reviewed number is not stale: the reviewed number is stored, and the counter moves past it (plan 6.2 row 15)', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.notes', reason: 'Add a note.', operations: [{ insert: { body: 'later' } }] });
  const id = Number(proposal.rows[0].key.id);
  await s.db.exec('ALTER TABLE app.notes AUTO_INCREMENT = 1');
  assert.ok((await counter('notes')) <= id, 'the counter stands behind the reviewed number');
  const status = await approve(s, proposal.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
  assert.equal((await rowsAsText(s.db, 'app.notes')).find((r) => r.id === String(id))!.body, 'later');
  // MySQL moved the counter past the number Chopmark wrote, so it will not hand it out again.
  await s.db.exec("INSERT INTO app.notes (body) VALUES ('the application')");
  assert.equal(await s.db.value('SELECT LAST_INSERT_ID()'), String(id + 1));
});

test('insert: the record keeps the action, and an inserted row has no before image', () => {
  const record = changeFiles(s.dataDir).find((c) => c.action === 'insert' && c.table.name === 'notes' && c.status === 'applied');
  assert.ok(record);
  assert.equal(record.engine, 'mysql');
  assert.ok(!('before' in record.rows[0]), 'no before image');
  assert.equal(record.rows[0].filled.created_at, 'time');
  assert.equal(record.rows[0].filled.id, 'sequence');
  assert.ok('insert' in record.operations[0]);
});

test('insert: one action per change; a mix is refused before anything runs', async () => {
  const said = await s.agent.refusal('propose', {
    table: 'app.plain',
    reason: 'Mixed.',
    operations: [{ key: { id: '1' }, set: { v: 'b' } }, { insert: { id: '60', v: 'x' } }],
  });
  assert.equal(said, 'Every operation of one change must be the same action: operation 1 is an update and operation 2 is an insert. Propose them as separate changes.');
  const both = await s.agent.refusal('propose', { table: 'app.plain', reason: 'Both.', operations: [{ insert: { id: '61' }, delete: { id: '1' } }] });
  assert.match(both, /Operation 1 mixes the forms of an update, an insert and a delete/);
});

test('update (R3): a column the database changes (a generated one) is not a flagged value: its cell shows the change as the database\'s, it is not listed with the flagged values, and one plain line names it, says the database sets it and that the agent did not ask for it (fix round 1, audit E2; ruling R3 of 21 December 2026)', async () => {
  await s.db.exec("INSERT INTO app.notes (id, body) VALUES (900, 'abc')");
  const proposal = await s.agent.call('propose', { table: 'app.notes', reason: 'A longer body.', operations: [{ key: { id: '900' }, set: { body: 'abcdefgh' } }] });
  const page = await s.browser.open(proposal.change_id);
  // Ruling R3 of the owner's decisions (21 December 2026) changed what stood here (the cell
  // flagged, and a flag "Changed by the database. Not asked: changed by the database." listed
  // with the flagged values): a column MySQL sets itself is not a flagged value. Its cell still
  // shows the change, marked as the database's, never as an ordinary one (audit E2).
  // body_length is the seventh column; it goes from 3 to 8, which nobody asked for.
  const td = /<td class="(c-chg[^"]*)" data-col="body_length" data-kind="database" id="c-0-6" tabindex="-1">([\s\S]*?)<\/td>/.exec(page.html);
  assert.ok(td, 'the cell is marked as changed by the database');
  assert.doesNotMatch(td[1]!, /\bflag\b/, 'the cell is not flagged');
  assert.match(td[2]!, /<code data-text="" class="b">3<\/code>[\s\S]*<code data-text="" class="a">8<\/code>/);
  assert.doesNotMatch(page.html, /<div class="flag-row" data-flag="database">/, 'not listed with the flagged values');
  const flags = /<section class="flags"[\s\S]*?<\/section>/.exec(page.html)?.[0] ?? '';
  assert.doesNotMatch(flags, /<span class="name">body_length<\/span>/, 'body_length is not among the flagged values');
  const text = decodeHtml(page.html.replace(/<(script|style)\b[\s\S]*?<\/\1>/g, '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ');
  const line = text.split(/(?<=[.!?])\s+/).find((x) => /\bbody_length\b/.test(x) && /\b(?:MySQL|the database)\b[^.]*\b(?:sets?|computes?|changes?)\b/i.test(x) && /\bagent\b/i.test(x) && /\bnot\b[^.]{0,30}\bask|\bask\w*\b[^.]{0,30}\bnot\b/i.test(x));
  assert.ok(line, 'one plain line names body_length, says the database sets it and that the agent did not ask for it');
  assert.match(page.html, /<dt>Changed by the database<\/dt><dd>1<\/dd>/);
  const header = /<th scope="col"[^>]*data-col="body_length"[^>]*>/.exec(page.html)?.[0];
  assert.ok(header && !/\bqc\b/.test(header), header);
  assert.equal((await s.agent.call('status', { change_id: proposal.change_id })).status, 'pending');
  assert.equal((await s.browser.decide(proposal.change_id, 'reject', PASSPHRASE)).status, 303);
});

test('MY-S-10: which defaults run in an insert\'s preview: a constant and CURRENT_TIMESTAMP(3) do, and the time is stored as shown; UUID(), (RAND()), CURRENT_USER() and a NOT NULL column without a default must be given', async () => {
  const given = { id: '1', c_req: 'r', c_uuid: '00000000-0000-0000-0000-000000000001', c_rand: '0.5', c_user: 'someone@somewhere' };
  const described = (await s.agent.call('describe', {})).tables.find((t: any) => t.table === 'app.dflt');
  const note = (name: string) => described.columns.find((c: any) => c.name === name).insert;
  for (const column of ['c_uuid', 'c_rand', 'c_user']) assert.match(note(column), /^must be given: /, column);
  assert.match(note('c_ts'), /^left out, the database sets the time when the change is proposed/);
  // Each expression default that would hand the agent server state or chance must be given.
  const expressions = ['c_uuid', 'c_rand', 'c_user'];
  assert.equal(expressions.length, 3);
  for (const column of expressions) {
    const operation = Object.fromEntries(Object.entries(given).filter(([k]) => k !== column));
    const said = await s.agent.refusal('propose', { table: 'app.dflt', reason: 'Add.', operations: [{ insert: operation }] });
    assert.match(said, new RegExp(`column "${column}" cannot be left to the database`), said);
  }
  const noDefault = await s.agent.refusal('propose', { table: 'app.dflt', reason: 'Add.', operations: [{ insert: { id: '1', c_uuid: given.c_uuid, c_rand: given.c_rand, c_user: given.c_user } }] });
  assert.match(noDefault, /column "c_req" must be given|Field 'c_req' doesn't have a default value/);
  assert.deepEqual(await rowsAsText(s.db, 'app.dflt'), []);

  const proposal = await s.agent.call('propose', { table: 'app.dflt', reason: 'Add.', operations: [{ insert: given }] });
  const cells: Record<string, any> = Object.fromEntries(proposal.rows[0].cells.map((c: any) => [c.column, c]));
  assert.deepEqual([cells.c_const.kind, cells.c_const.filled, cells.c_const.after], ['database', 'default', 'fixed']);
  assert.deepEqual([cells.c_ts.kind, cells.c_ts.filled], ['database', 'time']);
  assert.match(cells.c_ts.note, /set by the database when the change was proposed/);
  assert.match(cells.c_ts.after, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}$/);
  const drift = Math.abs(Date.parse(cells.c_ts.after.replace(' ', 'T') + 'Z') - Date.now());
  assert.ok(drift < 60_000, `the preview's time ${cells.c_ts.after} is UTC now (${drift} ms off)`);
  assert.deepEqual([cells.c_rand.kind, cells.c_rand.after], ['asked-differs', '0.500000000000000000']);
  assert.equal(cells.c_user.after, 'someone@somewhere');
  await new Promise((r) => setTimeout(r, 1100));
  assert.equal((await approve(s, proposal.change_id)).status, 'applied');
  const stored = (await rowsAsText(s.db, 'app.dflt'))[0]!;
  assert.deepEqual(proposal.rows[0].cells.map((c: any) => c.column).sort(), Object.keys(stored).sort());
  for (const c of proposal.rows[0].cells) assert.equal(stored[c.column], c.after, `column ${c.column}: the stored text is the reviewed text, the preview's time included`);
});

test('MY-S-11: a multi-row insert keeps the order given, and each row\'s key is the number MySQL gave it', async () => {
  const proposal = await s.agent.call('propose', {
    table: 'app.ordered',
    reason: 'Add three.',
    operations: [{ insert: { v: 'x' } }, { insert: { v: 'y' } }, { insert: { v: 'z' } }],
  });
  const keys = proposal.rows.map((r: any) => Number(r.key.id));
  assert.equal(keys.length, 3);
  assert.ok(keys[0] >= 2, `the first number follows the row already there: ${keys}`);
  assert.deepEqual(keys, [keys[0], keys[0] + 1, keys[0] + 2]);
  assert.deepEqual(
    proposal.rows.map((r: any) => r.cells.find((c: any) => c.column === 'v').after),
    ['x', 'y', 'z'],
  );
  assert.equal((await approve(s, proposal.change_id)).status, 'applied');
  assert.deepEqual(
    (await rowsAsText(s.db, 'app.ordered')).map((r) => [r.id, r.v]),
    [
      ['1', 'first'],
      [String(keys[0]), 'x'],
      [String(keys[0] + 1), 'y'],
      [String(keys[0] + 2), 'z'],
    ],
  );
});

test('MY-S-11: insert previews take at most maxSequenceValuesPerHour AUTO_INCREMENT numbers; the numbers really are taken, and past the limit the preview is refused and takes none', async () => {
  await restartServe(s, { CHOPMARK_LIMIT_MAX_SEQUENCE_VALUES_PER_HOUR: '3' });
  try {
    const start = await counter('counted');
    assert.equal(start, 1, 'app.counted has never had a row');
    const two = await s.agent.call('propose', { table: 'app.counted', reason: 'Add two.', operations: [{ insert: { v: 'a' } }, { insert: { v: 'b' } }] });
    assert.match(two.message, /AUTO_INCREMENT/);
    assert.match(two.message, /numbers/);
    assert.deepEqual(
      two.rows.map((r: any) => Number(r.key.id)),
      [start, start + 1],
    );
    assert.equal(await counter('counted'), start + 2, 'the rolled-back preview burned its two numbers');
    const one = await s.agent.call('propose', { table: 'app.counted', reason: 'Add one.', operations: [{ insert: { v: 'c' } }] });
    assert.equal(one.status, 'pending');
    const past = await s.agent.refusal('propose', { table: 'app.counted', reason: 'Add one more.', operations: [{ insert: { v: 'd' } }] });
    assert.match(past, /^Insert previews have taken 3 numbers .*in the last hour, and this one would take 1 more, past the limit of 3 \(maxSequenceValuesPerHour\)/);
    assert.match(past, /Nothing was proposed\.$/);
    assert.equal(await counter('counted'), start + 3, 'the refused preview took no number');
    assert.deepEqual(await rowsAsText(s.db, 'app.counted'), []);
    // The writer's connections left nothing open.
    assert.deepEqual(await openTransactions(s.db, WRITER), []);
  } finally {
    await restartServe(s, {});
  }
});
