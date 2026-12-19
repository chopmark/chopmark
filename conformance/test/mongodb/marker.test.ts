// Twins of ../marker-first.test.ts, ../marker-crash.test.ts and ../marker-table.test.ts on
// MongoDB, with MG-L-22 and the marker parts of MG-U-18 against a live server (TESTCASES.md).
// The marker collections are `chopmark.applied` and `chopmark.installation` in the application
// database (A4). Their shape is checked at init, at serve start, in apply and in recovery
// (plan 7.7): an ordinary collection, not capped, not clustered, no validator, no TTL index.
//
// Bugs these catch: a marker that a TTL index or a capped collection can delete, so recovery
// says "not applied" for an applied change; a view or a collection with a validator put in the
// marker's place; recovery that trusts the marker before checking it; an applied change whose
// marker does not survive a crash of the server right after the commit.
//
// Assumptions: A1 to A9 (ASSUMPTIONS.md).

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { arr, decode, doc, get, i32, oid, plain, str, type Field } from './helpers/bson.ts';
import { SKIP_WITHOUT_SERVER } from './helpers/mongo-server.ts';
import { APPLIED, changeFiles, docBytes, finalStatus, INSTALLATION, markerCommits, ownerSet, PASSPHRASE, readConfig, restartServe, serveRefuses, startMongoScenario, type MongoScenario } from './helpers/scenario.ts';

const id = (n: number) => `6566a1b2c3d4e5f6012345${n.toString(16).padStart(2, '0')}`;
const order = (n: number): Field[] => [['_id', oid(id(n))], ['status', str('open')], ['qty', i32(1)]];

async function collectionInfo(s: MongoScenario, name: string): Promise<Field[]> {
  const reply = await s.owner.run('shop', [['listCollections', i32(1)], ['filter', doc(['name', str(name)])]]);
  const cursor = get(reply, 'cursor');
  const batch = cursor && cursor.t === 'doc' ? get(cursor.v, 'firstBatch') : undefined;
  assert.ok(batch && batch.t === 'array' && batch.v.length === 1, `${name} exists`);
  const entry = batch.v[0]!;
  assert.ok(entry.t === 'doc');
  return entry.v;
}

describe('marker on MongoDB', { skip: SKIP_WITHOUT_SERVER }, () => {
  let s: MongoScenario;
  before(async () => {
    s = await startMongoScenario({
      collections: [{ name: 'orders', docs: Array.from({ length: 8 }, (_, i) => order(i + 1)) }],
      tables: ['shop.orders'],
      viaProxy: true,
      serveEnv: { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '500' },
    });
  });
  after(async () => {
    await s?.stop();
  });

  const propose = (n: number) => s.agent.call('propose', { collection: 'shop.orders', reason: `Order ${n} is paid.`, operations: [{ key: { _id: { $oid: id(n) } }, set: { status: 'paid' } }] });

  test('marker table: init made both collections exactly: ordinary, no options, only the _id index; the installation document as plan 7.7 says', async () => {
    for (const name of [APPLIED, INSTALLATION]) {
      const info = await collectionInfo(s, name);
      assert.equal(plain(get(info, 'type')), 'collection');
      assert.deepEqual(plain(get(info, 'options')), {}, `${name}: no capped, clustered, validator or encryptedFields`);
      const idx = await s.owner.run('shop', [['listIndexes', str(name)]]);
      const c = get(idx, 'cursor');
      const b = c && c.t === 'doc' ? get(c.v, 'firstBatch') : undefined;
      assert.ok(b && b.t === 'array');
      assert.deepEqual(b.v.map((x) => plain(get((x as { v: Field[] }).v, 'name'))), ['_id_'], `${name}: only the _id index`);
    }
    const inst = (await s.owner.findRaw('shop', INSTALLATION)).map(decode);
    assert.equal(inst.length, 1);
    assert.equal(plain(get(inst[0]!, '_id')), 'only');
    assert.equal(plain(get(inst[0]!, 'id')), readConfig(s.dataDir).database.installationId);
  });

  test('marker first: a change an earlier attempt applied is applied, although the document changed since', async () => {
    const p = await propose(1);
    s.proxy!.arm('drop-reply', 'commitTransaction');
    await s.browser.decide(p.change_id, 'approve', PASSPHRASE);
    await ownerSet(s.owner, 'orders', oid(id(1)), [['status', str('changed later')]]);
    const status = await finalStatus(s, p.change_id);
    assert.equal(status.status, 'applied');
    assert.equal(await markerCommits(s.owner, p.change_id), 1);
  });

  test('marker-crash: mongod killed right after the commit; after its restart recovery finds the marker and says applied', async () => {
    const p = await propose(2);
    s.proxy!.arm('drop-reply', 'commitTransaction');
    await s.browser.decide(p.change_id, 'approve', PASSPHRASE);
    await s.mongo.crashAndRestart();
    await s.owner.close().catch(() => {});
    s.owner = await s.mongo.owner();
    const status = await finalStatus(s, p.change_id, 120_000);
    assert.equal(status.status, 'applied', 'a majority-committed write survives the crash');
    assert.equal(await markerCommits(s.owner, p.change_id), 1);
    const after = Buffer.from(changeFiles(s.dataDir).find((c) => c.id === p.change_id).documents[0].after, 'base64');
    assert.deepEqual(await docBytes(s.owner, 'orders', oid(id(2))), after);
  });

  test('MG-L-22 a TTL index put on chopmark.applied: an unknown change stays unknown saying why, apply is not applied, and serve will not start', async () => {
    const unknown = await propose(3);
    s.proxy!.arm('drop-reply', 'commitTransaction');
    const waiting = await propose(4);
    // Recovery must not run before the TTL index exists: hold the server's answers for a moment.
    await s.browser.decide(unknown.change_id, 'approve', PASSPHRASE);
    await s.owner.run('shop', [['createIndexes', str(APPLIED)], ['indexes', arr(doc(['key', doc(['appliedAt', i32(1)])], ['name', str('appliedAt_1')], ['expireAfterSeconds', i32(3600)]))]]);
    await new Promise((r) => setTimeout(r, 3000));
    const u = await s.agent.call('status', { change_id: unknown.change_id });
    if (u.status === 'unknown') assert.match(u.status_reason ?? JSON.stringify(u.history), /TTL|expire/i);
    else assert.equal(u.status, 'applied', 'decided before the index existed: only applied is possible');
    await s.browser.decide(waiting.change_id, 'approve', PASSPHRASE);
    const w = await finalStatus(s, waiting.change_id);
    assert.equal(w.status, 'not applied');
    assert.match(w.status_reason, /TTL|expire/i);
    assert.equal(await markerCommits(s.owner, waiting.change_id), 0);
    await s.agent.close().catch(() => {});
    await s.server.stop();
    const refused = await serveRefuses(s.projectDir, s.dataDir, s.port, s.serveEnv);
    assert.notEqual(refused.code, 0);
    assert.match(refused.stdout + refused.stderr, /chopmark\.applied/);
    assert.match(refused.stdout + refused.stderr, /TTL|expire/i);
    await s.owner.run('shop', [['dropIndexes', str(APPLIED)], ['index', str('appliedAt_1')]]);
    await restartServe(s);
  });

  test('marker table: a view, a capped collection, a validator or a clustered collection with expiry in the marker\'s place stops serve start, naming it', async () => {
    const kept = await s.owner.findRaw('shop', APPLIED);
    const variants: [string, Field[]][] = [
      ['a view', [['viewOn', str('orders')], ['pipeline', arr()]]],
      ['capped', [['capped', { t: 'bool', v: true }], ['size', i32(1 << 20)]]],
      ['a validator', [['validator', doc(['digest', doc(['$type', str('string')])])]]],
      ['clustered with expiry', [['clusteredIndex', doc(['key', doc(['_id', i32(1)])], ['unique', { t: 'bool', v: true }])], ['expireAfterSeconds', i32(86_400)]]],
    ];
    await s.agent.close().catch(() => {});
    await s.server.stop();
    for (const [what, options] of variants) {
      await s.owner.run('shop', [['drop', str(APPLIED)]]);
      await s.owner.run('shop', [['create', str(APPLIED)], ...options]);
      const refused = await serveRefuses(s.projectDir, s.dataDir, s.port, s.serveEnv);
      assert.notEqual(refused.code, 0, what);
      assert.match(refused.stdout + refused.stderr, /chopmark\.applied/, what);
    }
    await s.owner.run('shop', [['drop', str(APPLIED)]]);
    await s.owner.run('shop', [['create', str(APPLIED)]]);
    if (kept.length) await s.owner.insertRaw('shop', APPLIED, kept);
    await restartServe(s);
  });
});
