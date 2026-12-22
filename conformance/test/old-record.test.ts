// Design section 23, D1 and D9: a pending record made by release 0.2.0 must stay
// approvable with its stored digest. Such a record has no `action` (it is an update),
// and its digest was computed over the fields release 0.2 covered. The first test
// writes such a record from one this build made, as release 0.2 would have written it;
// the second, run only when CHOPMARK_TEST_EARLIER_COMMAND names a release 0.2 build,
// makes the record with that build itself.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Browser, connectAgent, startServer } from './helpers/chopmark.ts';
import { PASSPHRASE, changeFiles, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE customers (id integer PRIMARY KEY, plan text, note text);
INSERT INTO customers VALUES (1, 'free', 'a'), (2, 'free', 'b');
CREATE TABLE measured (id integer PRIMARY KEY, a integer NOT NULL, b text);
INSERT INTO measured VALUES (1, 10, 'x');
CREATE SEQUENCE planned;
CREATE FUNCTION planned_bump() RETURNS integer LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN PERFORM nextval('planned'); RETURN 1; END $$;
`;

/** The fields release 0.2's change digest covered (interface section 10). */
const DIGESTED_0_2 = ['format', 'id', 'kind', 'undoOf', 'createdAt', 'database', 'table', 'reason', 'shape', 'columns', 'primaryKey', 'operations', 'rows'];

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, sorted((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

function digest(record: Record<string, unknown>): string {
  const content = Object.fromEntries(DIGESTED_0_2.filter((k) => k in record).map((k) => [k, record[k]]));
  return createHash('sha256').update(JSON.stringify(sorted(content))).digest('hex');
}

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.customers', 'public.measured'] });
});

after(async () => {
  await s?.stop();
});

async function restart(): Promise<void> {
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port });
  s.agent = await connectAgent(s.server.base, s.token);
  s.browser = await Browser.unlocked(s.port, PASSPHRASE);
}

test('old record: a pending update in release 0.2 form, with its 0.2 digest, is approved and applied', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.customers', reason: 'Upgrade.', operations: [{ key: { id: '1' }, set: { plan: 'pro' } }] });
  await s.agent.close();
  await s.server.stop();
  const path = join(s.dataDir, 'changes', `${proposal.change_id}.json`);
  const record = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(record.action, 'update');
  delete record.action;
  // Release 0.2 kept no statistics objects in the shape (design section 23.16, S1).
  assert.deepEqual(record.shape.statistics, []);
  delete record.shape.statistics;
  for (const row of record.rows) assert.ok(!('filled' in row), 'an update row has no fill notes');
  record.digest = digest(record);
  assert.notEqual(record.digest, proposal.digest, 'the digest now covers the action');
  writeFileSync(path, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
  await restart();
  const view = await s.browser.changeJson(proposal.change_id);
  assert.equal(view.digest, record.digest);
  assert.equal(view.action, 'update', 'a record without an action is an update');
  const page = await s.browser.open(proposal.change_id);
  // The page reads it as an update too: its title and Chopmark's summary (design section 26.6).
  assert.match(page.html, /<h2 class="d-title" id="dTitle" tabindex="-1" data-action="update">Update 1 row in <span class="mono"><span class="name">public\.<wbr>customers<\/span><\/span><\/h2><p class="d-sub">Changes <b class="mono"><span class="name">plan<\/span><\/b>\. Nothing else changes\.<\/p>/);
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(status.status, 'applied', status.status_reason);
  assert.equal((await rowsAsText(s.db, 'customers'))[0]!.plan, 'pro');
  const saved = changeFiles(s.dataDir).find((c) => c.id === proposal.change_id);
  assert.ok(!('action' in saved), 'saving the outcome does not add an action to the record');
  assert.ok(!('statistics' in saved.shape), 'nor statistics to its shape');
  assert.equal(saved.digest, record.digest);
});

test('old record: a statistics object with a user function, made after a release 0.2 review, stops the apply by the support check', async () => {
  // A record in release 0.2 form has no statistics in its shape, so the shape cannot
  // show the new object; the support check at apply refuses it before anything plans a
  // query on the table (design section 23.16, S1).
  const proposal = await s.agent.call('propose', { table: 'public.measured', reason: 'Change b.', operations: [{ key: { id: '1' }, set: { b: 'y' } }] });
  await s.agent.close();
  await s.server.stop();
  const path = join(s.dataDir, 'changes', `${proposal.change_id}.json`);
  const record = JSON.parse(readFileSync(path, 'utf8'));
  delete record.action;
  delete record.shape.statistics;
  record.digest = digest(record);
  writeFileSync(path, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
  await restart();
  await s.db.query('CREATE STATISTICS measured_s ON (a + planned_bump()), b FROM measured');
  const counter = async () => (await s.db.query("SELECT last_value::text || '/' || is_called::text AS v FROM planned")).rows[0].v;
  const before = await counter();
  try {
    assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
    const status = await s.agent.call('status', { change_id: proposal.change_id });
    assert.ok(['stale', 'not applied'].includes(status.status), `${status.status}: ${status.status_reason}`);
    assert.match(status.status_reason, /statistics measured_s runs public\.planned_bump\(\), which is not built into Postgres/);
    assert.equal(await counter(), before, 'planned_bump() ran');
    assert.equal((await rowsAsText(s.db, 'measured'))[0]!.b, 'x');
  } finally {
    await s.db.query('DROP STATISTICS measured_s');
  }
});

const EARLIER = process.env.CHOPMARK_TEST_EARLIER_COMMAND?.trim();

test('old record: a change proposed by a release 0.2 build is approved and applied by this one', { skip: !EARLIER && 'CHOPMARK_TEST_EARLIER_COMMAND is not set' }, async () => {
  const current = process.env.CHOPMARK_TEST_COMMAND;
  await s.agent.close();
  await s.server.stop();
  process.env.CHOPMARK_TEST_COMMAND = EARLIER!;
  // Release 0.2 granted the writer SELECT and UPDATE only, and refuses anything more.
  await s.db.query('REVOKE INSERT, DELETE ON customers, measured FROM chopmark_writer');
  let id = '';
  try {
    await restart();
    const proposal = await s.agent.call('propose', { table: 'public.customers', reason: 'Upgrade.', operations: [{ key: { id: '2' }, set: { plan: 'pro' } }] });
    id = proposal.change_id;
    assert.ok(!('action' in proposal), 'made by release 0.2');
    await s.agent.close();
    await s.server.stop();
  } finally {
    if (current === undefined) delete process.env.CHOPMARK_TEST_COMMAND;
    else process.env.CHOPMARK_TEST_COMMAND = current;
    await s.db.query('GRANT INSERT, DELETE ON customers, measured TO chopmark_writer');
  }
  const record = changeFiles(s.dataDir).find((c) => c.id === id);
  assert.equal(record.digest, digest(record), 'the digest of a 0.2 record is as this test computes it');
  assert.ok(!('statistics' in record.shape), 'release 0.2 kept no statistics in the shape');
  await restart();
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: id });
  assert.equal(status.status, 'applied', status.status_reason);
  assert.equal((await rowsAsText(s.db, 'customers'))[1]!.plan, 'pro');
});
