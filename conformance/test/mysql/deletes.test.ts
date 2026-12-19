// Twin of ../deletes.test.ts on MySQL (engines plan 8.2 (a): "deletes: tonight every delete
// refused with the sentence of 6.12, at describe, propose and apply; the full twin is written
// now and skipped until open decision 2 in 10.1"), with MY-S-12 (indexed columns), which waits
// for the same decision.
//
// Why tonight refuses (plan 6.1, 6.3): MySQL hides from an account every foreign key declared
// on a table it holds no privilege on (MY-VIS-02 shows it on the live server), so Chopmark
// cannot know which tables a delete would cascade into, or which keys point at a column; and a
// key can only point at indexed columns. So no delete, and no update of a column in any index.
//
// The full twin is below, skipped with that reason; its Postgres-only cases have no MySQL
// form and are left out: row-level security (A6: MySQL has none), keys NOT VALID (MySQL's
// nearest, a key made with foreign_key_checks off, is kept), partitions (InnoDB refuses keys on
// partitioned tables), deferred keys (InnoDB has none; MY-S-07 in foreign-key-reach.test.ts).
// MySQL's CHAR drops trailing spaces on retrieval (plan 6.2 row 18), so `c` reads 'x', not 'x   '.
//
// Bugs these catch: a build that lets a delete through tonight at any of the three gates, the
// last one (apply) included, for a record nobody previewed (written into the data directory by
// hand); a refusal whose words differ between a key that exists and one that does not; init
// granting DELETE; an update of an indexed column getting through at propose or at apply.
//
// Assumptions: A7, A9, A12, A18, A19, A-D7 (a delete record approved tonight ends stale, with the
// A18 sentence, before any write), A-D9 (propose's refusal starts "Rows cannot be deleted from
// <table>: "), A-D10 (a record that changes an indexed column ends stale at apply), A-D13 (the
// digest of a record, recomputed by the test as interface section 10 says, is the one Chopmark
// checks).

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { generalLogOf, markers, rowsAsText } from './helpers/inspect.ts';
import { approve, changeFiles, readConfig, reportOf, restartServe, startMysqlScenario, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const DELETES = 'Deletes are not possible on MySQL in this release: Chopmark cannot see which other tables refer to this one.';

const SCHEMA = `
CREATE TABLE plain (id INT PRIMARY KEY, v VARCHAR(10), c CHAR(4)) ENGINE=InnoDB;
INSERT INTO plain VALUES (1, 'a', 'x'), (2, 'b', 'y'), (3, 'c', 'z'), (4, 'd', 'w'), (5, 'e', 'v'), (6, 'f', 'u');
CREATE TABLE parents (id INT PRIMARY KEY) ENGINE=InnoDB;
INSERT INTO parents VALUES (1), (2), (3);
CREATE TABLE kids (id INT PRIMARY KEY, parent_id INT, CONSTRAINT kids_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES parents (id)) ENGINE=InnoDB;
INSERT INTO kids VALUES (1, 1);
CREATE TABLE watched (id INT PRIMARY KEY) ENGINE=InnoDB;
INSERT INTO watched VALUES (1), (2);
CREATE TABLE watcher (id INT PRIMARY KEY, watched_id INT, CONSTRAINT watcher_watched_id_fkey FOREIGN KEY (watched_id) REFERENCES watched (id)) ENGINE=InnoDB;
INSERT INTO watcher VALUES (1, 1);
CREATE TABLE cascaded (id INT PRIMARY KEY) ENGINE=InnoDB;
INSERT INTO cascaded VALUES (1);
CREATE TABLE cascader (id INT PRIMARY KEY, cascaded_id INT, CONSTRAINT cascader_fk FOREIGN KEY (cascaded_id) REFERENCES cascaded (id) ON DELETE CASCADE) ENGINE=InnoDB;
CREATE TABLE nulled (id INT PRIMARY KEY) ENGINE=InnoDB;
CREATE TABLE nuller (id INT PRIMARY KEY, nulled_id INT, CONSTRAINT nuller_fk FOREIGN KEY (nulled_id) REFERENCES nulled (id) ON DELETE SET NULL) ENGINE=InnoDB;
CREATE TABLE tree (id INT PRIMARY KEY, up INT, v VARCHAR(10), CONSTRAINT tree_up_fk FOREIGN KEY (up) REFERENCES tree (id) ON DELETE RESTRICT) ENGINE=InnoDB;
INSERT INTO tree VALUES (1, NULL, 'root'), (2, 1, 'branch'), (3, 2, 'leaf');
CREATE TABLE unchecked_target (id INT PRIMARY KEY) ENGINE=InnoDB;
INSERT INTO unchecked_target VALUES (1);
SET foreign_key_checks = 0;
CREATE TABLE unchecked_refs (id INT PRIMARY KEY, ref INT, CONSTRAINT unchecked_refs_fk FOREIGN KEY (ref) REFERENCES unchecked_target (id)) ENGINE=InnoDB;
INSERT INTO unchecked_refs VALUES (1, 99);
SET foreign_key_checks = 1;
CREATE TABLE indexed (id INT PRIMARY KEY, u VARCHAR(20) UNIQUE, ix VARCHAR(20), part_a VARCHAR(20), part_b VARCHAR(20), free_text VARCHAR(40),
  INDEX ix_idx (ix), INDEX ab_idx (part_a, part_b)) ENGINE=InnoDB;
INSERT INTO indexed VALUES (1, 'u1', 'i1', 'a1', 'b1', 'free'), (2, 'u2', 'i2', 'a2', 'b2', 'free');
`;

const CHOSEN = [
  'app.plain', 'app.parents', 'app.kids', 'app.watched', 'app.cascaded', 'app.cascader', 'app.nulled', 'app.nuller',
  'app.tree', 'app.unchecked_target', 'app.indexed',
];

let s: MysqlScenario;
let described: any;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: CHOSEN });
  described = await s.agent.call('describe', {});
});

after(async () => {
  await s?.stop();
});

function tableOf(table: string): any {
  const found = described.tables.find((t: any) => t.table === table);
  assert.ok(found, `describe has no ${table}`);
  return found;
}

function actions(table: string): any {
  return tableOf(table).actions;
}

// ---- records written by hand (interface sections 4 and 10) ----------------------------

/** JSON with object keys sorted at every level, undefined members left out (interface section 10). */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return '{' + entries.map(([k, v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}';
}

const DIGESTED = ['format', 'engine', 'id', 'kind', 'undoOf', 'createdAt', 'database', 'table', 'reason', 'shape', 'columns', 'primaryKey', 'action', 'undoNote', 'undoSummary', 'utcTimes', 'operations', 'rows', 'documents'];

function digestOf(record: Record<string, unknown>): string {
  const content: Record<string, unknown> = {};
  for (const name of DIGESTED) if (name in record) content[name] = record[name];
  return createHash('sha256').update(canonical(content)).digest('hex');
}

function recordPath(id: string): string {
  return join(s.dataDir, 'changes', `${id}.json`);
}

/**
 * Proposes an update through the agent, then, with serve stopped, rewrites its record with
 * `change` and a digest recomputed over the new content, and starts serve again: a change that
 * was never previewed, as a person or a program with the data directory could make it.
 */
async function handWritten(table: string, key: string, set: Record<string, string>, change: (record: any) => void): Promise<string> {
  const proposal = await s.agent.call('propose', { table, reason: 'The record of this change is rewritten by hand.', operations: [{ key: { id: key }, set }] });
  await s.agent.close().catch(() => {});
  await s.server.stop();
  const record = JSON.parse(readFileSync(recordPath(proposal.change_id), 'utf8'));
  assert.equal(digestOf(record), record.digest, 'the test computes digests as Chopmark does (A-D13)');
  change(record);
  record.digest = digestOf(record);
  writeFileSync(recordPath(proposal.change_id), JSON.stringify(record, null, 2), { mode: 0o600 });
  await restartServe(s);
  return proposal.change_id;
}

/** The statements the writer sent since `from` (an index into its general log). */
async function writerQueriesSince(from: number): Promise<string[]> {
  return (await generalLogOf(s.db, WRITER)).slice(from).filter((e) => e.command === 'Query').map((e) => e.argument);
}

// ---- tonight: every delete refused, at describe, init, propose and apply ------------------

test('MY-DEL-01 (tonight): describe says no table can be deleted from, with exactly the plan\'s sentence; update and insert are not affected', () => {
  assert.equal(described.tables.length, CHOSEN.length);
  for (const t of described.tables) {
    assert.deepEqual(t.actions.delete, { possible: false, reasons: [DELETES] }, t.table);
  }
  assert.deepEqual([actions('app.plain').update.possible, actions('app.plain').insert.possible], [true, true]);
});

test('MY-DEL-02 (tonight): init reports every table without delete, with the sentence, and grants DELETE on nothing', async () => {
  assert.deepEqual(reportOf(s.initOutput, 'app.plain'), { status: 'update, insert', text: `No delete: ${DELETES}` });
  const config = readConfig(s.dataDir);
  for (const t of config.tables) assert.ok(!t.actions.includes('delete'), `${t.name}: ${t.actions.join(', ')}`);
  assert.deepEqual(config.tables.find((t: any) => t.name === 'plain').actions, ['update', 'insert']);
  const grants = (await s.db.rows(`SHOW GRANTS FOR '${WRITER}'@'localhost'`)).map((r) => r[0]!);
  assert.ok(grants.length >= CHOSEN.length + 3, grants.join('\n'));
  assert.deepEqual(grants.filter((g) => /\bDELETE\b/.test(g)), []);
});

test('MY-DEL-03 (tonight): propose of a delete is refused with the sentence, the same words for a key that exists and one that does not; nothing is proposed or sent', async () => {
  const pending = changeFiles(s.dataDir).length;
  const from = (await generalLogOf(s.db, WRITER)).length;
  const answers: string[] = [];
  for (const id of ['1', '999']) {
    const said = await s.agent.refusal('propose', { table: 'app.plain', reason: 'Remove a row.', operations: [{ delete: { id } }] });
    assert.ok(said.startsWith('Rows cannot be deleted from app.plain: '), said);
    assert.ok(said.includes(DELETES), said);
    answers.push(said);
  }
  assert.equal(answers.length, 2);
  assert.equal(answers[0], answers[1]);
  assert.equal(changeFiles(s.dataDir).length, pending);
  assert.equal((await rowsAsText(s.db, 'app.plain')).length, 6);
  assert.deepEqual((await writerQueriesSince(from)).filter((q) => /^\s*DELETE\b/i.test(q)), []);
});

test('MY-DEL-04 (tonight): a delete record nobody previewed, written into the data directory by hand and approved, ends stale with the sentence before anything is written', async () => {
  const id = await handWritten('app.plain', '5', { v: 'E' }, (record) => {
    const before = record.rows[0].before;
    record.action = 'delete';
    record.reason = 'A delete written into the data directory by hand.';
    record.operations = [{ delete: { id: '5' } }];
    record.rows = [{ key: { id: '5' }, afterKey: { id: '5' }, asked: {}, before }];
  });
  const from = (await generalLogOf(s.db, WRITER)).length;
  const status = await approve(s, id);
  assert.equal(status.status, 'stale', JSON.stringify(status));
  assert.ok(status.status_reason.includes(DELETES), status.status_reason);
  assert.deepEqual((await rowsAsText(s.db, 'app.plain'))[4], { id: '5', v: 'e', c: 'v' });
  assert.deepEqual(await markers(s.db, id), []);
  assert.deepEqual((await writerQueriesSince(from)).filter((q) => /^\s*DELETE\b/i.test(q)), []);
});

// ---- MY-S-12: indexed columns, tonight --------------------------------------------------

test('MY-S-12: a column in a PRIMARY, UNIQUE or plain index (alone or with others) is "not changeable: part of an index", in describe and at propose; a column in no index changes', async () => {
  const cols = Object.fromEntries(tableOf('app.indexed').columns.map((c: any) => [c.name, c]));
  const indexedColumns = ['id', 'u', 'ix', 'part_a', 'part_b'];
  for (const name of indexedColumns) {
    assert.deepEqual([cols[name].changeable, cols[name].note], [false, 'not changeable: part of an index'], name);
  }
  assert.equal(cols.free_text.changeable, true);
  assert.equal('note' in cols.free_text, false);
  const values: Record<string, string> = { id: '9', u: 'u9', ix: 'i9', part_a: 'a9', part_b: 'b9' };
  for (const name of indexedColumns) {
    const said = await s.agent.refusal('propose', { table: 'app.indexed', reason: 'Change an indexed column.', operations: [{ key: { id: '1' }, set: { [name]: values[name]! } }] });
    assert.match(said, new RegExp(`^Operation 1: column "${name}" cannot be changed: .*part of an index`), said);
  }
  const ok = await s.agent.call('propose', { table: 'app.indexed', reason: 'Change the free text.', operations: [{ key: { id: '1' }, set: { free_text: 'changed' } }] });
  assert.equal((await approve(s, ok.change_id)).status, 'applied');
  assert.deepEqual((await rowsAsText(s.db, 'app.indexed'))[0], { id: '1', u: 'u1', ix: 'i1', part_a: 'a1', part_b: 'b1', free_text: 'changed' });
});

test('MY-S-12 (apply): an update of an indexed column nobody previewed, written into the record by hand and approved, ends stale; the column is not written', async () => {
  const id = await handWritten('app.indexed', '2', { free_text: 'f2' }, (record) => {
    const ix = record.columns.findIndex((c: { name: string }) => c.name === 'ix');
    const freeText = record.columns.findIndex((c: { name: string }) => c.name === 'free_text');
    assert.ok(ix > 0 && freeText > 0);
    record.reason = 'An indexed column, written into the record by hand.';
    record.operations = [{ key: { id: '2' }, set: { ix: 'i9' } }];
    const after = [...record.rows[0].before];
    after[ix] = 'i9';
    record.rows[0].asked = { ix: 'i9' };
    record.rows[0].after = after;
  });
  const from = (await generalLogOf(s.db, WRITER)).length;
  const status = await approve(s, id);
  assert.equal(status.status, 'stale', JSON.stringify(status));
  assert.match(status.status_reason, /"ix"/);
  assert.match(status.status_reason, /part of an index/);
  assert.deepEqual((await rowsAsText(s.db, 'app.indexed'))[1], { id: '2', u: 'u2', ix: 'i2', part_a: 'a2', part_b: 'b2', free_text: 'free' });
  assert.deepEqual(await markers(s.db, id), []);
  assert.deepEqual((await writerQueriesSince(from)).filter((q) => /^\s*UPDATE\b/i.test(q)), []);
});

// ---- after open decision 2: the full twin of ../deletes.test.ts ----------------------------

const DECISION_2 = 'waits for open decision 2 (engines plan 10.1): MySQL deletes';
const DECISION_2_INDEXES = 'waits for open decision 2 (engines plan 10.1): updates of indexed columns on MySQL';

test('MY-S-12 (after open decision 2): an indexed column that no key can reach changes', { skip: DECISION_2_INDEXES }, async () => {
  const ok = await s.agent.call('propose', { table: 'app.indexed', reason: 'Change an indexed column.', operations: [{ key: { id: '1' }, set: { ix: 'i7' } }] });
  assert.equal((await approve(s, ok.change_id)).status, 'applied');
  assert.equal((await rowsAsText(s.db, 'app.indexed'))[0]!.ix, 'i7');
});

test('delete: the rows are shown whole with their before text and removed on approval', { skip: DECISION_2 }, async () => {
  const proposal = await s.agent.call('propose', { table: 'app.plain', reason: 'Remove two.', operations: [{ delete: { id: '2' } }, { delete: { id: '1' } }] });
  assert.equal(proposal.action, 'delete');
  assert.deepEqual(
    proposal.rows.map((r: any) => r.key.id),
    ['1', '2'],
    'rows in primary-key order',
  );
  const c = proposal.rows[0].cells.find((x: any) => x.column === 'c');
  // MySQL gives CHAR without its trailing spaces (plan 6.2 row 18).
  assert.deepEqual([c.kind, c.before, 'after' in c], ['deleted', 'x', false]);
  assert.equal((await rowsAsText(s.db, 'app.plain')).length, 6, 'the preview wrote nothing');
  const page = await s.browser.open(proposal.change_id);
  assert.match(page.html, /<h2 class="d-title" id="dTitle" tabindex="-1" data-action="delete">Delete 2 rows from <span class="mono"><span class="name">app\.<wbr>plain<\/span><\/span><\/h2><p class="d-sub">Removes 2 rows\. Nothing else changes\.<\/p>/);
  assert.match(page.html, /<th scope="col" class="" id="h-2" tabindex="-1" data-col="c" title="c"><span class="th-n"><span class="name">c<\/span><\/span><span class="ty">char\(4\)<\/span><\/th>/);
  const approving = await s.browser.open(proposal.change_id, '?decide=approve');
  assert.match(approving.html, /<label class="one" for="passphrase">Passphrase to delete 2 rows<\/label>/);
  const status = await approve(s, proposal.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
  assert.equal(status.receipt.execution.row_digests.length, 2);
  assert.deepEqual(
    (await rowsAsText(s.db, 'app.plain')).map((r) => r.id),
    ['3', '4', '5', '6'],
  );
  const record = changeFiles(s.dataDir).find((r) => r.id === proposal.change_id);
  assert.ok(!('after' in record.rows[0]), 'a deleted row has no after image');
  assert.equal(record.appliedRows[0][1], 'a', 'the rows as deleted are kept, for an undo');
});

test('delete: a row changed after the review makes the change stale, and nothing is deleted', { skip: DECISION_2 }, async () => {
  const proposal = await s.agent.call('propose', { table: 'app.plain', reason: 'Remove one.', operations: [{ delete: { id: '3' } }] });
  await s.db.exec("UPDATE app.plain SET v = 'changed' WHERE id = 3");
  const status = await approve(s, proposal.change_id);
  assert.equal(status.status, 'stale');
  assert.match(status.status_reason, /The row with primary key \["3"\] changed since the review: column "v" was "c" and is now "changed"/);
  assert.ok((await rowsAsText(s.db, 'app.plain')).some((r) => r.id === '3'));
});

test('delete: the same key twice is refused before anything runs (A5)', { skip: DECISION_2 }, async () => {
  const said = await s.agent.refusal('propose', { table: 'app.plain', reason: 'Twice.', operations: [{ delete: { id: '4' } }, { delete: { id: '4' } }] });
  assert.equal(said, 'Two operations name the same row (primary key ["4"]). Give one operation per row.');
});

test('delete: a key from a chosen table is checked; the delete of a referenced row is refused by Postgres', { skip: DECISION_2 }, async () => {
  // On MySQL: refused by MySQL, in the preview.
  assert.equal(actions('app.parents').delete.possible, true);
  const said = await s.agent.refusal('propose', { table: 'app.parents', reason: 'Remove a parent.', operations: [{ delete: { id: '1' } }] });
  assert.match(said, /^The database refused the change in the preview: Cannot delete or update a parent row: a foreign key constraint fails .*kids_parent_id_fkey/);
  const ok = await s.agent.call('propose', { table: 'app.parents', reason: 'Remove an unused one.', operations: [{ delete: { id: '3' } }] });
  assert.equal((await approve(s, ok.change_id)).status, 'applied');
});

test('delete: a table that a table not given points at cannot be deleted from, whatever the key', { skip: DECISION_2 }, async () => {
  // Needs Chopmark to see keys declared on tables it was not given (open decision 2 (b)).
  const a = actions('app.watched');
  assert.equal(a.delete.possible, false);
  assert.match(a.delete.reasons[0], /the foreign key "watcher_watched_id_fkey" of app\.watcher points at it, and app\.watcher is a table the agent was not given/);
  for (const id of ['1', '2']) {
    const said = await s.agent.refusal('propose', { table: 'app.watched', reason: 'Probe.', operations: [{ delete: { id } }] });
    assert.match(said, /^Rows cannot be deleted from app\.watched: the foreign key "watcher_watched_id_fkey"/);
    assert.doesNotMatch(said, /foreign key constraint fails/);
  }
  assert.equal(a.update.possible, true);
  assert.equal(a.insert.possible, true);
});

test('delete: ON DELETE CASCADE or SET NULL would change rows the review does not show: refused', { skip: DECISION_2 }, async () => {
  assert.match(actions('app.cascaded').delete.reasons[0], /points at it with ON DELETE CASCADE, so a delete would change rows the review does not show/);
  assert.match(actions('app.nulled').delete.reasons[0], /points at it with ON DELETE SET NULL/);
  const said = await s.agent.refusal('propose', { table: 'app.cascaded', reason: 'Remove.', operations: [{ delete: { id: '1' } }] });
  assert.match(said, /^Rows cannot be deleted from app\.cascaded/);
});

test('delete (MySQL): a key made while foreign_key_checks was off, never checked, counts (the twin of a key that is not validated, A7)', { skip: DECISION_2 }, async () => {
  // app.unchecked_refs, not given, holds a row its key never checked.
  assert.match(actions('app.unchecked_target').delete.reasons[0], /the foreign key "unchecked_refs_fk" of app\.unchecked_refs points at it/);
});

test('delete: a parent and its child in one change go in one statement, with a key onto the table itself (A5)', { skip: DECISION_2 }, async () => {
  const proposal = await s.agent.call('propose', { table: 'app.tree', reason: 'Prune the branch.', operations: [{ delete: { id: '2' } }, { delete: { id: '3' } }] });
  assert.equal((await approve(s, proposal.change_id)).status, 'applied');
  assert.deepEqual(
    (await rowsAsText(s.db, 'app.tree')).map((r) => r.id),
    ['1'],
  );
});

test('delete: a key added after the review from a table not given makes the change stale', { skip: DECISION_2 }, async () => {
  const proposal = await s.agent.call('propose', { table: 'app.plain', reason: 'Remove one.', operations: [{ delete: { id: '4' } }] });
  await s.db.exec('CREATE TABLE app.late_refs (id INT PRIMARY KEY, plain_id INT, CONSTRAINT late_refs_fk FOREIGN KEY (plain_id) REFERENCES app.plain (id)) ENGINE=InnoDB');
  try {
    const status = await approve(s, proposal.change_id);
    assert.equal(status.status, 'stale', status.status_reason);
    assert.ok((await rowsAsText(s.db, 'app.plain')).some((r) => r.id === '4'));
  } finally {
    await s.db.exec('DROP TABLE app.late_refs');
  }
});

test('delete: a key that is not exactly a row is refused', { skip: DECISION_2 }, async () => {
  const said = await s.agent.refusal('propose', { table: 'app.plain', reason: 'Nothing there.', operations: [{ delete: { id: '04' } }] });
  assert.equal(said, 'No row of app.plain has exactly the primary key text ["04"]. Give keys as the text MySQL shows for them.');
  const missing = await s.agent.refusal('propose', { table: 'app.plain', reason: 'No key.', operations: [{ delete: { v: 'x' } }] });
  assert.match(missing, /Operation 1: "v" is not a primary key column of app\.plain/);
});
