// Design section 16.1, "Identity" (second review, new defect 6 and finding 1):
//   - A missing system identifier on either side is a difference, not a
//     match; if the writer cannot read the system identifier, init grants
//     what is needed or refuses.
//   - Preview reads the identity from the live connection it is using: a
//     preview that reaches another database (here, a proxy sends the new
//     connection elsewhere) is refused, never stamped with the expected one.

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { runCli, startServer } from './helpers/chopmark.ts';
import { createAppDatabase, freePort, startCluster, type Cluster } from './helpers/cluster.ts';
import { PASSPHRASE, changeFiles, startScenario, type Scenario, unwrapped } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE customers (id integer PRIMARY KEY, plan text NOT NULL);
INSERT INTO customers VALUES (1, 'free');
`;

let revoked: Cluster;
let s: Scenario;
let other: Cluster;

before(async () => {
  revoked = await startCluster();
  await createAppDatabase(revoked, 'app', SCHEMA);
  const admin: pg.Client = await revoked.connect('app');
  try {
    await admin.query('REVOKE EXECUTE ON FUNCTION pg_catalog.pg_control_system() FROM PUBLIC');
  } finally {
    await admin.end();
  }
  s = await startScenario({ schema: SCHEMA, tables: ['public.customers'], viaProxy: true });
  other = await startCluster();
  await createAppDatabase(other, 'app', SCHEMA);
});

after(async () => {
  await s?.stop();
  revoked?.stop();
  other?.stop();
});

function init(cluster: Cluster, url: string, name: string, port: number) {
  const project = join(cluster.dir, name);
  mkdirSync(project, { recursive: true });
  return runCli(['init', '--dir', join(project, '.chopmark'), '--role-prefix', name, '--tables', 'public.customers', '--port', String(port), '--apply'], {
    cwd: project,
    env: { CHOPMARK_DATABASE_URL: url, CHOPMARK_PASSPHRASE: PASSPHRASE },
  });
}

test('identity: when the system identifier is not readable by everyone, init as a user who cannot grant it refuses and changes nothing', async () => {
  const result = await init(revoked, revoked.url('app_owner', 'app-owner-password', 'app'), 'cannot', await freePort());
  if (result.code === 0) {
    const config = JSON.parse(readFileSync(join(revoked.dir, 'cannot', '.chopmark', 'config.json'), 'utf8'));
    assert.fail(`init went on; the configuration records systemIdentifier = ${JSON.stringify(config.database.systemIdentifier)}`);
  }
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.match(unwrapped(result.stdout + result.stderr), /system identifier/);
  assert.match(unwrapped(result.stdout + result.stderr), /Nothing was changed/);
  const admin: pg.Client = await revoked.connect('app');
  try {
    assert.equal((await admin.query("SELECT count(*)::text AS n FROM pg_roles WHERE rolname LIKE 'cannot\\_%'")).rows[0].n, '0');
  } finally {
    await admin.end();
  }
});

test('identity: init as a user who can grant it lets the writer read the system identifier, records it, and serve starts', async () => {
  const port = await freePort();
  const result = await init(revoked, revoked.ownerUrl('app'), 'can', port);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /GRANT EXECUTE ON FUNCTION pg_catalog\.pg_control_system\(\) TO "can_writer"/);
  const dir = join(revoked.dir, 'can', '.chopmark');
  const config = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
  assert.match(String(config.database.systemIdentifier), /^\d+$/);
  const server = await startServer({ cwd: join(revoked.dir, 'can'), dir, port });
  await server.stop();
});

test('identity: a preview whose connection reaches another database is refused and leaves no change', async () => {
  // The other cluster gets the same roles, with the same passwords, and its own chopmark schema.
  const project = join(other.dir, 'project');
  mkdirSync(project);
  const setup = await runCli(['init', '--dir', join(project, '.chopmark'), '--tables', 'public.customers', '--apply'], {
    cwd: project,
    env: { CHOPMARK_DATABASE_URL: other.url('app_owner', 'app-owner-password', 'app'), CHOPMARK_PASSPHRASE: PASSPHRASE },
  });
  assert.equal(setup.code, 0, setup.stdout + setup.stderr);
  const config = JSON.parse(readFileSync(join(s.dataDir, 'config.json'), 'utf8'));
  const admin: pg.Client = await other.connect('app');
  try {
    for (const url of [config.readerUrl, config.writerUrl]) {
      const parsed = new URL(url);
      await admin.query(`ALTER ROLE ${decodeURIComponent(parsed.username)} PASSWORD '${decodeURIComponent(parsed.password)}'`);
    }
  } finally {
    await admin.end();
  }
  const before = changeFiles(s.dataDir).length;
  s.proxy!.retarget(other.port);
  try {
    const result = await s.agent.raw('propose', { table: 'public.customers', reason: 'Customer 1 moves to pro.', operations: [{ key: { id: '1' }, set: { plan: 'pro' } }] });
    assert.equal(result.isError, true, `the preview on the other database was accepted: ${result.text.slice(0, 300)}`);
    assert.match(result.text, /not the database Chopmark was set up for/);
    assert.equal(changeFiles(s.dataDir).length, before);
  } finally {
    s.proxy!.retarget(s.cluster.port);
  }
});
