// Design section 22.6: a standby server is never the judge. Every connection that
// can write, and every recovery connection, asks pg_is_in_recovery() with the
// identity check. On a standby, serve start, preview and apply refuse and say so;
// recovery leaves the change unknown and tries again, and never records "not
// applied" from a standby's answer.
//
// The standby is real: pg_basebackup of the scenario's cluster, streaming from
// it. It has the same system identifier, database and installation id, so only
// the new check tells it from the primary. Chopmark reaches the database through
// a proxy that the test points at one server or the other.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { Browser, connectAgent, runCli, startServer, waitFor } from './helpers/chopmark.ts';
import { PG_BIN, freePort } from './helpers/cluster.ts';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario, unwrapped } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id integer PRIMARY KEY, v text);
INSERT INTO t VALUES (1, 'one'), (2, 'two'), (3, 'three');
`;
const SERVE_ENV = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200', CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '60000' };

let s: Scenario;
let standbyData: string;
let standbyPort: number;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.t'], viaProxy: true, serveEnv: SERVE_ENV });
  standbyData = join(s.cluster.dir, 'standby');
  // Over the primary's socket, where the cluster's owner logs in without a password.
  execFileSync(join(PG_BIN, 'pg_basebackup'), ['-D', standbyData, '-h', s.cluster.dir, '-p', String(s.cluster.port), '-U', 'owner', '-R', '-X', 'stream', '-c', 'fast', '--no-sync'], {
    stdio: 'ignore',
  });
  standbyPort = await freePort();
  const started = spawnSync(
    join(PG_BIN, 'pg_ctl'),
    ['-D', standbyData, '-l', join(s.cluster.dir, 'standby.log'), '-w', '-t', '60', '-o', `-p ${standbyPort} -k ${s.cluster.dir} -c listen_addresses=127.0.0.1 -c fsync=off`, 'start'],
    { stdio: 'ignore' },
  );
  assert.equal(started.status, 0, 'the standby did not start');
});

after(async () => {
  if (standbyData) spawnSync(join(PG_BIN, 'pg_ctl'), ['-D', standbyData, '-m', 'immediate', '-w', '-t', '30', 'stop'], { stdio: 'ignore' });
  await s?.stop();
});

async function onStandby<T>(run: () => Promise<T>): Promise<T> {
  s.proxy!.retarget(standbyPort);
  try {
    return await run();
  } finally {
    s.proxy!.retarget(s.cluster.port);
  }
}

async function propose(id: string, v: string): Promise<string> {
  const proposal = await s.agent.call('propose', { table: 'public.t', reason: 'Change v.', operations: [{ key: { id }, set: { v } }] });
  return proposal.change_id;
}

test('standby: it really is one, with the primary\'s data', async () => {
  const client = new pg.Client({ connectionString: s.cluster.ownerUrl('app').replace(`:${s.cluster.port}/`, `:${standbyPort}/`) });
  await client.connect();
  try {
    assert.equal((await client.query('SELECT pg_is_in_recovery()::text AS r')).rows[0].r, 'true');
    assert.equal((await client.query('SELECT count(*)::text AS n FROM chopmark.installation')).rows[0].n, '1');
  } finally {
    await client.end();
  }
});

test('standby: propose refuses on a standby and says so', async () => {
  const said = await onStandby(() => s.agent.refusal('propose', { table: 'public.t', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'uno' } }] }));
  assert.match(said, /is a standby server \(Postgres says it is in recovery\)/);
  assert.match(said, /Nothing was proposed/);
});

test('standby: apply on a standby refuses, says so, and writes nothing', async () => {
  const id = await propose('1', 'uno');
  const status = await onStandby(async () => {
    assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
    return s.agent.call('status', { change_id: id });
  });
  assert.equal(status.status, 'not applied', JSON.stringify(status));
  assert.match(status.status_reason, /is a standby server/);
  assert.equal((await rowsAsText(s.db, 't'))[0]!.v, 'one');
});

test('standby: recovery never records "not applied" from a standby; the change stays unknown until the primary answers', async () => {
  const id = await propose('2', 'dos');
  // The COMMIT is held on its way to the primary: apply loses the reply, and the
  // primary's transaction stays open, so the standby has no marker for it.
  const fired = s.proxy!.arm('COMMIT', 'hold');
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  await fired;
  s.proxy!.retarget(standbyPort);
  try {
    // Recovery runs every 300 ms, now against the standby.
    await new Promise((r) => setTimeout(r, 3_000));
    const status = await s.agent.call('status', { change_id: id });
    assert.equal(status.status, 'unknown', JSON.stringify(status));
    assert.match(status.status_reason, /is a standby server/);
    // The primary commits the held transaction.
    s.proxy!.release('forward');
    await new Promise((r) => setTimeout(r, 1_000));
    assert.equal((await s.agent.call('status', { change_id: id })).status, 'unknown');
  } finally {
    s.proxy!.retarget(s.cluster.port);
  }
  const final = await waitFor('recovery on the primary', async () => {
    const status = await s.agent.call('status', { change_id: id });
    return status.status === 'unknown' ? undefined : status;
  });
  assert.equal(final.status, 'applied', JSON.stringify(final));
  assert.equal((await rowsAsText(s.db, 't'))[1]!.v, 'dos');
});

test('standby: serve refuses to start on a standby and says so', async () => {
  await s.agent.close().catch(() => {});
  await s.server.stop();
  try {
    const refused = await onStandby(() =>
      runCli(['serve', '--dir', s.dataDir, '--port', String(s.port)], { cwd: s.projectDir, timeoutMs: 8_000, env: SERVE_ENV }).catch((error: Error) => ({ code: -1, stdout: '', stderr: String(error) })),
    );
    if (refused.code === -1) assert.fail(`serve started on a standby: ${refused.stderr.slice(0, 300)}`);
    assert.equal(refused.code, 1, refused.stdout + refused.stderr);
    assert.match(unwrapped(refused.stderr), /is a standby server/);
    assert.match(unwrapped(refused.stderr), /Connect it to the primary/);
  } finally {
    s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port, env: SERVE_ENV });
    s.agent = await connectAgent(s.server.base, s.token);
    s.browser = await Browser.unlocked(s.port, PASSPHRASE);
  }
  // On the primary, a change applies.
  const id = await propose('3', 'tres');
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: id })).status, 'applied');
});

test('standby: init refuses a standby', async () => {
  const url = s.appUrl.replace(`:${s.cluster.port}/`, `:${standbyPort}/`);
  const result = await runCli(['init', '--dir', join(s.projectDir, 'on-standby'), '--role-prefix', 'standby', '--tables', 'public.t', '--apply'], {
    cwd: s.projectDir,
    env: { CHOPMARK_DATABASE_URL: url, CHOPMARK_PASSPHRASE: PASSPHRASE },
  });
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.match(unwrapped(result.stderr), /is a standby server/);
  assert.match(unwrapped(result.stderr), /Run init against the primary/);
});
