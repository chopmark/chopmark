// Twin of ../e2e.test.ts on MySQL (engines plan 8.2 (a): "what differs: none, beyond
// fixtures"). End to end over real MCP HTTP, driven only from outside: a scripted MCP client
// describes, reads and proposes; the test approves through the review page's HTTP endpoints
// as a browser would; status becomes applied; the receipt has both parts; the marker row is in
// chopmark.applied; retention removes old decided changes at start.
//
// Bugs these catch: a preview that leaves its transaction open or writes before approval; an
// apply that commits without the marker row, or with a marker of another digest; a receipt
// whose time is not the marker's, whose row digest is not over the cells as stored, or that
// invents a transaction id MySQL never gave; a change view that does not say which engine and
// which server it was reviewed on.
//
// Assumptions: A2, A9, A12, A14, A15, A16 (ASSUMPTIONS.md); A-A1, A-A2 (fragment of group A).

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { connectAgent, startServer } from '../helpers/chopmark.ts';
import { checksum, markers, oneSealedMark, openTransactions, rowsAsText } from './helpers/inspect.ts';
import { changeFiles, PASSPHRASE, startMysqlScenario, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE customers (
  id INT PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  plan VARCHAR(20) NOT NULL,
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)
) ENGINE=InnoDB;
INSERT INTO customers VALUES (41, 'Ada', 'free', '2026-01-01 00:00:00'), (42, 'Grace', 'free', '2026-01-01 00:00:00');
`;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.customers'] });
});

after(async () => {
  await s?.stop();
});

test('end to end (2025-era client): describe, read, propose; a person approves on the page; status is applied; the receipt has both parts', async () => {
  assert.equal(s.agent.client.getProtocolEra(), 'legacy');
  const described = await s.agent.call('describe', {});
  assert.equal(described.tables.length, 1);
  assert.equal(described.tables[0].table, 'app.customers');
  assert.equal(described.tables[0].supported, true);
  assert.deepEqual(described.tables[0].primary_key, ['id']);

  const read = await s.agent.call('read', { sql: 'SELECT id, plan FROM app.customers WHERE id = 42' });
  assert.deepEqual(read.rows, [['42', 'free']]);

  const tableChecksum = await checksum(s.db, 'app.customers');
  const proposal = await s.agent.call('propose', {
    table: 'app.customers',
    reason: 'Customer 42 moved to the pro plan.',
    operations: [{ key: { id: '42' }, set: { plan: 'pro' } }],
  });
  assert.equal(proposal.status, 'pending');
  assert.equal(proposal.review_url, `http://localhost:${s.port}/changes/${proposal.change_id}`);
  const planCell = proposal.rows[0].cells.find((c: any) => c.column === 'plan');
  assert.deepEqual([planCell.before, planCell.after, planCell.kind], ['free', 'pro', 'asked']);

  // Nothing is written before a person approves: the table is byte for byte as it was, no
  // marker, and the preview's transaction is not left open on the server.
  assert.equal((await rowsAsText(s.db, 'app.customers'))[1]!.plan, 'free');
  assert.equal(await checksum(s.db, 'app.customers'), tableChecksum);
  // No marker row for the change; the only row of chopmark.applied is init's sealed mark (DW-1).
  assert.deepEqual(await markers(s.db, proposal.change_id), []);
  const mark = await oneSealedMark(s.db);
  assert.deepEqual((await markers(s.db)).map((m) => m.change_id), [mark.change_id]);
  assert.deepEqual(await openTransactions(s.db, WRITER), []);

  // The page's data says which engine and which server the change was reviewed on (A14).
  const view = await s.browser.changeJson(proposal.change_id);
  assert.equal(view.engine, 'mysql');
  assert.deepEqual(view.database_identity, {
    database: 'app',
    database_oid: '',
    system_identifier: await s.db.value('SELECT @@server_uuid'),
    server_version: await s.db.value('SELECT @@version'),
  });

  const response = await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE);
  assert.equal(response.status, 303);

  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(status.status, 'applied');
  assert.equal((await rowsAsText(s.db, 'app.customers'))[1]!.plan, 'pro');

  // The change's marker, beside the mark, which is unchanged (DW-2).
  const marker = await markers(s.db, proposal.change_id);
  assert.equal(marker.length, 1);
  assert.deepEqual(await oneSealedMark(s.db), mark);
  assert.match((await s.db.value(`SELECT mac FROM chopmark.applied WHERE change_id = '${proposal.change_id}'`)) ?? '', /^[0-9a-f]{64}$/, 'the marker is sealed');
  assert.equal(marker[0]!.change_id, proposal.change_id);
  assert.equal(marker[0]!.approver, 'test reviewer');

  // Authorisation: who approved which digest, how.
  const a = status.receipt.authorisation;
  assert.equal(a.change_id, proposal.change_id);
  assert.equal(a.digest, proposal.digest);
  assert.equal(a.approver, 'test reviewer');
  assert.equal(a.method, 'passphrase');
  assert.match(a.note, /does not prove who/);
  // Execution: no transaction id on MySQL (A15), the marker's time, the row digests read back.
  const e = status.receipt.execution;
  assert.equal(e.outcome, 'applied');
  assert.equal(e.transaction_id, '');
  assert.equal(e.transaction_time, marker[0]!.applied_at);
  assert.match(e.transaction_time, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6}$/);
  assert.equal(e.learned_from, 'commit reply');
  const row = (await rowsAsText(s.db, 'app.customers'))[1]!;
  assert.deepEqual(row, { id: '42', name: 'Grace', plan: 'pro', updated_at: '2026-01-01 00:00:00.000000' });
  const expectedDigest = createHash('sha256').update(JSON.stringify([row.id, row.name, row.plan, row.updated_at])).digest('hex');
  assert.deepEqual(e.row_digests, [{ key: { id: '42' }, digest: expectedDigest }]);
  assert.equal(marker[0]!.digest, proposal.digest);
  assert.deepEqual(await openTransactions(s.db, WRITER), []);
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
    assert.equal(proposal.table, 'app.customers');
    assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
    const status = await modern.call('status', { change_id: proposal.change_id });
    assert.equal(status.status, 'applied');
    assert.equal((await rowsAsText(s.db, 'app.customers'))[0]!.plan, 'team');
    assert.equal((await markers(s.db, proposal.change_id)).length, 1);
  } finally {
    await modern.close();
  }
});

test('retention: at start, decided changes older than the retention period (30 days by default) are removed; pending ones are kept', async () => {
  const pending = await s.agent.call('propose', { table: 'app.customers', reason: 'Left pending.', operations: [{ key: { id: '41' }, set: { name: 'Ada L.' } }] });
  const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
  const files = changeFiles(s.dataDir);
  const applied = files.filter((c) => c.status === 'applied');
  assert.equal(applied.length, 2, 'the two applied changes of the tests before');
  const pendingRecord = files.find((c) => c.id === pending.change_id);
  assert.ok(pendingRecord, 'the pending change has a record');
  for (const change of [applied[0], pendingRecord]) {
    change.updatedAt = old;
    writeFileSync(join(s.dataDir, 'changes', `${change.id}.json`), JSON.stringify(change, null, 2));
  }
  await s.agent.close().catch(() => {});
  await s.server.stop();
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port });
  assert.match(s.server.output(), /\nChanges\n {2}Removed 1 decided change older than 30 days\.\n/);
  const ids = changeFiles(s.dataDir).map((c) => c.id);
  assert.ok(!ids.includes(applied[0].id), 'the old applied change was removed');
  assert.ok(ids.includes(applied[1].id), 'the recent applied change was kept');
  assert.ok(ids.includes(pending.change_id), 'the old pending change was kept');
  s.agent = await connectAgent(s.server.base, s.token);
  assert.equal((await s.agent.call('status', { change_id: pending.change_id })).status, 'pending');
  // Retention removes records only: the markers in the database stay.
  // The two changes' markers, and the mark (DW-3).
  assert.equal((await markers(s.db)).filter((m) => !/^mark-/.test(m.change_id)).length, 2);
  await oneSealedMark(s.db);
});
