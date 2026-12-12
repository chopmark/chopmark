// End to end over real MCP HTTP, driven only from outside: a scripted MCP
// client describes, reads and proposes; the test approves through the review
// page's HTTP endpoints as a browser would; status becomes applied; the
// receipt has both parts.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { connectAgent, startServer } from './helpers/chopmark.ts';
import { changeFiles, PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE customers (
  id integer PRIMARY KEY,
  name text NOT NULL,
  plan text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at := clock_timestamp(); RETURN NEW; END $$;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON customers FOR EACH ROW EXECUTE FUNCTION touch();
INSERT INTO customers VALUES (41, 'Ada', 'free', '2026-01-01 00:00:00+00'), (42, 'Grace', 'free', '2026-01-01 00:00:00+00');
`;

let s: Scenario;

before(async () => {
  s = await startScenario({
    schema: SCHEMA,
    tables: ['public.customers'],
    initArgs: ['--acknowledge-trigger', 'public.customers.set_updated_at', '--automatic', 'public.customers.updated_at'],
  });
});

after(async () => {
  await s?.stop();
});

test('end to end (2025-era client): describe, read, propose; a person approves on the page; status is applied; the receipt has both parts', async () => {
  assert.equal(s.agent.client.getProtocolEra(), 'legacy');
  const described = await s.agent.call('describe', {});
  assert.equal(described.tables[0].table, 'public.customers');
  assert.equal(described.tables[0].supported, true);

  const read = await s.agent.call('read', { sql: 'SELECT id, plan FROM public.customers WHERE id = 42' });
  assert.deepEqual(read.rows, [['42', 'free']]);

  const proposal = await s.agent.call('propose', {
    table: 'public.customers',
    reason: 'Customer 42 moved to the pro plan.',
    operations: [{ key: { id: '42' }, set: { plan: 'pro' } }],
  });
  assert.equal(proposal.status, 'pending');
  assert.equal(proposal.review_url, `http://localhost:${s.port}/changes/${proposal.change_id}`);
  const planCell = proposal.rows[0].cells.find((c: any) => c.column === 'plan');
  assert.deepEqual([planCell.before, planCell.after, planCell.kind], ['free', 'pro', 'asked']);

  // Nothing is written before a person approves.
  assert.equal((await rowsAsText(s.db, 'customers'))[1]!.plan, 'free');

  const response = await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE);
  assert.equal(response.status, 303);

  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(status.status, 'applied');
  assert.equal((await rowsAsText(s.db, 'customers'))[1]!.plan, 'pro');

  const marker = await s.db.query('SELECT change_id, digest, approver, xact_id::text AS xact_id, applied_at::text AS applied_at FROM chopmark.applied');
  assert.equal(marker.rows.length, 1);

  // Authorisation: who approved which digest, how.
  const a = status.receipt.authorisation;
  assert.equal(a.change_id, proposal.change_id);
  assert.equal(a.digest, proposal.digest);
  assert.equal(a.approver, 'test reviewer');
  assert.equal(a.method, 'passphrase');
  assert.match(a.note, /does not prove who/);
  // Execution: transaction id, time, the row digests read back.
  const e = status.receipt.execution;
  assert.equal(e.outcome, 'applied');
  assert.equal(e.transaction_id, marker.rows[0].xact_id);
  assert.equal(e.transaction_time, marker.rows[0].applied_at);
  assert.equal(e.learned_from, 'commit reply');
  const row = (await rowsAsText(s.db, 'customers'))[1]!;
  const expectedDigest = createHash('sha256').update(JSON.stringify([row.id, row.name, row.plan, row.updated_at])).digest('hex');
  assert.deepEqual(e.row_digests, [{ key: { id: '42' }, digest: expectedDigest }]);
  assert.equal(marker.rows[0].digest, proposal.digest);
});

test('end to end (2026-era client negotiating the protocol): the same tools work', async () => {
  const modern = await connectAgent(s.server.base, s.token, 'auto');
  try {
    assert.equal(modern.client.getProtocolEra(), 'modern');
    const tools = await modern.client.listTools();
    assert.deepEqual(tools.tools.map((t) => t.name).sort(), ['describe', 'propose', 'propose_undo', 'read', 'status']);
    const proposal = await modern.call('propose', {
      table: 'customers',
      reason: 'Customer 41 moved to the team plan.',
      operations: [{ key: { id: '41' }, set: { plan: 'team' } }],
    });
    assert.equal(proposal.status, 'pending');
    assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
    const status = await modern.call('status', { change_id: proposal.change_id });
    assert.equal(status.status, 'applied');
    assert.equal((await rowsAsText(s.db, 'customers'))[0]!.plan, 'team');
  } finally {
    await modern.close();
  }
});

test('retention: at start, decided changes older than the retention period (30 days by default) are removed; pending ones are kept', async () => {
  const pending = await s.agent.call('propose', { table: 'public.customers', reason: 'Left pending.', operations: [{ key: { id: '41' }, set: { name: 'Ada L.' } }] });
  const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
  const files = changeFiles(s.dataDir);
  const applied = files.filter((c) => c.status === 'applied');
  assert.ok(applied.length >= 1);
  for (const change of [applied[0], files.find((c) => c.id === pending.change_id)]) {
    change.updatedAt = old;
    writeFileSync(join(s.dataDir, 'changes', `${change.id}.json`), JSON.stringify(change, null, 2));
  }
  await s.server.stop();
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port });
  assert.match(s.server.output(), /Removed 1 decided change\(s\) older than 30 days\./);
  const ids = changeFiles(s.dataDir).map((c) => c.id);
  assert.ok(!ids.includes(applied[0].id), 'the old applied change was removed');
  assert.ok(ids.includes(pending.change_id), 'the old pending change was kept');
  await s.agent.close().catch(() => {});
  s.agent = await connectAgent(s.server.base, s.token);
  assert.equal((await s.agent.call('status', { change_id: pending.change_id })).status, 'pending');
});
