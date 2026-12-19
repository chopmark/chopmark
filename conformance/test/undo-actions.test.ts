// Design section 23, D7: each undo is a new proposal of the opposite action and passes
// that action's rules. An undo of an insert deletes the inserted rows, only while they
// are as the insert wrote them; an undo of a delete inserts the deleted rows whole, the
// keys, a serial's number and an identity value included, each only when its sequence
// stands at or past it (A3).

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE notes (id serial PRIMARY KEY, body text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE things (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, label text, label_length integer GENERATED ALWAYS AS (length(label)) STORED);
INSERT INTO things (label) VALUES ('first'), ('second');
CREATE TABLE plain (id integer PRIMARY KEY, v text);
INSERT INTO plain VALUES (1, 'a'), (2, 'b');
`;

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.notes', 'public.things', 'public.plain'] });
});

after(async () => {
  await s?.stop();
});

async function approve(id: string): Promise<any> {
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  return s.agent.call('status', { change_id: id });
}

test('undo of an insert: a delete of the inserted rows, as they were written', async () => {
  const insert = await s.agent.call('propose', { table: 'public.notes', reason: 'Add.', operations: [{ insert: { body: 'one' } }, { insert: { body: 'two' } }] });
  assert.equal((await approve(insert.change_id)).status, 'applied');
  const undo = await s.agent.call('propose_undo', { change_id: insert.change_id, reason: 'Take them back.' });
  assert.equal(undo.action, 'delete');
  assert.equal(undo.rows.length, 2);
  const page = await s.browser.open(undo.change_id);
  // The title says what the undo does, and the summary what it undoes (design section 26.6).
  assert.match(page.html, /<h2 class="d-title" id="dTitle" tabindex="-1" data-action="delete">Delete 2 rows from <span class="mono"><span class="name">public\.<wbr>notes<\/span><\/span><\/h2>/);
  assert.ok(page.html.includes(`<p class="d-sub undo-of">Undo of <a class="link" href="${s.browser.prefix}/changes/${insert.change_id}?in=history">${insert.change_id.slice(0, 8)}</a>: deletes the rows it inserted. Nothing else changes.</p>`), 'the undo names the change it undoes');
  assert.equal((await approve(undo.change_id)).status, 'applied');
  assert.equal((await rowsAsText(s.db, 'notes')).length, 0);
});

test('undo of an insert: refused when a row changed since', async () => {
  const insert = await s.agent.call('propose', { table: 'public.notes', reason: 'Add.', operations: [{ insert: { body: 'three' } }] });
  assert.equal((await approve(insert.change_id)).status, 'applied');
  await s.db.query("UPDATE notes SET body = 'edited'");
  const said = await s.agent.refusal('propose_undo', { change_id: insert.change_id, reason: 'Take it back.' });
  assert.match(said, /Stale: the row with primary key \["\d+"\] changed since the change was applied: column "body" was "three" and is now "edited"\./);
});

test('undo of a delete: the deleted rows inserted whole, an identity value and the key included', async () => {
  const before = await rowsAsText(s.db, 'things');
  const del = await s.agent.call('propose', { table: 'public.things', reason: 'Remove the first.', operations: [{ delete: { id: before[0]!.id! } }] });
  assert.equal((await approve(del.change_id)).status, 'applied');
  const undo = await s.agent.call('propose_undo', { change_id: del.change_id, reason: 'Put it back.' });
  assert.equal(undo.action, 'insert');
  const cells = Object.fromEntries(undo.rows[0].cells.map((c: any) => [c.column, c]));
  assert.equal(cells.id.kind, 'asked');
  assert.equal(cells.id.after, before[0]!.id);
  assert.equal(cells.label_length.filled, 'generated');
  assert.equal((await approve(undo.change_id)).status, 'applied');
  assert.deepEqual(await rowsAsText(s.db, 'things'), before);
});

test('undo of a delete: refused when the sequence stands behind the number the row held (A3)', async () => {
  const add = await s.agent.call('propose', { table: 'public.notes', reason: 'Add.', operations: [{ insert: { body: 'four' } }] });
  assert.equal((await approve(add.change_id)).status, 'applied');
  const id = add.rows[0].key.id;
  const del = await s.agent.call('propose', { table: 'public.notes', reason: 'Remove.', operations: [{ delete: { id } }] });
  assert.equal((await approve(del.change_id)).status, 'applied');
  await s.db.query("SELECT setval('notes_id_seq', 1)");
  try {
    const said = await s.agent.refusal('propose_undo', { change_id: del.change_id, reason: 'Put it back.' });
    assert.match(said, new RegExp(`Stale: the sequence "public"\\."notes_id_seq" of column "id" does not stand at or past "${id}"`));
    assert.match(said, /Chopmark never calls setval/);
    assert.equal((await rowsAsText(s.db, 'notes')).filter((r) => r.id === id).length, 0);
  } finally {
    await s.db.query("SELECT setval('notes_id_seq', 1000)");
  }
  const undo = await s.agent.call('propose_undo', { change_id: del.change_id, reason: 'Put it back.' });
  const cells = Object.fromEntries(undo.rows[0].cells.map((c: any) => [c.column, c]));
  assert.equal(cells.created_at.kind, 'asked', 'the time the row held is given back, not a new one');
  assert.equal((await approve(undo.change_id)).status, 'applied');
  assert.equal((await rowsAsText(s.db, 'notes')).find((r) => r.id === id)!.body, 'four');
});

test('undo of a delete: refused when a row with the key is there again', async () => {
  const del = await s.agent.call('propose', { table: 'public.plain', reason: 'Remove.', operations: [{ delete: { id: '2' } }] });
  assert.equal((await approve(del.change_id)).status, 'applied');
  await s.db.query("INSERT INTO plain VALUES (2, 'someone else')");
  const said = await s.agent.refusal('propose_undo', { change_id: del.change_id, reason: 'Put it back.' });
  assert.equal(said, 'Stale: a row with primary key ["2"] is in public.plain again.');
});
