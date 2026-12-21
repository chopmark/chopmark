// Design section 15.1, finding 1: a proposal reviewed against one database must
// never be applied to another. "init --replace" pointed at a copy of the
// database (same table, same rows, here even the same table OIDs) used to leave
// the old proposals in place, and approving one wrote to the copy.
//
// The copy is made with CREATE DATABASE ... TEMPLATE, inside the same cluster:
// it shares the system identifier and carries the same installation id (the
// chopmark schema is copied with it), so the database OID is what tells them
// apart. A byte-for-byte copy of the whole cluster would carry all three;
// docs/NOTES.md says Chopmark cannot tell such a copy from the original.

import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { Browser, connectAgent, runCli, startServer, type RunningServer } from './helpers/chopmark.ts';
import { APP_OWNER, APP_OWNER_PASSWORD, createAppDatabase, freePort, startCluster, type Cluster } from './helpers/cluster.ts';
import { PASSPHRASE, tokenFrom, unwrapped } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE customers (id integer PRIMARY KEY, plan text NOT NULL);
INSERT INTO customers VALUES (1, 'free');
`;

let cluster: Cluster;
let project: string;
let dir: string;
let port: number;
let server: RunningServer | null = null;
let oldChange: string;
let replaced: { stdout: string; stderr: string; code: number | null };

function init(url: string, extra: string[] = []) {
  return runCli(
    ['init', '--dir', dir, '--tables', 'public.customers', '--port', String(port), '--client', 'claude', '--client-config', join(project, '.mcp.json'), '--apply', ...extra],
    { cwd: project, env: { CHOPMARK_DATABASE_URL: url, CHOPMARK_PASSPHRASE: PASSPHRASE } },
  );
}

async function plan(database: string): Promise<string> {
  const db: pg.Client = await cluster.connect(database);
  try {
    return (await db.query('SELECT plan FROM customers WHERE id = 1')).rows[0].plan;
  } finally {
    await db.end();
  }
}

async function markers(database: string): Promise<number> {
  const db: pg.Client = await cluster.connect(database);
  try {
    return Number((await db.query('SELECT count(*)::text AS n FROM chopmark.applied')).rows[0].n);
  } finally {
    await db.end();
  }
}

before(async () => {
  cluster = await startCluster();
  const appUrl = await createAppDatabase(cluster, 'app', SCHEMA);
  project = join(cluster.dir, 'project');
  mkdirSync(project);
  dir = join(project, '.chopmark');
  port = await freePort();
  const first = await init(appUrl);
  assert.equal(first.code, 0, first.stdout + first.stderr);
  server = await startServer({ cwd: project, dir, port });
  const agent = await connectAgent(server.base, tokenFrom(project));
  const proposal = await agent.call('propose', { table: 'public.customers', reason: 'Customer 1 moves to pro.', operations: [{ key: { id: '1' }, set: { plan: 'pro' } }] });
  oldChange = proposal.change_id;
  await agent.close();
  await server.stop();
  server = null;
  // A copy of the database: same table, same rows, same table OID, same chopmark schema.
  const admin = await cluster.connect();
  try {
    await admin.query(`CREATE DATABASE copy OWNER ${APP_OWNER} TEMPLATE app`);
  } finally {
    await admin.end();
  }
  replaced = await init(cluster.url(APP_OWNER, APP_OWNER_PASSWORD, 'copy'), ['--replace']);
  assert.equal(replaced.code, 0, replaced.stdout + replaced.stderr);
  server = await startServer({ cwd: project, dir, port });
});

after(async () => {
  await server?.stop();
  cluster?.stop();
});

test('finding 1: after init --replace onto a copy of the database, approving a proposal made on the original writes nothing to the copy', async () => {
  const browser = await Browser.unlocked(port, PASSPHRASE);
  await browser.decide(oldChange, 'approve', PASSPHRASE);
  assert.equal(await plan('copy'), 'free', 'the copy was written with a change reviewed on another database');
  assert.equal(await markers('copy'), 0);
  assert.equal(await plan('app'), 'free');
});

test('finding 1: init --replace onto another database moves the old records aside into a dated folder and says so', async () => {
  assert.match(unwrapped(replaced.stdout), /\nEarlier records 1 change record was for database app, not copy\. It will not be shown or applied, and is kept in:/);
  assert.ok(!existsSync(join(dir, 'changes', `${oldChange}.json`)), 'the old record is no longer among the changes serve shows');
  const aside = readdirSync(dir).filter((name) => name.startsWith('moved-aside-'));
  assert.equal(aside.length, 1, `folders in ${dir}: ${readdirSync(dir).join(', ')}`);
  assert.match(aside[0]!, /^moved-aside-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/);
  assert.ok(existsSync(join(dir, aside[0]!, 'changes', `${oldChange}.json`)));
  // Named from the folder init ran in, on a line of its own.
  assert.ok(replaced.stdout.includes(`\n    ${join('.chopmark', aside[0]!)}\n`), `the folder is named in the output:\n${replaced.stdout}`);
});

test('finding 1: a record that names another database is refused at apply, with the difference, even if it is put back by hand', async () => {
  const aside = readdirSync(dir).find((name) => name.startsWith('moved-aside-'));
  assert.ok(aside, 'no moved-aside folder');
  copyFileSync(join(dir, aside, 'changes', `${oldChange}.json`), join(dir, 'changes', `${oldChange}.json`));
  // A new serve reads the directory afresh.
  await server!.stop();
  server = await startServer({ cwd: project, dir, port });
  const browser = await Browser.unlocked(port, PASSPHRASE);
  assert.equal((await browser.decide(oldChange, 'approve', PASSPHRASE)).status, 303);
  const agent = await connectAgent(server.base, tokenFrom(project));
  try {
    const status = await agent.call('status', { change_id: oldChange });
    assert.equal(status.status, 'not applied', status.status_reason);
    assert.match(status.status_reason, /another database|different database/);
    // Here the copy also has another name, which is the first difference; the oid alone is covered by a unit test.
    assert.match(status.status_reason, /database name is copy, expected app|database oid/);
  } finally {
    await agent.close();
  }
  assert.equal(await plan('copy'), 'free');
  assert.equal(await markers('copy'), 0);
  const record = JSON.parse(readFileSync(join(dir, 'changes', `${oldChange}.json`), 'utf8'));
  assert.equal(record.status, 'not applied');
});
