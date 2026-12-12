// Design section 18, last paragraph: the table of database objects in the
// interface document (section 7) says, for every kind of object that can run
// code or widen reach when a row of a chosen table is read or updated, whether
// Chopmark refuses it, shows it, or documents it as out of scope. The other
// test files prove most rows; this one proves the rows they did not cover.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE measurements (id integer, k integer, v text, PRIMARY KEY (id, k)) PARTITION BY LIST (k);
CREATE TABLE measurements_1 PARTITION OF measurements FOR VALUES IN (1);
INSERT INTO measurements VALUES (1, 1, 'a');
CREATE MATERIALIZED VIEW measured AS SELECT id, v FROM measurements;
CREATE TABLE switched (id integer PRIMARY KEY, v text);
INSERT INTO switched VALUES (1, 'a');
CREATE FUNCTION keep_row() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
`;

let s: Scenario;
let described: any;

before(async () => {
  s = await startScenario({
    schema: SCHEMA,
    tables: ['public.measurements', 'public.measurements_1', 'public.measured', 'public.switched'],
  });
  described = await s.agent.call('describe', {});
});

after(async () => {
  await s?.stop();
});

function reasons(name: string): string[] {
  return described.tables.find((t: { table: string }) => t.table === name).reasons;
}

test('object kinds: a partitioned table, a partition and a materialized view are unsupported, each with its reason; reading the partitioned table reads its partitions, which are its rows', async () => {
  assert.ok(reasons('public.measurements').some((r) => /it is a partitioned table/.test(r)), JSON.stringify(reasons('public.measurements')));
  assert.ok(reasons('public.measurements_1').some((r) => /it is a partition of another table/.test(r)), JSON.stringify(reasons('public.measurements_1')));
  assert.ok(reasons('public.measured').some((r) => /it is a materialized view/.test(r)), JSON.stringify(reasons('public.measured')));
  const read = await s.agent.call('read', { sql: 'SELECT id, k, v FROM public.measurements' });
  assert.deepEqual(read.rows, [['1', '1', 'a']]);
});

test('object kinds: a trigger added after the preview, even one left disabled, changes the table\'s stored shape, so the change is stale and nothing is written', async () => {
  // Design section 21.1: a disabled trigger counts too, since it can be enabled at any time.
  const proposal = await s.agent.call('propose', { table: 'public.switched', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'b' } }] });
  await s.db.query('CREATE TRIGGER keep_row BEFORE UPDATE ON switched FOR EACH ROW EXECUTE FUNCTION keep_row()');
  await s.db.query('ALTER TABLE switched DISABLE TRIGGER keep_row');
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(status.status, 'stale', status.status_reason);
  assert.match(status.status_reason, /the table triggers changed/);
  assert.deepEqual(await rowsAsText(s.db, 'switched'), [{ id: '1', v: 'a' }]);
});
