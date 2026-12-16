// Design section 23, amendment A6: Postgres's foreign-key checks ignore row-level
// security. A chosen table with row security enabled can hold rows the reader role
// cannot see, and a key's check against it would tell the agent whether such a row
// exists. So such a peer counts as a table the agent was not given:
//   - updates: a column in a key that points to it, or that it points at, is locked
//     (this was a hole in release 0.2.0, found by this test first);
//   - inserts: every column of a key that points to it must be proven null;
//   - deletes: a table it references cannot be deleted from.
// Enabling row security on the peer after the review stops the apply.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE vault (code text PRIMARY KEY, note text);
ALTER TABLE vault ENABLE ROW LEVEL SECURITY;
CREATE POLICY only_visible ON vault FOR SELECT USING (code = 'visible');
INSERT INTO vault VALUES ('visible', 'shown'), ('hidden', 'kept from the agent');
CREATE TABLE orders (id integer PRIMARY KEY, code text REFERENCES vault (code), v text);
INSERT INTO orders VALUES (1, 'visible', 'a'), (2, 'visible', 'a');
CREATE TABLE stash (id integer PRIMARY KEY, handle text UNIQUE, v text);
INSERT INTO stash VALUES (1, 'h1', 'a'), (2, 'h2', 'a');
CREATE TABLE notes (id integer PRIMARY KEY, stash_handle text REFERENCES stash (handle));
ALTER TABLE notes ENABLE ROW LEVEL SECURITY;
INSERT INTO notes VALUES (1, 'h1');
CREATE TABLE open_peer (code text PRIMARY KEY);
INSERT INTO open_peer VALUES ('p1'), ('p2');
CREATE TABLE later (id integer PRIMARY KEY, peer text REFERENCES open_peer (code), v text);
INSERT INTO later VALUES (1, 'p1', 'a');
`;

let s: Scenario;

before(async () => {
  s = await startScenario({
    schema: SCHEMA,
    tables: ['public.orders', 'public.vault', 'public.stash', 'public.notes', 'public.open_peer', 'public.later'],
  });
});

after(async () => {
  await s?.stop();
});

function column(described: any, table: string, name: string): any {
  return described.tables.find((t: { table: string }) => t.table === table).columns.find((c: { name: string }) => c.name === name);
}

test('row-security peer: the reader cannot see the hidden rows (control)', async () => {
  const vault = await s.agent.call('read', { sql: 'SELECT code FROM public.vault ORDER BY code' });
  assert.deepEqual(vault.rows, [['visible']]);
  const notes = await s.agent.call('read', { sql: 'SELECT id FROM public.notes' });
  assert.deepEqual(notes.rows, []);
});

test('row-security peer: an update of a key column that points to a chosen table with row security is refused, whatever value is guessed', async () => {
  for (const guess of ['hidden', 'nothing-there']) {
    const said = await s.agent.refusal('propose', {
      table: 'public.orders',
      reason: 'Probe a table the reader sees only in part.',
      operations: [{ key: { id: '1' }, set: { code: guess } }],
    });
    assert.match(said, /column "code" cannot be changed: it is part of the foreign key "orders_code_fkey", which points to public\.vault, a table with row-level security enabled/);
    assert.doesNotMatch(said, /violates foreign key/);
  }
  const described = await s.agent.call('describe', {});
  assert.equal(column(described, 'public.orders', 'code').changeable, false);
  assert.match(JSON.stringify(column(described, 'public.orders', 'code')), /row-level security/);
  assert.equal(column(described, 'public.orders', 'v').changeable, true);
  assert.equal((await rowsAsText(s.db, 'orders'))[0]!.code, 'visible');
});

test('row-security peer: an update of a column that a chosen table with row security points at is refused', async () => {
  for (const id of ['1', '2']) {
    const said = await s.agent.refusal('propose', {
      table: 'public.stash',
      reason: 'Probe who references it.',
      operations: [{ key: { id }, set: { handle: `moved-${id}` } }],
    });
    assert.match(said, /column "handle" cannot be changed: it is part of the foreign key "notes_stash_handle_fkey", which points at it from public\.notes, a table with row-level security enabled/);
    assert.doesNotMatch(said, /still referenced/);
  }
  const described = await s.agent.call('describe', {});
  assert.equal(column(described, 'public.stash', 'handle').changeable, false);
  assert.deepEqual(
    (await rowsAsText(s.db, 'stash')).map((r) => r.handle),
    ['h1', 'h2'],
  );
});

test('row-security peer: an inserted row must hold null in a key that points to it (A4, A6)', async () => {
  for (const guess of ['hidden', 'nothing-there']) {
    const said = await s.agent.refusal('propose', { table: 'public.orders', reason: 'Probe.', operations: [{ insert: { id: '10', code: guess, v: 'x' } }] });
    assert.match(said, /Operation 1: column "code" must be null in an inserted row: it is part of the foreign key "orders_code_fkey", which points to public\.vault, a table with row-level security enabled/);
    assert.doesNotMatch(said, /violates/);
  }
  assert.equal((await rowsAsText(s.db, 'orders')).length, 2);
});

test('row-security peer: a table such a peer points at cannot be deleted from (A6, D6)', async () => {
  for (const id of ['1', '2']) {
    const said = await s.agent.refusal('propose', { table: 'public.stash', reason: 'Probe who references it.', operations: [{ delete: { id } }] });
    assert.match(said, /^Rows cannot be deleted from public\.stash: the foreign key "notes_stash_handle_fkey" of public\.notes points at it, and public\.notes is a table with row-level security enabled/);
    assert.doesNotMatch(said, /still referenced/);
  }
});

test('row-security peer: row security enabled on a chosen peer after the review stops the apply', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.later', reason: 'Point at another peer.', operations: [{ key: { id: '1' }, set: { peer: 'p2' } }] });
  await s.db.query('ALTER TABLE open_peer ENABLE ROW LEVEL SECURITY');
  try {
    assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
    const status = await s.agent.call('status', { change_id: proposal.change_id });
    assert.equal(status.status, 'stale', JSON.stringify(status));
    assert.match(status.status_reason, /row-level security/);
    assert.equal((await rowsAsText(s.db, 'later'))[0]!.peer, 'p1');
  } finally {
    await s.db.query('ALTER TABLE open_peer DISABLE ROW LEVEL SECURITY');
  }
});

test('row-security peer: row security enabled on a chosen peer after an insert\'s review stops the apply (A4, A6)', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.later', reason: 'Add one.', operations: [{ insert: { id: '2', peer: 'p1', v: 'x' } }] });
  await s.db.query('ALTER TABLE open_peer ENABLE ROW LEVEL SECURITY');
  try {
    assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
    const status = await s.agent.call('status', { change_id: proposal.change_id });
    assert.equal(status.status, 'stale', JSON.stringify(status));
    assert.match(status.status_reason, /Column "peer" of the new row with primary key \["2"\] holds a value, and must now be null: it is part of the foreign key "later_peer_fkey", which points to public\.open_peer, a table with row-level security enabled/);
    assert.equal((await rowsAsText(s.db, 'later')).length, 1);
  } finally {
    await s.db.query('ALTER TABLE open_peer DISABLE ROW LEVEL SECURITY');
  }
});

test('row-security peer: without row security the same key can be changed (control)', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.later', reason: 'Point at another peer.', operations: [{ key: { id: '1' }, set: { peer: 'p2' } }] });
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(status.status, 'applied', status.status_reason);
});
