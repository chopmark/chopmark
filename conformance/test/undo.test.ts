// Promise 6, undo when still true: a reversal is offered only where the rows
// still hold what the change wrote, and is itself a reviewed change.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE items (id integer PRIMARY KEY, name text, price numeric(10,2), tags text[], meta jsonb, note text, updated_at timestamptz NOT NULL DEFAULT '2026-01-01 00:00:00+00');
CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at := clock_timestamp(); RETURN NEW; END $$;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON items FOR EACH ROW EXECUTE FUNCTION touch();
INSERT INTO items VALUES
 (1, 'lamp', 19.90, '{a,b}', '{"w": 1.50}', NULL, '2026-01-01 00:00:00+00'),
 (2, 'desk', 120.00, '{}', '{}', '  spaced  ', '2026-01-01 00:00:00+00'),
 (3, 'chair', 45.00, '{c}', '{"x": null}', 'n', '2026-01-01 00:00:00+00');
`;

let s: Scenario;

before(async () => {
  s = await startScenario({
    schema: SCHEMA,
    tables: ['public.items'],
    initArgs: ['--acknowledge-trigger', 'public.items.set_updated_at', '--automatic', 'public.items.updated_at'],
  });
});

after(async () => {
  await s?.stop();
});

async function approve(id: string): Promise<any> {
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  return s.agent.call('status', { change_id: id });
}

const withoutAutomatic = (rows: Record<string, string | null>[]) => rows.map(({ updated_at: _u, ...rest }) => rest);

test('undo restores every asked cell exactly, through its own review and approval', async () => {
  const original = await rowsAsText(s.db, 'items');
  const change = await s.agent.call('propose', {
    table: 'public.items',
    reason: 'Reprice and retag two items.',
    operations: [
      { key: { id: '1' }, set: { price: '1.005', tags: '{z}', meta: '{"w": 2}', note: 'was null' } },
      { key: { id: '2' }, set: { name: 'standing desk', note: null } },
    ],
  });
  assert.equal((await approve(change.change_id)).status, 'applied');
  assert.notDeepEqual(withoutAutomatic(await rowsAsText(s.db, 'items')), withoutAutomatic(original));

  const undo = await s.agent.call('propose_undo', { change_id: change.change_id, reason: 'The reprice was a mistake.' });
  assert.equal(undo.status, 'pending');
  const undoView = await s.browser.changeJson(undo.change_id);
  assert.equal(undoView.kind, 'undo');
  assert.equal(undoView.undo_of, change.change_id);
  const price = undoView.rows[0].changed.find((c: { column: string }) => c.column === 'price');
  assert.deepEqual([price.before, price.after, price.asked], ['1.01', '19.90', '19.90']);

  // Nothing changes until the undo is approved.
  const beforeUndo = await rowsAsText(s.db, 'items');
  assert.notEqual(beforeUndo[0]!.price, original[0]!.price);
  assert.equal((await approve(undo.change_id)).status, 'applied');
  assert.deepEqual(withoutAutomatic(await rowsAsText(s.db, 'items')), withoutAutomatic(original));
});

test('undo is refused as stale when a row changed since the change was applied', async () => {
  const change = await s.agent.call('propose', { table: 'public.items', reason: 'Rename the chair.', operations: [{ key: { id: '3' }, set: { name: 'stool' } }] });
  assert.equal((await approve(change.change_id)).status, 'applied');
  await s.db.query("UPDATE items SET note = 'edited elsewhere' WHERE id = 3");
  const refusal = await s.agent.refusal('propose_undo', { change_id: change.change_id, reason: 'Undo the rename.' });
  assert.match(refusal, /Stale: the row with primary key \["3"\] changed since the change was applied: column "note" was "n" and is now "edited elsewhere"/);
  assert.equal((await rowsAsText(s.db, 'items'))[2]!.name, 'stool');
});

test('undo is refused when the undo goes stale between its review and its approval', async () => {
  const change = await s.agent.call('propose', { table: 'public.items', reason: 'Rename the lamp.', operations: [{ key: { id: '1' }, set: { name: 'floor lamp' } }] });
  assert.equal((await approve(change.change_id)).status, 'applied');
  const undo = await s.agent.call('propose_undo', { change_id: change.change_id, reason: 'Undo the rename.' });
  await s.db.query("UPDATE items SET name = 'desk lamp' WHERE id = 1");
  const status = await approve(undo.change_id);
  assert.equal(status.status, 'stale');
  assert.equal((await rowsAsText(s.db, 'items'))[0]!.name, 'desk lamp');
});

test('only an applied change can be undone', async () => {
  const pending = await s.agent.call('propose', { table: 'public.items', reason: 'Never approved.', operations: [{ key: { id: '2' }, set: { name: 'table' } }] });
  assert.match(await s.agent.refusal('propose_undo', { change_id: pending.change_id, reason: 'Undo.' }), /Only an applied change can be undone; this one is pending/);
});
