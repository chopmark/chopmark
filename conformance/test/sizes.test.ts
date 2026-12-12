// Design section 15.1, finding 9: a huge reply from the database must not make
// Chopmark hold it all. Two ways to provoke one, from outside:
//   - an agent's query whose error message holds a 20 MB string;
//   - a preview whose rows are far over the image size limit.
// The checks are on behaviour and on how much was read: the refusal is short,
// and (through the test's proxy) Chopmark stops reading a too-large preview
// instead of taking it all in.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE blobs (id integer PRIMARY KEY, body text);
INSERT INTO blobs VALUES (1, repeat('y', 30000000)), (2, 'small');
`;

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.blobs'], viaProxy: true, serveEnv: { CHOPMARK_LIMIT_MAX_IMAGE_BYTES: '100000' } });
});

after(async () => {
  await s?.stop();
});

test('finding 9: an error message of 20 MB is cut to a bounded size, keeps its SQLSTATE, and says it was cut', async (t) => {
  const started = s.proxy!.bytesToClient();
  const { isError, text } = await s.agent.raw('read', { sql: "SELECT repeat('x', 20000000)::integer" });
  assert.equal(isError, true);
  t.diagnostic(`refusal length: ${text.length} characters`);
  assert.ok(text.length < 100_000, `the refusal is ${text.length} characters long`);
  assert.match(text, /invalid input syntax for type integer/);
  assert.match(text, /SQLSTATE 22P02/);
  assert.match(text, /cut/);
  // The connection stayed usable: the same agent can read again at once.
  assert.deepEqual((await s.agent.call('read', { sql: 'SELECT 1' })).rows, [['1']]);
  assert.ok(s.proxy!.bytesToClient() > started, 'the proxy saw the reply');
});

test('finding 9: a preview over the image size limit is refused while the rows arrive; Chopmark stops reading the 30 MB row', async (t) => {
  const started = s.proxy!.bytesToClient();
  const refusal = await s.agent.refusal('propose', { table: 'public.blobs', reason: 'Shorten the big one.', operations: [{ key: { id: '1' }, set: { body: 'short' } }] });
  const read = s.proxy!.bytesToClient() - started;
  t.diagnostic(`bytes delivered to Chopmark during the refused preview: ${read}`);
  assert.match(refusal, /more than the limit of 100000/);
  assert.ok(read < 16 * 1024 * 1024, `Chopmark took ${read} bytes of the 30 MB row before refusing`);
  // A small change still works.
  const ok = await s.agent.call('propose', { table: 'public.blobs', reason: 'Edit the small one.', operations: [{ key: { id: '2' }, set: { body: 'tiny' } }] });
  assert.equal(ok.status, 'pending');
});
