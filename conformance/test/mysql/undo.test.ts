// Twin of ../undo.test.ts on MySQL (engines plan 8.2 (a): "none (an update's undo)").
// Promise 6, undo when still true: a reversal is offered only where the rows still hold what
// the change wrote, and is itself a reviewed change.
//
// On MySQL the values that come back are MySQL's own texts: DECIMAL rounded to its scale
// (1.005 into DECIMAL(10,2) is 1.01), JSON normalised ('{"w": 1.50}' is stored as
// '{"w": 1.5}'). An undo sets each asked cell back to its before text, so after the undo every
// row is byte for byte what it was.
//
// Bugs these catch: an undo that sets back what the agent asked instead of what was stored; an
// undo built from the asked values; an undo offered after the rows changed; an undo that writes
// without its own review; an undo of a change that was never applied.
//
// Assumptions: A13, A16 (ASSUMPTIONS.md).

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { checksum, markers, rowsAsText } from './helpers/inspect.ts';
import { approve, changeFiles, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE items (
  id INT PRIMARY KEY,
  name VARCHAR(40),
  price DECIMAL(10,2),
  tags VARCHAR(40),
  meta JSON,
  note VARCHAR(40),
  updated_at DATETIME(6) NOT NULL DEFAULT '2026-01-01 00:00:00'
) ENGINE=InnoDB;
INSERT INTO items VALUES
 (1, 'lamp', 19.90, 'a,b', '{"w": 1.50}', NULL, '2026-01-01 00:00:00'),
 (2, 'desk', 120.00, '', '{}', '  spaced  ', '2026-01-01 00:00:00'),
 (3, 'chair', 45.00, 'c', '{"x": null}', 'n', '2026-01-01 00:00:00');
`;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.items'] });
});

after(async () => {
  await s?.stop();
});

test('undo restores every asked cell exactly, through its own review and approval', async () => {
  const original = await rowsAsText(s.db, 'app.items');
  assert.equal(original[0]!.meta, '{"w": 1.5}', "MySQL's own text of the JSON");
  const originalChecksum = await checksum(s.db, 'app.items');
  const change = await s.agent.call('propose', {
    table: 'app.items',
    reason: 'Reprice and retag two items.',
    operations: [
      { key: { id: '1' }, set: { price: '1.005', tags: 'z', meta: '{"w": 2}', note: 'was null' } },
      { key: { id: '2' }, set: { name: 'standing desk', note: null } },
    ],
  });
  assert.equal((await approve(s, change.change_id)).status, 'applied');
  assert.notDeepEqual(await rowsAsText(s.db, 'app.items'), original);

  const undo = await s.agent.call('propose_undo', { change_id: change.change_id, reason: 'The reprice was a mistake.' });
  assert.equal(undo.status, 'pending');
  assert.equal(undo.action, 'update');
  const undoView = await s.browser.changeJson(undo.change_id);
  assert.equal(undoView.kind, 'undo');
  assert.equal(undoView.undo_of, change.change_id);
  assert.equal(undoView.engine, 'mysql');
  const price = undoView.rows[0].changed.find((c: { column: string }) => c.column === 'price');
  assert.deepEqual([price.before, price.after, price.asked], ['1.01', '19.90', '19.90']);
  const meta = undoView.rows[0].changed.find((c: { column: string }) => c.column === 'meta');
  assert.deepEqual([meta.before, meta.after, meta.asked], ['{"w": 2}', '{"w": 1.5}', '{"w": 1.5}']);
  const note = undoView.rows[1].changed.find((c: { column: string }) => c.column === 'note');
  assert.deepEqual([note.before, note.after, note.asked], [null, '  spaced  ', '  spaced  ']);

  // Nothing changes until the undo is approved.
  const beforeUndo = await rowsAsText(s.db, 'app.items');
  assert.equal(beforeUndo[0]!.price, '1.01');
  assert.equal((await markers(s.db, undo.change_id)).length, 0);
  assert.equal((await approve(s, undo.change_id)).status, 'applied');
  assert.deepEqual(await rowsAsText(s.db, 'app.items'), original);
  assert.equal(await checksum(s.db, 'app.items'), originalChecksum);
  assert.equal((await markers(s.db, undo.change_id)).length, 1);
});

test('undo is refused as stale when a row changed since the change was applied', async () => {
  const change = await s.agent.call('propose', { table: 'app.items', reason: 'Rename the chair.', operations: [{ key: { id: '3' }, set: { name: 'stool' } }] });
  assert.equal((await approve(s, change.change_id)).status, 'applied');
  await s.db.exec("UPDATE app.items SET note = 'edited elsewhere' WHERE id = 3");
  const records = changeFiles(s.dataDir).length;
  const refusal = await s.agent.refusal('propose_undo', { change_id: change.change_id, reason: 'Undo the rename.' });
  assert.match(refusal, /Stale: the row with primary key \["3"\] changed since the change was applied: column "note" was "n" and is now "edited elsewhere"/);
  assert.equal((await rowsAsText(s.db, 'app.items'))[2]!.name, 'stool');
  assert.equal(changeFiles(s.dataDir).length, records, 'the refused undo left no record');
});

test('undo (MySQL): a row changed since to a text MySQL\'s collation calls equal (case only) is changed; the undo is refused as stale', async () => {
  const change = await s.agent.call('propose', { table: 'app.items', reason: 'Rename the desk.', operations: [{ key: { id: '2' }, set: { tags: 'office' } }] });
  assert.equal((await approve(s, change.change_id)).status, 'applied');
  // utf8mb4_0900_ai_ci: 'office' = 'OFFICE' to MySQL, not to Chopmark.
  await s.db.exec("UPDATE app.items SET tags = 'OFFICE' WHERE id = 2");
  const refusal = await s.agent.refusal('propose_undo', { change_id: change.change_id, reason: 'Undo the retag.' });
  assert.match(refusal, /Stale: the row with primary key \["2"\] changed since the change was applied: column "tags" was "office" and is now "OFFICE"/);
});

test('undo is refused when the undo goes stale between its review and its approval', async () => {
  const change = await s.agent.call('propose', { table: 'app.items', reason: 'Rename the lamp.', operations: [{ key: { id: '1' }, set: { name: 'floor lamp' } }] });
  assert.equal((await approve(s, change.change_id)).status, 'applied');
  const undo = await s.agent.call('propose_undo', { change_id: change.change_id, reason: 'Undo the rename.' });
  await s.db.exec("UPDATE app.items SET name = 'desk lamp' WHERE id = 1");
  const status = await approve(s, undo.change_id);
  assert.equal(status.status, 'stale');
  assert.equal((await rowsAsText(s.db, 'app.items'))[0]!.name, 'desk lamp');
  assert.deepEqual(await markers(s.db, undo.change_id), []);
});

test('only an applied change can be undone', async () => {
  const pending = await s.agent.call('propose', { table: 'app.items', reason: 'Never approved.', operations: [{ key: { id: '2' }, set: { name: 'table' } }] });
  assert.match(await s.agent.refusal('propose_undo', { change_id: pending.change_id, reason: 'Undo.' }), /Only an applied change can be undone; this one is pending/);
});
