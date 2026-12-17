// Design section 16.1, "Identity" (second review, new defect 10):
//   - init --replace takes the same lock as serve and refuses while a server
//     is running on the directory;
//   - folders moved aside get unique names;
//   - the local moves are prepared before any SQL is committed, so a move
//     that cannot be made leaves the database as it was.

import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { Browser, connectAgent, runCli, startServer } from './helpers/chopmark.ts';
import { APP_OWNER, APP_OWNER_PASSWORD, createAppDatabase, freePort, startCluster, type Cluster } from './helpers/cluster.ts';
import { PASSPHRASE, tokenFrom, unwrapped } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE customers (id integer PRIMARY KEY, plan text NOT NULL);
INSERT INTO customers VALUES (1, 'free');
`;

let cluster: Cluster;
let appUrl: string;
let project: string;
let dir: string;
let port: number;

before(async () => {
  cluster = await startCluster();
  appUrl = await createAppDatabase(cluster, 'app', SCHEMA);
  project = join(cluster.dir, 'project');
  mkdirSync(project);
  dir = join(project, '.chopmark');
  port = await freePort();
  const first = await init(appUrl);
  assert.equal(first.code, 0, first.stdout + first.stderr);
  for (const name of ['copy1', 'copy2']) {
    const admin: pg.Client = await cluster.connect();
    try {
      await admin.query(`CREATE DATABASE ${name} OWNER ${APP_OWNER} TEMPLATE app`);
    } finally {
      await admin.end();
    }
  }
});

after(() => {
  try {
    chmodSync(dir, 0o700);
  } catch {
    // already as it was
  }
  cluster?.stop();
});

function init(url: string, extra: string[] = []) {
  return runCli(['init', '--dir', dir, '--tables', 'public.customers', '--port', String(port), '--client', 'claude', '--client-config', join(project, '.mcp.json'), '--apply', ...extra], {
    cwd: project,
    env: { CHOPMARK_DATABASE_URL: url, CHOPMARK_PASSPHRASE: PASSPHRASE },
  });
}

/** A proposal waiting in the data directory, made through a running serve. */
async function propose(): Promise<string> {
  const server = await startServer({ cwd: project, dir, port });
  const agent = await connectAgent(server.base, tokenFrom(project));
  try {
    return (await agent.call('propose', { table: 'public.customers', reason: 'Customer 1 moves to pro.', operations: [{ key: { id: '1' }, set: { plan: 'pro' } }] })).change_id;
  } finally {
    await agent.close();
    await server.stop();
  }
}

test('init --replace refuses while serve runs on the directory, and serve goes on working', async () => {
  const server = await startServer({ cwd: project, dir, port });
  try {
    const replaced = await init(appUrl, ['--replace']);
    assert.equal(replaced.code, 1, `init --replace ran beside a running serve:\n${replaced.stdout}\n${replaced.stderr}`);
    assert.match(unwrapped(replaced.stderr), /Another chopmark serve is already using/);
    // serve's roles still log in: a change goes through.
    const agent = await connectAgent(server.base, tokenFrom(project));
    try {
      const proposal = await agent.call('propose', { table: 'public.customers', reason: 'Still working.', operations: [{ key: { id: '1' }, set: { plan: 'free' } }] });
      const browser = await Browser.unlocked(port, PASSPHRASE);
      assert.equal((await browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
      assert.equal((await agent.call('status', { change_id: proposal.change_id })).status, 'applied');
    } finally {
      await agent.close();
    }
  } finally {
    await server.stop();
  }
});

test('init --replace onto another database moves records aside into a folder of its own, even when the dated name is taken', async () => {
  const waiting = await propose();
  // Take every dated name for the next two minutes, each holding a records folder already.
  const now = Date.now();
  for (let ms = now - 2000; ms < now + 120_000; ms += 1000) {
    const stamp = new Date(ms).toISOString().slice(0, 19).replaceAll(':', '-');
    mkdirSync(join(dir, `moved-aside-${stamp}Z`, 'changes'), { recursive: true });
    writeFileSync(join(dir, `moved-aside-${stamp}Z`, 'changes', 'placeholder'), 'taken');
  }
  const before = readdirSync(dir).filter((name) => name.startsWith('moved-aside-'));
  const replaced = await init(cluster.url(APP_OWNER, APP_OWNER_PASSWORD, 'copy1'), ['--replace']);
  assert.equal(replaced.code, 0, replaced.stdout + replaced.stderr);
  const added = readdirSync(dir).filter((name) => name.startsWith('moved-aside-') && !before.includes(name));
  assert.equal(added.length, 1, `new folders: ${added.join(', ')}`);
  assert.ok(existsSync(join(dir, added[0]!, 'changes', `${waiting}.json`)), 'the record is in the new folder');
  assert.ok(replaced.stdout.includes(`\n    ${join('.chopmark', added[0]!)}\n`), replaced.stdout);
  for (const name of before) assert.deepEqual(readdirSync(join(dir, name, 'changes')), ['placeholder'], `${name} was changed`);
});

test('init --replace whose records cannot be moved aside changes nothing in the database', async () => {
  await propose();
  chmodSync(dir, 0o500);
  let replaced;
  try {
    replaced = await init(cluster.url(APP_OWNER, APP_OWNER_PASSWORD, 'copy2'), ['--replace']);
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.equal(replaced.code, 1, replaced.stdout + replaced.stderr);
  // The configuration in place still works: its roles' passwords were not changed.
  const server = await startServer({ cwd: project, dir, port }).catch((error: Error) => error);
  assert.ok(!(server instanceof Error), `serve with the configuration in place no longer starts: ${String(server)}`);
  await server.stop();
});
