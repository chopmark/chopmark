// MG-L-01, MG-L-02, MG-L-03 and MG-L-23 (TESTCASES.md): what Chopmark is pointed at. Plan 7.1:
// a replica set's primary only; a standalone server has no transactions; a sharded cluster is a
// second thing to audit; a secondary is never the judge (plan 7.2, row 16).
//
// Bugs these catch: init that sets up a standalone server and only fails at the first apply;
// a mongos taken for a replica set; preview, apply or recovery on a secondary; recovery that
// decides on a member that cannot see the latest majority write, or before a primary is back.
//
// MG-L-02 uses the fake server (no real one needed): it runs once a build with MongoDB support
// exists. Assumptions: A1 to A3, A10 (ASSUMPTIONS.md).

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { Browser, connectAgent, startServer } from '../helpers/chopmark.ts';
import { encode, i32, oid, str, type Field } from './helpers/bson.ts';
import { FakeMongo } from './helpers/fake-mongo.ts';
import { OWNER, OWNER_PASSWORD, SKIP_WITHOUT_SERVER, startMongo, startReplicaSet, type ReplicaSet } from './helpers/mongo-server.ts';
import { MongoProxy } from './helpers/proxy.ts';
import { createCollections, finalStatus, freePort, markerCommits, ownerUrl, PASSPHRASE, readConfig, runInit, serveRefuses, tokenFrom, writeConfig } from './helpers/scenario.ts';

const ID = '6566a1b2c3d4e5f601234567';
const ORDER: Field[] = [['_id', oid(ID)], ['status', str('open')], ['qty', i32(1)]];

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), 'chopmark-test-mongo-project-'));
  mkdirSync(dir, { recursive: true });
  return dir;
}

test('MG-L-02 a mongos (a fake server answering hello with msg "isdbgrid") is refused at init, before any user or role is made', async () => {
  const fake = new FakeMongo({ user: OWNER, password: OWNER_PASSWORD, role: 'mongos' });
  const port = await fake.start();
  const dir = project();
  try {
    const result = await runInit(dir, { tables: ['shop.orders'], url: ownerUrl(port) });
    assert.notEqual(result.code, 0);
    assert.match(result.stdout + result.stderr, /sharded|mongos/i);
    const made = fake.received.map((r) => r.command).filter((c) => ['createUser', 'createRole', 'create', 'insert', 'grantRolesToUser'].includes(c));
    assert.deepEqual(made, [], 'nothing was made on a mongos');
  } finally {
    await fake.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('a standalone server', { skip: SKIP_WITHOUT_SERVER }, () => {
  test('MG-L-01 init refuses a standalone server and prints the commands that make it a one-member replica set; nothing is made', async () => {
    const m = await startMongo({ replicaSet: false });
    const dir = project();
    try {
      const owner = await m.owner();
      await createCollections(owner, [{ name: 'orders', docs: [ORDER] }]);
      const result = await runInit(dir, { tables: ['shop.orders'], url: ownerUrl(m.port) });
      assert.notEqual(result.code, 0);
      const out = result.stdout + result.stderr;
      assert.match(out, /replica set/i);
      assert.match(out, /--replSet/);
      assert.match(out, /rs\.initiate|replSetInitiate/);
      const users = await owner.run('admin', [['usersInfo', i32(1)]]);
      assert.ok(!JSON.stringify(users, (_, v) => (typeof v === 'bigint' ? String(v) : v)).includes('chopmark_'), 'no account made');
      await owner.close();
    } finally {
      await m.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a three-member replica set', { skip: SKIP_WITHOUT_SERVER }, () => {
  let set: ReplicaSet;
  let dir: string;
  before(async () => {
    set = await startReplicaSet(3);
    const owner = await set.owner(await set.primaryPort());
    await createCollections(owner, [{ name: 'orders', docs: [ORDER] }]);
    await owner.close();
    dir = project();
  });
  after(async () => {
    await set?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  test('MG-L-03 init pointed at a secondary refuses, saying it is not the primary', async () => {
    const primary = await set.primaryPort();
    const secondary = set.members.find((m) => m.port !== primary)!.port;
    const result = await runInit(join(dir, 'secondary'), { dir: join(dir, 'secondary', '.chopmark'), tables: ['shop.orders'], url: ownerUrl(secondary) }).catch((e) => ({ code: -1, stdout: '', stderr: String(e) }));
    assert.notEqual(result.code, 0);
    assert.match(result.stdout + result.stderr, /primary|secondary/i);
  });

  test('MG-L-03 and MG-L-23 a lost commit reply, then the primary steps down: recovery stays unknown on a secondary and decides only once its member is a writable primary again', async () => {
    const primary = await set.primaryPort();
    const proxy = new MongoProxy(primary);
    await proxy.start();
    mkdirSync(join(dir, 'p'), { recursive: true });
    const dataDir = join(dir, 'p', '.chopmark');
    const port = await freePort();
    const init = await runInit(join(dir, 'p'), { dir: dataDir, tables: ['shop.orders'], url: ownerUrl(proxy.port), port });
    assert.equal(init.code, 0, init.stdout + init.stderr);
    const env = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '500' };
    let server = await startServer({ cwd: join(dir, 'p'), dir: dataDir, port, env });
    const token = tokenFrom(join(dir, 'p'));
    let agent = await connectAgent(server.base, token);
    const browser = await Browser.unlocked(port, PASSPHRASE);
    try {
      const p = await agent.call('propose', { collection: 'shop.orders', reason: 'Paid.', operations: [{ key: { _id: { $oid: ID } }, set: { status: 'paid' } }] });
      proxy.arm('drop-reply', 'commitTransaction');
      await browser.decide(p.change_id, 'approve', PASSPHRASE);
      // Step the primary down for 20 seconds: Chopmark's one host is a secondary meanwhile.
      await set.stepDown(20);
      await new Promise((r) => setTimeout(r, 3000));
      const during = await agent.call('status', { change_id: p.change_id });
      assert.equal(during.status, 'unknown', 'never decided on a secondary');
      const s = { agent, browser } as unknown as Parameters<typeof finalStatus>[0];
      const status = await finalStatus(s, p.change_id, 180_000);
      assert.equal(status.status, 'applied', 'the commit was majority-committed before the step-down');
      const owner = await set.owner(await set.primaryPort());
      assert.equal(await markerCommits(owner, p.change_id), 1);
      await owner.close();
      // A configuration pointed at a secondary: serve refuses to start.
      await agent.close();
      await server.stop();
      const config = readConfig(dataDir);
      const primaryNow = await set.primaryPort();
      const secondary = set.members.find((m) => m.port !== primaryNow)!.port;
      for (const k of ['readerUrl', 'writerUrl']) config[k] = String(config[k]).replace(`:${proxy.port}/`, `:${secondary}/`);
      writeConfig(dataDir, config);
      const refused = await serveRefuses(join(dir, 'p'), dataDir, port, env);
      assert.notEqual(refused.code, 0);
      assert.match(refused.stdout + refused.stderr, /primary|secondary/i);
      server = { stop: async () => {} } as typeof server;
      agent = { close: async () => {} } as typeof agent;
    } finally {
      await agent.close().catch(() => {});
      await server.stop();
      await proxy.stop();
    }
  });
});
