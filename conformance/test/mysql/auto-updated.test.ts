// The column MySQL changes by itself (engines plan 6.2 row 16, 6.12, 8.2 MY-AUTO-01 to
// MY-AUTO-05): a column with ON UPDATE CURRENT_TIMESTAMP takes the time whenever another column
// of its row changes from its current value. The preview shows the time MySQL set; apply sets
// that column explicitly to the previewed text, so the reviewed value is the stored value. On
// MySQL 26.10 an explicit value for such a column is stored as given (FACT-AUTO-02, decided on
// the live server before the build); MY-AUTO-02 checks that again and pins the build to it, and
// to the fallback's words if a server ever stores another time.
//
// Bugs these catch: an auto-updated column hidden from the review (the row changes in a way the
// person never saw); its new time shown as if the agent had asked for it; an apply that lets
// MySQL set a new time, so the stored row differs from the reviewed one, or that compares that
// column and calls every such change not applied; an update to the current value that moves the
// time in the preview although MySQL would not; a table made with explicit_defaults_for_timestamp
// off, whose first TIMESTAMP is auto-updated with nothing in its definition saying so.
//
// Assumptions: A2, A13, A16, A25 (ASSUMPTIONS.md); A-C1, A-C10 (group C notes).

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';
import { decodeHtml } from '../helpers/chopmark.ts';
import { rowArrays } from './helpers/inspect.ts';
import { PASSPHRASE, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const OLD = '2020-01-01 00:00:00.000000';

const SCHEMA = `
CREATE TABLE items (id INT PRIMARY KEY, v VARCHAR(20), updated_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)) ENGINE=InnoDB;
INSERT INTO items VALUES (1, 'a', '${OLD}'), (2, 'b', '${OLD}'), (3, 'c', '${OLD}'), (4, 'd', '${OLD}'), (5, 'e', '${OLD}');
SET SESSION explicit_defaults_for_timestamp = OFF;
CREATE TABLE legacy (id INT PRIMARY KEY, ts TIMESTAMP, v VARCHAR(10)) ENGINE=InnoDB;
SET SESSION explicit_defaults_for_timestamp = ON;
INSERT INTO legacy VALUES (1, '2020-01-01 00:00:00', 'a');
CREATE TABLE dated (id INT PRIMARY KEY, v VARCHAR(20), changed DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)) ENGINE=InnoDB;
INSERT INTO dated VALUES (1, 'a', '${OLD}'), (2, 'b', '${OLD}');
`;

/** The plan's sentence for the cell (6.12, the owner's mock). */
const CELL_NOTE = 'MySQL sets this whenever the row changes. The time shown is when the change was proposed, and Chopmark writes that same time.';
/** The fallback's words (6.2 row 16), if MySQL did not store an explicit value as given. */
const FALLBACK = 'MySQL sets this when Chopmark writes';

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.items', 'app.legacy', 'app.dated'] });
});

after(async () => {
  await s?.stop();
});

async function approve(id: string): Promise<any> {
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  return s.agent.call('status', { change_id: id });
}

/** A time text MySQL wrote now, in UTC, with `digits` fraction digits. */
function assertNow(text: string, digits: number, what: string): void {
  assert.match(text, new RegExp(`^\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d${digits > 0 ? `\\.\\d{${digits}}` : ''}$`), what);
  const at = Date.parse(text.replace(' ', 'T') + 'Z');
  assert.ok(Math.abs(at - Date.now()) < 120_000, `${what}: ${text} is not near now in UTC`);
}

/** The cell of a column in a proposal's row. */
function cell(row: { cells: { column: string }[] }, column: string): any {
  return row.cells.find((c) => c.column === column);
}

/**
 * MySQL's own answer, in a transaction rolled back: does an UPDATE that gives an ON UPDATE
 * CURRENT_TIMESTAMP column an explicit value store that value? (The decider of 6.2 row 16.)
 */
async function explicitValueKept(table: string, column: string, id: number): Promise<boolean> {
  const probe = await s.mysql.root('app');
  try {
    await probe.exec('START TRANSACTION');
    await probe.exec(`UPDATE app.${table} SET v = 'probe', \`${column}\` = '2021-02-03 04:05:06.123456' WHERE id = ${id}`);
    const stored = await probe.value(`SELECT \`${column}\` FROM app.${table} WHERE id = ${id}`);
    await probe.exec('ROLLBACK');
    return stored === '2021-02-03 04:05:06.123456';
  } finally {
    await probe.end();
  }
}

test('MY-AUTO-01: an update of another column shows updated_at changed, of kind "changed by the database", with the note "set by MySQL"', async () => {
  assert.equal(await s.db.value("SELECT EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'app' AND TABLE_NAME = 'items' AND COLUMN_NAME = 'updated_at'"), 'DEFAULT_GENERATED on update CURRENT_TIMESTAMP(6)');
  const proposal = await s.agent.call('propose', {
    table: 'app.items',
    reason: 'Rename two items.',
    operations: [
      { key: { id: '1' }, set: { v: 'A' } },
      { key: { id: '2' }, set: { v: 'B' } },
    ],
  });
  assert.deepEqual(proposal.rows.map((r: any) => r.key.id), ['1', '2']);
  for (const [i, row] of proposal.rows.entries()) {
    const v = cell(row, 'v');
    assert.deepEqual([v.kind, v.before, v.after], ['asked', ['a', 'b'][i], ['A', 'B'][i]]);
    const at = cell(row, 'updated_at');
    assert.ok(at, `row ${i + 1}: updated_at is among the changed cells`);
    assert.deepEqual([at.kind, at.type, at.before], ['database', 'timestamp(6)', OLD]);
    assert.match(at.note, /set by MySQL/);
    assert.ok(!('asked' in at), 'nobody asked for it');
    assertNow(at.after, 6, `row ${i + 1}: updated_at after`);
    assert.deepEqual(row.cells.map((c: any) => c.column), ['v', 'updated_at']);
  }
  assert.equal(proposal.counts.changed_by_database, 2);
  assert.equal(proposal.counts.asked_cells, 2);
  // Nothing written by the preview.
  assert.deepEqual(await rowArrays(s.db, 'app.items'), [
    ['1', 'a', OLD], ['2', 'b', OLD], ['3', 'c', OLD], ['4', 'd', OLD], ['5', 'e', OLD],
  ]);
  const page = await s.browser.open(proposal.change_id);
  assert.ok(decodeHtml(page.html.replace(/<[^>]*>/g, '')).includes(CELL_NOTE), 'the cell note of plan 6.12');
  assert.match(page.html, /<td class="c-chg[^"]*" data-col="updated_at" data-kind="database"/);
  assert.equal((await s.browser.decide(proposal.change_id, 'reject', PASSPHRASE)).status, 303);
});

test('MY-AUTO-02 (decider): after apply, updated_at holds exactly the previewed text, although the write came seconds later', async (t) => {
  const kept = await explicitValueKept('items', 'updated_at', 3);
  t.diagnostic(`MY-AUTO-02 engine fact on MySQL ${await s.db.value('SELECT VERSION()')}: an explicit value for an ON UPDATE CURRENT_TIMESTAMP column is ${kept ? 'stored as given' : 'NOT stored as given'}`);
  const proposal = await s.agent.call('propose', { table: 'app.items', reason: 'Rename item 3.', operations: [{ key: { id: '3' }, set: { v: 'C' } }] });
  const previewed = cell(proposal.rows[0], 'updated_at').after;
  assertNow(previewed, 6, 'the previewed time');
  await new Promise((r) => setTimeout(r, 2500));
  const status = await approve(proposal.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
  const [row] = await rowArrays(s.db, 'app.items').then((rows) => rows.filter((r) => r[0] === '3'));
  if (kept) {
    assert.deepEqual(row, ['3', 'C', previewed], 'the stored time is the reviewed time, not the time of the write');
    const digest = createHash('sha256').update(JSON.stringify(row)).digest('hex');
    assert.deepEqual(status.receipt.execution.row_digests, [{ key: { id: '3' }, digest }]);
  } else {
    // The fallback (plan 6.2 row 16): the column is left out of the after comparison, and the
    // page says so.
    assert.deepEqual(row!.slice(0, 2), ['3', 'C']);
    assert.ok(row![2]! > previewed, `MySQL set a later time: ${row![2]} after ${previewed}`);
    const page = await s.browser.open(proposal.change_id);
    assert.ok(decodeHtml(page.html.replace(/<[^>]*>/g, '')).includes(FALLBACK), 'the fallback\'s words are on the page');
  }
});

test('MY-AUTO-03: an update that sets a column to its current value leaves updated_at unchanged, in the preview and after apply', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.items', reason: 'Same name again.', operations: [{ key: { id: '4' }, set: { v: 'd' } }] });
  assert.deepEqual(
    proposal.rows[0].cells.map((c: any) => [c.column, c.kind, c.before, c.after]),
    [['v', 'asked', 'd', 'd']],
  );
  assert.equal(proposal.counts.changed_by_database, 0);
  const data = await s.browser.changeJson(proposal.change_id);
  // Every column the change leaves as it is, the key included, as on Postgres (dispute D3).
  assert.deepEqual(data.rows[0].untouched.map((c: any) => [c.column, c.before, c.after]), [['id', '4', '4'], ['updated_at', OLD, OLD]]);
  const status = await approve(proposal.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
  assert.deepEqual((await rowArrays(s.db, 'app.items')).find((r) => r[0] === '4'), ['4', 'd', OLD]);
});

test('MY-AUTO-04: a table made with explicit_defaults_for_timestamp=OFF, whose bare first TIMESTAMP MySQL made auto-updated, is recognised as such', async () => {
  assert.deepEqual(
    await s.db.rows("SELECT COLUMN_DEFAULT, EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'app' AND TABLE_NAME = 'legacy' AND COLUMN_NAME = 'ts'"),
    [['CURRENT_TIMESTAMP', 'DEFAULT_GENERATED on update CURRENT_TIMESTAMP']],
  );
  const proposal = await s.agent.call('propose', { table: 'app.legacy', reason: 'Rename.', operations: [{ key: { id: '1' }, set: { v: 'A' } }] });
  const ts = cell(proposal.rows[0], 'ts');
  assert.ok(ts, 'ts is among the changed cells');
  assert.deepEqual([ts.kind, ts.type, ts.before], ['database', 'timestamp', '2020-01-01 00:00:00']);
  assert.match(ts.note, /set by MySQL/);
  assertNow(ts.after, 0, 'ts after');
  await new Promise((r) => setTimeout(r, 1500));
  const status = await approve(proposal.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
  assert.deepEqual(await rowArrays(s.db, 'app.legacy'), [['1', ts.after, 'A']]);
});

test('MY-AUTO-05: DATETIME with ON UPDATE behaves as MY-AUTO-01 and MY-AUTO-02: shown as set by MySQL, stored as previewed', async (t) => {
  assert.equal(await s.db.value("SELECT EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'app' AND TABLE_NAME = 'dated' AND COLUMN_NAME = 'changed'"), 'DEFAULT_GENERATED on update CURRENT_TIMESTAMP(6)');
  const kept = await explicitValueKept('dated', 'changed', 2);
  t.diagnostic(`MY-AUTO-05 engine fact: an explicit value for an ON UPDATE DATETIME column is ${kept ? 'stored as given' : 'NOT stored as given'}`);
  const proposal = await s.agent.call('propose', { table: 'app.dated', reason: 'Rename.', operations: [{ key: { id: '1' }, set: { v: 'A' } }] });
  const changed = cell(proposal.rows[0], 'changed');
  assert.ok(changed, 'the DATETIME is among the changed cells');
  assert.deepEqual([changed.kind, changed.type, changed.before], ['database', 'datetime(6)', OLD]);
  assert.match(changed.note, /set by MySQL/);
  // A DATETIME takes CURRENT_TIMESTAMP in the session's zone: Chopmark's is UTC (plan 6.7).
  assertNow(changed.after, 6, 'changed after');
  await new Promise((r) => setTimeout(r, 2500));
  const status = await approve(proposal.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
  const row = (await rowArrays(s.db, 'app.dated')).find((r) => r[0] === '1')!;
  if (kept) {
    assert.deepEqual(row, ['1', 'A', changed.after]);
  } else {
    assert.deepEqual(row.slice(0, 2), ['1', 'A']);
    assert.ok(row[2]! > changed.after, `MySQL set a later time: ${row[2]}`);
    const page = await s.browser.open(proposal.change_id);
    assert.ok(decodeHtml(page.html.replace(/<[^>]*>/g, '')).includes(FALLBACK));
  }
  assert.deepEqual((await rowArrays(s.db, 'app.dated')).find((r) => r[0] === '2'), ['2', 'b', OLD], 'the other row keeps its time');
});
