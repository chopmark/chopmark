// Design section 18, finding 7: a primary key index can carry INCLUDE columns,
// which are stored in the index but are not part of the key (pg_index.indkey
// lists them after the indnkeyatts key columns). Only the key columns count.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE keyed (id integer, payload text, label text, PRIMARY KEY (id) INCLUDE (payload));
INSERT INTO keyed VALUES (1, NULL, 'a'), (2, 'p', 'b');
`;

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.keyed'] });
});

after(async () => {
  await s?.stop();
});

test('INCLUDE columns: describe names only the key column; a change keyed by it alone applies, also to a row whose included column is null', async () => {
  const described = await s.agent.call('describe', {});
  const t = described.tables.find((x: { table: string }) => x.table === 'public.keyed');
  assert.deepEqual(t.primary_key, ['id']);
  assert.equal(t.columns.find((c: { name: string }) => c.name === 'payload').primary_key, undefined);
  const proposal = await s.agent.call('propose', { table: 'public.keyed', reason: 'Relabel.', operations: [{ key: { id: '1' }, set: { label: 'changed' } }] });
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: proposal.change_id })).status, 'applied');
  assert.deepEqual(await rowsAsText(s.db, 'keyed'), [
    { id: '1', payload: null, label: 'changed' },
    { id: '2', payload: 'p', label: 'b' },
  ]);
});
