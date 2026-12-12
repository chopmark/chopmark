// Design section 17 (third review), findings 4 and 5:
//   4. propose_undo checks its reason as propose does: text, not empty, at most
//      500 characters; anything else is refused and keeps no record.
//   5. init --replace when an existing role holds a grant on a sequence: the
//      review says the REVOKE init writes for it ("ON TABLE") is rejected by
//      Postgres. This test asks Postgres.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { connectAgent, runCli, startServer } from './helpers/chopmark.ts';
import { PASSPHRASE, changeFiles, startScenario, tokenFrom, type Scenario } from './helpers/scenario.ts';
import { join } from 'node:path';

const SCHEMA = `
CREATE TABLE plans (id integer PRIMARY KEY, name text NOT NULL);
INSERT INTO plans VALUES (1, 'free'), (2, 'pro');
CREATE SEQUENCE public.plan_numbers;
`;

let s: Scenario;
let applied: string;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.plans'] });
  applied = (await s.agent.call('propose', { table: 'public.plans', reason: 'Rename the free plan.', operations: [{ key: { id: '1' }, set: { name: 'starter' } }] })).change_id;
  assert.equal((await s.browser.decide(applied, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: applied })).status, 'applied');
});

after(async () => {
  await s?.stop();
});

test('propose_undo refuses a reason that propose would refuse, and keeps no record', async () => {
  const before = changeFiles(s.dataDir).length;
  const accepted: string[] = [];
  for (const [what, reason, said] of [
    ['a reason of 3 MiB', 'x'.repeat(3 * 1024 * 1024), /The reason is longer than 500 characters/],
    ['a reason of 501 characters', 'y'.repeat(501), /The reason is longer than 500 characters/],
    ['a reason that is a number', 42, /Give one sentence of reason/],
    ['a reason that is an object', { text: 'undo' }, /Give one sentence of reason/],
    ['a reason of spaces', '   ', /Give one sentence of reason/],
    ['no reason', undefined, /Give one sentence of reason/],
  ] as [string, unknown, RegExp][]) {
    const args: Record<string, unknown> = { change_id: applied };
    if (reason !== undefined) args.reason = reason;
    const result = await s.agent.raw('propose_undo', args);
    if (!result.isError) {
      accepted.push(`${what}: accepted as change ${JSON.parse(result.text).change_id} with a reason of ${JSON.parse(result.text).reason.length} characters`);
      continue;
    }
    assert.match(result.text, said, what);
  }
  assert.deepEqual(accepted, []);
  assert.equal(changeFiles(s.dataDir).length, before, 'a refused undo kept a record');
  // 500 characters, the limit, is accepted.
  const undo = await s.agent.call('propose_undo', { change_id: applied, reason: 'z'.repeat(500) });
  assert.equal(undo.status, 'pending');
});

test('init --replace revokes a grant an existing role holds on a sequence', async (t) => {
  await s.db.query('GRANT USAGE, SELECT ON SEQUENCE public.plan_numbers TO chopmark_reader');
  await s.agent.close();
  await s.server.stop();
  const result = await runCli(
    ['init', '--replace', '--dir', s.dataDir, '--tables', 'public.plans', '--port', String(s.port), '--client', 'claude', '--client-config', join(s.projectDir, '.mcp.json'), '--apply'],
    { cwd: s.projectDir, env: { CHOPMARK_DATABASE_URL: s.appUrl, CHOPMARK_PASSPHRASE: PASSPHRASE } },
  );
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const revoke = result.stdout.split('\n').find((l) => l.includes('"plan_numbers"'));
  assert.match(revoke ?? '', /REVOKE ALL ON (TABLE|SEQUENCE) "public"\."plan_numbers" FROM "chopmark_reader";/, result.stdout);
  const acl = await s.db.query("SELECT coalesce(relacl::text, '') AS acl FROM pg_class WHERE oid = 'public.plan_numbers'::regclass");
  assert.doesNotMatch(acl.rows[0].acl, /chopmark_reader/);
  t.diagnostic(`init ran: ${revoke?.trim()} (exit ${result.code}); the sequence's access list is now ${acl.rows[0].acl}`);
  s.token = tokenFrom(s.projectDir);
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port });
  s.agent = await connectAgent(s.server.base, s.token);
});
