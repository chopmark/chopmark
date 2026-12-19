// Twin of ../undo-actions.test.ts on MySQL (engines plan 8.2 (a): "an insert's undo is a
// delete: refused tonight with the deletes sentence (until open decision 2 in 10.1)").
// Design section 23, D7: each undo is a new proposal of the opposite action and passes that
// action's rules.
//
// Tonight MySQL takes no deletes (plan 6.1 and 6.3: MySQL hides from Chopmark's accounts the
// foreign keys declared on tables they were not given, so a delete could cascade into rows
// nobody saw). So the undo of an applied insert, which is a delete, is refused with the
// deletes sentence, and nothing is proposed or written. The full twins of the delete undos are
// written here and skipped until the owner decides open decision 2; their bodies say what MySQL
// must then do (an AUTO_INCREMENT number given back needs no "stands past" check: an explicit
// value above the counter moves the counter up, plan 6.2 row 15).
//
// Bugs these catch: tonight's build offering a delete through the undo door; a refused undo
// that leaves a record or a pending change; (when deletes come) an undo that deletes rows
// changed since, or puts a deleted row back with new defaults instead of the values it held.
//
// Assumptions: A13, A18, A24 (ASSUMPTIONS.md); A-A9 (fragment of group A).

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { checksum, markers, openTransactions, rowsAsText } from './helpers/inspect.ts';
import { approve, changeFiles, startMysqlScenario, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE notes (id INT AUTO_INCREMENT PRIMARY KEY, body VARCHAR(40), created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)) ENGINE=InnoDB;
CREATE TABLE things (id BIGINT AUTO_INCREMENT PRIMARY KEY, label VARCHAR(40), label_length INT GENERATED ALWAYS AS (CHAR_LENGTH(label)) STORED) ENGINE=InnoDB;
INSERT INTO things (label) VALUES ('first'), ('second');
CREATE TABLE plain (id INT PRIMARY KEY, v VARCHAR(40)) ENGINE=InnoDB;
INSERT INTO plain VALUES (1, 'a'), (2, 'b');
`;

const DELETES_SENTENCE = 'Deletes are not possible on MySQL in this release: Chopmark cannot see which other tables refer to this one.';
const DECISION_2 = 'waits for open decision 2 (engines plan 10.1): MySQL deletes';

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.notes', 'app.things', 'app.plain'] });
});

after(async () => {
  await s?.stop();
});

function escaped(text: string): RegExp {
  return new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
}

test('undo of an insert (MySQL tonight): it would be a delete, so it is refused with the deletes sentence; nothing is proposed or written', async () => {
  const insert = await s.agent.call('propose', { table: 'app.notes', reason: 'Add.', operations: [{ insert: { body: 'one' } }, { insert: { body: 'two' } }] });
  assert.equal((await approve(s, insert.change_id)).status, 'applied');
  const rows = await rowsAsText(s.db, 'app.notes');
  assert.deepEqual(rows.map((r) => r.body), ['one', 'two']);
  const before = await checksum(s.db, 'app.notes');
  const records = changeFiles(s.dataDir).length;
  const said = await s.agent.refusal('propose_undo', { change_id: insert.change_id, reason: 'Take them back.' });
  assert.match(said, escaped(DELETES_SENTENCE));
  assert.doesNotMatch(said, /Stale/);
  assert.equal(changeFiles(s.dataDir).length, records, 'the refused undo left no record');
  assert.equal(changeFiles(s.dataDir).filter((c) => c.status === 'pending').length, 0, 'nothing is pending');
  assert.equal(await checksum(s.db, 'app.notes'), before);
  assert.deepEqual(await openTransactions(s.db, WRITER), []);
  // The writer was never granted DELETE: init grants only what the table supports (plan 6.5).
  const grants = (await s.db.rows("SHOW GRANTS FOR 'chopmark_writer'@'localhost'")).map((r) => r[0]!);
  assert.ok(grants.some((g) => g.includes('ON `app`.`notes` TO')), grants.join('\n'));
  assert.equal(grants.filter((g) => / DELETE[ ,]/.test(g)).length, 0, grants.join('\n'));
});

test('undo of an insert: a delete of the inserted rows, as they were written', { skip: DECISION_2 }, async () => {
  const insert = await s.agent.call('propose', { table: 'app.notes', reason: 'Add.', operations: [{ insert: { body: 'one' } }, { insert: { body: 'two' } }] });
  assert.equal((await approve(s, insert.change_id)).status, 'applied');
  const undo = await s.agent.call('propose_undo', { change_id: insert.change_id, reason: 'Take them back.' });
  assert.equal(undo.action, 'delete');
  assert.equal(undo.rows.length, 2);
  const page = await s.browser.open(undo.change_id);
  assert.match(page.html, /<h2 class="d-title" id="dTitle" tabindex="-1" data-action="delete">Delete 2 rows from <span class="mono"><span class="name">app\.<wbr>notes<\/span><\/span><\/h2>/);
  assert.ok(page.html.includes(`<p class="d-sub undo-of">Undo of <a class="link" href="${s.browser.prefix}/changes/${insert.change_id}?in=history">${insert.change_id.slice(0, 8)}</a>: deletes the rows it inserted. Nothing else changes.</p>`), 'the undo names the change it undoes');
  const ids = insert.rows.map((r: any) => r.key.id);
  assert.equal((await approve(s, undo.change_id)).status, 'applied');
  assert.deepEqual((await rowsAsText(s.db, 'app.notes')).filter((r) => ids.includes(r.id)), []);
});

test('undo of an insert: refused when a row changed since', { skip: DECISION_2 }, async () => {
  const insert = await s.agent.call('propose', { table: 'app.notes', reason: 'Add.', operations: [{ insert: { body: 'three' } }] });
  assert.equal((await approve(s, insert.change_id)).status, 'applied');
  const id = insert.rows[0].key.id;
  await s.db.exec(`UPDATE app.notes SET body = 'edited' WHERE id = ${Number(id)}`);
  const said = await s.agent.refusal('propose_undo', { change_id: insert.change_id, reason: 'Take it back.' });
  assert.match(said, new RegExp(`Stale: the row with primary key \\["${id}"\\] changed since the change was applied: column "body" was "three" and is now "edited"\\.`));
});

test('undo of a delete: the deleted rows inserted whole, an identity value and the key included', { skip: DECISION_2 }, async () => {
  const before = await rowsAsText(s.db, 'app.things');
  const del = await s.agent.call('propose', { table: 'app.things', reason: 'Remove the first.', operations: [{ delete: { id: before[0]!.id! } }] });
  assert.equal((await approve(s, del.change_id)).status, 'applied');
  const undo = await s.agent.call('propose_undo', { change_id: del.change_id, reason: 'Put it back.' });
  assert.equal(undo.action, 'insert');
  const cells = Object.fromEntries(undo.rows[0].cells.map((c: any) => [c.column, c]));
  assert.equal(cells.id.kind, 'asked');
  assert.equal(cells.id.after, before[0]!.id);
  assert.equal(cells.label_length.filled, 'generated');
  assert.equal((await approve(s, undo.change_id)).status, 'applied');
  assert.deepEqual(await rowsAsText(s.db, 'app.things'), before);
});

test('undo of a delete (MySQL): an AUTO_INCREMENT number is given back although the counter was moved back, and the counter moves past it (plan 6.2 row 15)', { skip: DECISION_2 }, async () => {
  const add = await s.agent.call('propose', { table: 'app.notes', reason: 'Add.', operations: [{ insert: { body: 'four' } }] });
  assert.equal((await approve(s, add.change_id)).status, 'applied');
  const id = add.rows[0].key.id;
  const del = await s.agent.call('propose', { table: 'app.notes', reason: 'Remove.', operations: [{ delete: { id } }] });
  assert.equal((await approve(s, del.change_id)).status, 'applied');
  // InnoDB sets the counter to the largest key left plus one, at or below the deleted number.
  await s.db.exec('ALTER TABLE app.notes AUTO_INCREMENT = 1');
  const undo = await s.agent.call('propose_undo', { change_id: del.change_id, reason: 'Put it back.' });
  const cells = Object.fromEntries(undo.rows[0].cells.map((c: any) => [c.column, c]));
  assert.equal(cells.id.kind, 'asked');
  assert.equal(cells.id.after, id);
  assert.equal(cells.created_at.kind, 'asked', 'the time the row held is given back, not a new one');
  assert.equal((await approve(s, undo.change_id)).status, 'applied');
  assert.equal((await rowsAsText(s.db, 'app.notes')).find((r) => r.id === id)!.body, 'four');
  // information_schema caches the counter unless told not to.
  await s.db.exec('SET SESSION information_schema_stats_expiry = 0');
  const counter = await s.db.value("SELECT AUTO_INCREMENT FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'app' AND TABLE_NAME = 'notes'");
  assert.ok(Number(counter) > Number(id), `the counter stands at ${counter}, not past ${id}`);
});

test('undo of a delete: refused when a row with the key is there again', { skip: DECISION_2 }, async () => {
  const del = await s.agent.call('propose', { table: 'app.plain', reason: 'Remove.', operations: [{ delete: { id: '2' } }] });
  assert.equal((await approve(s, del.change_id)).status, 'applied');
  await s.db.exec("INSERT INTO app.plain VALUES (2, 'someone else')");
  const said = await s.agent.refusal('propose_undo', { change_id: del.change_id, reason: 'Put it back.' });
  assert.equal(said, 'Stale: a row with primary key ["2"] is in app.plain again.');
  assert.deepEqual(await rowsAsText(s.db, 'app.plain'), [{ id: '1', v: 'a' }, { id: '2', v: 'someone else' }]);
  assert.equal((await markers(s.db, del.change_id)).length, 1, 'the delete was applied once; no undo was');
});
