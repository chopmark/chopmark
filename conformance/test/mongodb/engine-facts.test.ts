// MG-F-01 to MG-F-22 (TESTCASES.md): the MongoDB facts the plan could not confirm from the
// manual (plan 10.3), each settled on the server itself. No Chopmark here. A test that
// "decides" asserts what the plan relies on, so a red one means the plan must change; a test
// that "records" writes what the server did with t.diagnostic and asserts only what is safe
// either way. Run on the version the owner installs (plan 8.4: 8.0 first, then 9.0).

import assert from 'node:assert/strict';
import { connect as netConnect } from 'node:net';
import { after, before, describe, test } from 'node:test';
import { arr, bool, dbl, decode, doc, encode, get, i32, i64, plain, str, type Field, type Value } from './helpers/bson.ts';
import { SKIP_WITHOUT_SERVER, startMongo, startReplicaSet, type MongoServer } from './helpers/mongo-server.ts';
import { CommandError, FrameReader, frameMsg, parseFrame, TestMongo } from './helpers/wire.ts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const j = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? String(x) : x));
const updateOne = (coll: string, id: Value, u: Value): Field[] => [['update', str(coll)], ['updates', arr(doc(['q', doc(['_id', id])], ['u', u]))]];
const nested = (levels: number): Buffer => {
  let inner: Value = doc(['x', i32(1)]);
  for (let i = 1; i < levels; i++) inner = doc(['a', inner]);
  return encode([['_id', i32(levels)], ...(inner as { v: Field[] }).v]);
};

describe('engine facts on a one-member replica set', { skip: SKIP_WITHOUT_SERVER }, () => {
  let m: MongoServer;
  let o: TestMongo;
  before(async () => {
    m = await startMongo();
    o = await m.owner();
  });
  after(async () => {
    await o?.close();
    await m?.stop();
  });

  test('MG-F-02 decides: a one-member replica set runs transactions; hello says isWritablePrimary and setName (plan 7.2, row 16)', async () => {
    const hello = await o.run('admin', [['hello', i32(1)]]);
    assert.equal(plain(get(hello, 'isWritablePrimary')), true);
    assert.equal(plain(get(hello, 'setName')), 'rs0');
    await o.run('facts', [['create', str('t2')]]);
    const s = o.session();
    s.start();
    await s.run('facts', [['insert', str('t2')], ['documents', arr(doc(['_id', i32(1)]))]]);
    await s.commit();
    assert.equal(await o.count('facts', 't2'), 1);
  });

  test('MG-F-03 records: the order in which $set adds new fields (plan 7.4: the server decides; R10 assumes lexicographic order)', async (t) => {
    await o.run('facts', [['insert', str('t3')], ['documents', arr(doc(['_id', i32(1)], ['m', i32(0)]))]]);
    await o.run('facts', updateOne('t3', i32(1), doc(['$set', doc(['zz', i32(1)], ['aa', i32(2)], ['m', i32(3)], ['b.y', i32(4)], ['b.c', i32(5)])])));
    const now = decode((await o.byId('facts', 't3', i32(1)))!);
    const order = now.map((f) => f[0]);
    t.diagnostic(`MG-F-03 order after $set {zz, aa, m, b.y, b.c}: ${j(order)}; b: ${j(plain(get(now, 'b')))}`);
    assert.deepEqual(order.slice(0, 2), ['_id', 'm'], 'an existing field keeps its place');
    assert.deepEqual(order.slice(2), ['aa', 'b', 'zz'], 'R10: new fields in lexicographic order (if red, R10 and tests_change.rs change, not Chopmark\'s safety)');
  });

  test('MG-F-04 decides: a replacement is stored with the given field order and _id first (plan 7.2, row 11)', async (t) => {
    await o.run('facts', [['insert', str('t4')], ['documents', arr(doc(['_id', i32(1)], ['a', i32(1)]))]]);
    await o.run('facts', updateOne('t4', i32(1), doc(['z', i32(1)], ['_id', i32(1)], ['b', i32(2)])));
    const now = decode((await o.byId('facts', 't4', i32(1)))!);
    t.diagnostic(`MG-F-04 replacement {z, _id, b} stored as ${j(now.map((f) => f[0]))}`);
    assert.deepEqual(now.map((f) => f[0]), ['_id', 'z', 'b']);
    const exact = encode([['_id', i32(1)], ['q', str('é')], ['r', dbl(-0)], ['s', i64(1)]]);
    await o.run('facts', updateOne('t4', i32(1), { t: 'raw', type: 0x03, bytes: exact }));
    assert.deepEqual(await o.byId('facts', 't4', i32(1)), exact, 'a replacement with _id first is stored byte for byte');
  });

  test('MG-F-05 decides: the unique _id index treats 1, 1.0 and NumberLong(1) as one key, and a find by 1.0 finds the int32 1 (so Chopmark compares bytes after finding: MG-L-06)', async () => {
    await o.run('facts', [['insert', str('t5')], ['documents', arr(doc(['_id', i32(1)]))]]);
    await assert.rejects(o.run('facts', [['insert', str('t5')], ['documents', arr(doc(['_id', dbl(1)]))]]), (e: unknown) => e instanceof CommandError && e.code === 11000);
    const found = await o.findRaw('facts', 't5', [['_id', dbl(1)]]);
    assert.equal(found.length, 1);
    assert.equal(decode(found[0]!)[0]![1].t, 'int32');
  });

  test('MG-F-06 records (MG-L-12): a replacement with identical bytes inside a transaction, then another client writes the document: does it conflict or wait?', async (t) => {
    await o.run('facts', [['insert', str('t6')], ['documents', arr(doc(['_id', i32(1)], ['v', i32(1)]))]]);
    const same = await o.byId('facts', 't6', i32(1));
    const s = o.session();
    s.start();
    const r = await s.run('facts', updateOne('t6', i32(1), { t: 'raw', type: 0x03, bytes: same! }));
    const other = await m.owner();
    const started = Date.now();
    let outcome = 'done';
    await other.run('facts', [...updateOne('t6', i32(1), doc(['$set', doc(['v', i32(2)])])), ['maxTimeMS', i32(3000)]]).catch((e: Error) => (outcome = `failed: ${e.message}`));
    const took = Date.now() - started;
    let commit = 'committed';
    await s.commit().catch((e: Error) => (commit = `commit failed: ${e.message}`));
    t.diagnostic(`MG-F-06 no-op replacement: nModified ${plain(get(r, 'nModified'))}; the other write ${outcome} after ${took} ms; then ${commit}`);
    await other.close();
    // Either way MG-U-11 stays: Chopmark refuses a document that its change leaves unchanged.
  });

  test('MG-F-07 records: a commit retried with the same session and number after it succeeded; and after the session was killed', async (t) => {
    await o.run('facts', [['create', str('t7')]]);
    const s = o.session();
    s.start();
    await s.run('facts', [['insert', str('t7')], ['documents', arr(doc(['_id', i32(1)]))]]);
    await s.commit();
    const again = await s.commit().then(() => 'ok').catch((e: CommandError) => `${e.codeName}: ${e.message}`);
    t.diagnostic(`MG-F-07 a second commit of a committed transaction: ${again}`);
    assert.equal(again, 'ok', 'plan 7.6 step 1: a retry of a committed commit says ok');
    await o.run('admin', [['killSessions', arr(s.lsid)]]);
    const afterKill = await s.commit().then(() => 'ok').catch((e: CommandError) => `${e.codeName} (${e.code}): ${e.message}`);
    t.diagnostic(`MG-F-07 a retry after killSessions: ${afterKill}`);
  });

  test('MG-F-08 decides (MG-L-14): a transaction whose commit never arrived is committed by a commit from another connection with its session id and number', async (t) => {
    await o.run('facts', [['create', str('t8')]]);
    const first = await m.owner();
    const s = first.session();
    s.start();
    await s.run('facts', [['insert', str('t8')], ['documents', arr(doc(['_id', i32(1)]))]]);
    await first.close();
    // MG-F-09: is an open transaction aborted when its connection closes?
    await new Promise((r) => setTimeout(r, 500));
    const other = await m.owner();
    const retry = await other
      .run('admin', [['commitTransaction', i32(1)], ['lsid', s.lsid], ['txnNumber', i64(1)], ['autocommit', bool(false)], ['writeConcern', doc(['w', str('majority')])]])
      .then(() => 'ok')
      .catch((e: CommandError) => `${e.codeName} (${e.code})`);
    t.diagnostic(`MG-F-08/09: a commit from another connection after the first closed: ${retry}; written: ${await o.count('facts', 't8')}`);
    await other.close();
    assert.equal(retry === 'ok', (await o.count('facts', 't8')) === 1, 'ok if and only if it was written');
  });

  test('MG-F-10 records: writes to a time series collection inside a transaction; MG-F-11: a collection made implicitly inside one', async (t) => {
    await o.run('facts', [['create', str('ts')], ['timeseries', doc(['timeField', str('at')])]]);
    const s = o.session();
    s.start();
    const ts = await s.run('facts', [['insert', str('ts')], ['documents', arr(doc(['at', { t: 'date', ms: 0n }]))]]).then(() => 'allowed').catch((e: CommandError) => `refused: ${e.codeName}`);
    await s.abort().catch(() => {});
    s.start();
    const implicit = await s.run('facts', [['insert', str('made_in_txn')], ['documents', arr(doc(['_id', i32(1)]))]]).then(() => 'allowed').catch((e: CommandError) => `refused: ${e.codeName}`);
    await s.abort().catch(() => {});
    t.diagnostic(`MG-F-10 time series in a transaction: ${ts}; MG-F-11 implicit creation in a transaction: ${implicit}`);
    assert.match(ts, /refused/, 'plan 7.1 leaves time series out because transactions cannot write them');
  });

  test('MG-F-12 records: listCollections shows encryptedFields and validationAction as options', async (t) => {
    await o.run('facts', [['create', str('enc')], ['encryptedFields', doc(['fields', arr()])]]);
    const eal = await o.run('facts', [['create', str('eal')], ['validator', doc(['a', doc(['$type', str('int')])])], ['validationAction', str('errorAndLog')]]).then(() => 'made').catch((e: CommandError) => e.codeName);
    const list = await o.run('facts', [['listCollections', i32(1)]]);
    const batch = get((get(list, 'cursor') as { v: Field[] }).v, 'firstBatch');
    t.diagnostic(`MG-F-12 errorAndLog: ${eal}; listCollections: ${j(plain(batch))}`);
    assert.ok(j(plain(batch)).includes('encryptedFields'));
  });

  test('MG-F-13 records: what a commit reply holds (operationTime, $clusterTime)', async (t) => {
    await o.run('facts', [['create', str('t13')]]);
    const s = o.session();
    s.start();
    await s.run('facts', [['insert', str('t13')], ['documents', arr(doc(['_id', i32(1)]))]]);
    const reply = await s.commit();
    t.diagnostic(`MG-F-13 commit reply fields: ${j(reply.map((f) => f[0]))}`);
    assert.equal(Number(plain(get(reply, 'ok'))), 1);
  });

  test('MG-F-16 records: maxTimeMS stops a slow aggregation with MaxTimeMSExpired', async () => {
    await o.insertRaw('facts', 'slow', Array.from({ length: 2000 }, (_, i) => encode([['_id', i32(i)]])));
    await assert.rejects(
      o.run('facts', [['aggregate', str('slow')], ['pipeline', arr(doc(['$project', doc(['r', doc(['$range', arr(i32(0), i32(20000))])])]), doc(['$unwind', str('$r')]), doc(['$count', str('n')]))], ['cursor', doc()], ['maxTimeMS', i32(50)]]),
      (e: unknown) => e instanceof CommandError && e.code === 50,
    );
  });

  test('MG-F-17 records: the Unix socket is mongodb-<port>.sock in the given folder', () => {
    assert.ok(existsSync(join(m.dir, `mongodb-${m.port}.sock`)));
  });

  test('MG-F-18 decides: after the first user exists, an unauthenticated connection can do nothing but hello', async () => {
    const anon = await TestMongo.connect({ port: m.port, noAuth: true });
    await assert.rejects(anon.findRaw('facts', 't2'), (e: unknown) => e instanceof CommandError && e.code === 13);
    await anon.close();
  });

  test('MG-F-19 records: whether the server stores duplicate keys, deprecated types and degenerate arrays as given', async (t) => {
    const cases: [string, Buffer][] = [
      ['duplicate keys', encode([['_id', i32(1)], ['a', i32(1)], ['a', i32(2)]])],
      ['undefined', encode([['_id', i32(2)], ['u', { t: 'undefined' }]])],
      ['symbol', encode([['_id', i32(3)], ['y', { t: 'symbol', v: 's' }]])],
      ['array keys out of order', encode([['_id', i32(4)], ['a', { t: 'raw', type: 0x04, bytes: encode([['1', i32(1)], ['0', i32(2)]]) }]])],
      ['binary subtype 6', encode([['_id', i32(5)], ['c', { t: 'binary', sub: 6, v: Buffer.from([1, 2, 3]) }]])],
    ];
    for (const [what, bytes] of cases) {
      const stored = await o.insertRaw('facts', 't19', [bytes]).then(async () => {
        const back = await o.byId('facts', 't19', (decode(bytes)[0]![1]));
        return back && back.equals(bytes) ? 'stored byte for byte' : `stored as ${back?.toString('hex')}`;
      }).catch((e: Error) => `refused: ${e.message}`);
      t.diagnostic(`MG-F-19 ${what}: ${stored}`);
    }
  });

  test('MG-F-20 records: the deepest document the server stores, counted as Chopmark counts (the top-level document is level 1)', async (t) => {
    const results: string[] = [];
    for (const levels of [99, 100, 101, 102]) {
      const r = await o.insertRaw('facts', 't20', [nested(levels)]).then(() => 'stored').catch((e: CommandError) => `refused (${e.codeName})`);
      results.push(`${levels}: ${r}`);
    }
    t.diagnostic(`MG-F-20 depth: ${results.join('; ')}`);
    assert.match(results[1]!, /stored/, 'what Chopmark reads (depth 100) the server stores');
  });

  test('MG-F-21 decides (A4): a role made in the application database cannot hold privileges on another database', async () => {
    await assert.rejects(
      o.run('shop', [['createRole', str('reach')], ['privileges', arr(doc(['resource', doc(['db', str('chopmark')], ['collection', str('applied')])], ['actions', arr(str('insert'))]))], ['roles', arr()]]),
      (e: unknown) => e instanceof CommandError,
    );
  });

  test('MG-F-22 decides: a reply to a request without a checksum has no flags set (Chopmark refuses any, MG-U-16)', async () => {
    const socket = await new Promise<import('node:net').Socket>((r, reject) => {
      const s = netConnect({ host: '127.0.0.1', port: m.port }, () => r(s));
      s.once('error', reject);
    });
    const frames = new FrameReader(socket);
    socket.write(frameMsg(1, encode([['hello', i32(1)], ['$db', str('admin')]])));
    const reply = parseFrame(await frames.next());
    socket.destroy();
    assert.equal(reply.flags, 0);
    assert.equal(reply.responseTo, 1);
    assert.equal(reply.sequences.length, 0);
  });
});

describe('a standalone server', { skip: SKIP_WITHOUT_SERVER }, () => {
  test('MG-F-01 decides: a standalone server refuses a transaction outright', async () => {
    const m = await startMongo({ replicaSet: false });
    try {
      const o = await m.owner();
      await o.run('facts', [['create', str('t1')]]);
      const s = o.session();
      s.start();
      await assert.rejects(s.run('facts', [['insert', str('t1')], ['documents', arr(doc(['_id', i32(1)]))]]), (e: unknown) => e instanceof CommandError);
      assert.equal(await o.count('facts', 't1'), 0);
      await o.close();
    } finally {
      await m.stop();
    }
  });
});

describe('a three-member set with replication paused', { skip: SKIP_WITHOUT_SERVER }, () => {
  test('MG-F-26 records: a commit that a majority read missed can become majority-committed later (why recovery waits and reads only after an abort, plan 7.6)', async (t) => {
    const set = await startReplicaSet(3, ['--setParameter', 'enableTestCommands=1']);
    try {
      const primary = await set.primaryPort();
      const o = await set.owner(primary);
      await o.run('facts', [['create', str('t26')], ['writeConcern', doc(['w', str('majority')])]]);
      for (const x of set.members.filter((x) => x.port !== primary)) {
        const sec = await set.owner(x.port);
        await sec.run('admin', [['configureFailPoint', str('stopReplProducer')], ['mode', str('alwaysOn')]]);
        await sec.close();
      }
      const s = o.session();
      s.start();
      await s.run('facts', [['insert', str('t26')], ['documents', arr(doc(['_id', i32(1)]))]]);
      const commit = await o
        .run('admin', [['commitTransaction', i32(1)], ['lsid', s.lsid], ['txnNumber', i64(1)], ['autocommit', bool(false)], ['writeConcern', doc(['w', str('majority')], ['wtimeout', i32(2000)])]])
        .then(() => 'ok')
        .catch((e: CommandError) => `${e.codeName}`);
      const majorityBefore = (await o.findRaw('facts', 't26', [], [['readConcern', doc(['level', str('majority')])]])).length;
      for (const x of set.members.filter((x) => x.port !== primary)) {
        const sec = await set.owner(x.port);
        await sec.run('admin', [['configureFailPoint', str('stopReplProducer')], ['mode', str('off')]]);
        await sec.close();
      }
      await new Promise((r) => setTimeout(r, 3000));
      const majorityAfter = (await o.findRaw('facts', 't26', [], [['readConcern', doc(['level', str('majority')])]])).length;
      t.diagnostic(`MG-F-26 commit with w:majority while replication paused: ${commit}; majority read before: ${majorityBefore}, after: ${majorityAfter}`);
      await o.close();
    } finally {
      await set.stop();
    }
  });
});
