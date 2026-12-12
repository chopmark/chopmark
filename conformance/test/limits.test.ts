// The shape rules of propose (section 3) and the constraint handling of section 5:
// deferred constraints, composite keys, one operation per row, the row limit,
// the image size limit, and exact primary key texts.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE slots (id integer PRIMARY KEY, code text NOT NULL, CONSTRAINT slots_code_unique UNIQUE (code) DEFERRABLE INITIALLY DEFERRED);
INSERT INTO slots VALUES (1, 'a'), (2, 'b'), (3, 'c');
CREATE TABLE pairs (a integer, b text, v text, PRIMARY KEY (a, b));
INSERT INTO pairs VALUES (1, 'x', 'one-x'), (1, 'y', 'one-y'), (2, 'x', 'two-x');
CREATE TABLE many (id integer PRIMARY KEY, v text);
INSERT INTO many SELECT g, 'v' FROM generate_series(1, 600) g;
CREATE TABLE blobs (id integer PRIMARY KEY, body text);
INSERT INTO blobs VALUES (1, repeat('x', 30000)), (2, 'small');
`;

let s: Scenario;

before(async () => {
  s = await startScenario({
    schema: SCHEMA,
    tables: ['public.slots', 'public.pairs', 'public.many', 'public.blobs'],
    serveEnv: { CHOPMARK_LIMIT_MAX_IMAGE_BYTES: '20000', CHOPMARK_LIMIT_READ_MAX_ROWS: '100', CHOPMARK_LIMIT_READ_TIMEOUT_MS: '500' },
  });
});

after(async () => {
  await s?.stop();
});

test('deferred constraint that fails at commit time: the change is not applied and says why', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.slots', reason: 'Give slot 1 code z.', operations: [{ key: { id: '1' }, set: { code: 'z' } }] });
  // Another session takes the code for a different row; the target row is untouched, so this is not stale.
  await s.db.query("UPDATE slots SET code = 'z' WHERE id = 2");
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(status.status, 'not applied');
  assert.match(status.status_reason, /duplicate key value violates unique constraint "slots_code_unique"/);
  assert.deepEqual((await rowsAsText(s.db, 'slots')).map((r) => r.code), ['a', 'z', 'c']);
  assert.equal((await s.db.query('SELECT 1 FROM chopmark.applied WHERE change_id = $1', [proposal.change_id])).rowCount, 0);
});

test('deferred constraint that would fail at commit time is caught in the preview and the proposal is refused', async () => {
  const refusal = await s.agent.refusal('propose', { table: 'public.slots', reason: 'Collide.', operations: [{ key: { id: '3' }, set: { code: 'a' } }] });
  assert.match(refusal, /The database refused the change in the preview: duplicate key value violates unique constraint "slots_code_unique"/);
});

test('composite primary key: a change addressed by both key columns applies; a key missing a column is refused', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.pairs', reason: 'Fix one-y.', operations: [{ key: { a: '1', b: 'y' }, set: { v: 'ONE-Y' } }] });
  assert.deepEqual(proposal.rows[0].key, { a: '1', b: 'y' });
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: proposal.change_id })).status, 'applied');
  assert.deepEqual((await rowsAsText(s.db, 'pairs', 'a, b')).map((r) => r.v), ['one-x', 'ONE-Y', 'two-x']);
  const refusal = await s.agent.refusal('propose', { table: 'public.pairs', reason: 'Half a key.', operations: [{ key: { a: '1' }, set: { v: 'no' } }] });
  assert.match(refusal, /the key must give every primary key column of public\.pairs: \(a, b\)/);
});

test('two operations on the same row are rejected', async () => {
  const refusal = await s.agent.refusal('propose', {
    table: 'public.pairs',
    reason: 'Twice.',
    operations: [
      { key: { a: '2', b: 'x' }, set: { v: 'first' } },
      { key: { b: 'x', a: '2' }, set: { v: 'second' } },
    ],
  });
  assert.match(refusal, /Two operations name the same row/);
});

test('more than 500 rows are rejected; exactly 500 are accepted', async () => {
  const ops = (n: number) => Array.from({ length: n }, (_, i) => ({ key: { id: String(i + 1) }, set: { v: 'w' } }));
  const refusal = await s.agent.refusal('propose', { table: 'public.many', reason: 'Too many.', operations: ops(501) });
  assert.match(refusal, /A change may touch at most 500 rows; this one has 501 operations/);
  const proposal = await s.agent.call('propose', { table: 'public.many', reason: 'Exactly the limit.', operations: ops(500) });
  assert.equal(proposal.counts.rows, 500);
});

test('image size limit: a change whose before and after images exceed the limit is refused', async () => {
  const refusal = await s.agent.refusal('propose', { table: 'public.blobs', reason: 'Edit the big one.', operations: [{ key: { id: '1' }, set: { body: 'short now' } }] });
  // Design section 15.1, finding 9: the limit is enforced while the rows arrive, so the exact size may not be known.
  assert.match(refusal, /The before and after images of this change are (\d+ bytes, )?more than the limit of 20000/);
  const ok = await s.agent.call('propose', { table: 'public.blobs', reason: 'Edit the small one.', operations: [{ key: { id: '2' }, set: { body: 'tiny' } }] });
  assert.equal(ok.status, 'pending');
});

test('primary keys must be the exact text: "01" does not address the row whose key is 1', async () => {
  const refusal = await s.agent.refusal('propose', { table: 'public.slots', reason: 'Loose key.', operations: [{ key: { id: '01' }, set: { code: 'q' } }] });
  assert.match(refusal, /No row of public\.slots has exactly the primary key text \["01"\]/);
  const missing = await s.agent.refusal('propose', { table: 'public.slots', reason: 'No such row.', operations: [{ key: { id: '999' }, set: { code: 'q' } }] });
  assert.match(missing, /No row of public\.slots has exactly the primary key text \["999"\]/);
});

test('a value Postgres cannot accept for the column is refused in the preview with the database message', async () => {
  const refusal = await s.agent.refusal('propose', { table: 'public.pairs', reason: 'Bad key type.', operations: [{ key: { a: 'one', b: 'x' }, set: { v: 'no' } }] });
  assert.match(refusal, /invalid input syntax for type integer: "one"/);
});

test('a reason is required, and the reason is one sentence of at most 500 characters', async () => {
  assert.match(await s.agent.refusal('propose', { table: 'public.slots', reason: '  ', operations: [{ key: { id: '3' }, set: { code: 'q' } }] }), /Give one sentence of reason/);
  assert.match(
    await s.agent.refusal('propose', { table: 'public.slots', reason: 'x'.repeat(501), operations: [{ key: { id: '3' }, set: { code: 'q' } }] }),
    /The reason is longer than 500 characters/,
  );
});

test('read has a size limit: past the row limit it returns the first rows and says it was cut', async () => {
  const read = await s.agent.call('read', { sql: 'SELECT id FROM public.many ORDER BY id' });
  assert.equal(read.rows.length, 100);
  assert.equal(read.truncated, true);
  assert.deepEqual(read.rows[99], ['100']);
  assert.match(read.note, /Only the first 100 rows are shown/);
});

test('read has a time limit: a query that runs too long is cancelled', async () => {
  const refusal = await s.agent.refusal('read', { sql: 'SELECT pg_sleep(5)' });
  assert.match(refusal, /canceling statement due to statement timeout/);
});
