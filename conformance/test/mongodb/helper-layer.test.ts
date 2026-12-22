// The rig itself (H-01 to H-08 of TESTCASES.md): the tests' own BSON writer and reader, OP_MSG
// framing and SCRAM client, checked against the specifications' own values with no server;
// then, with a server, that the helper starts and stops a replica set and leaves nothing
// behind. A wrong rig makes every other test wrong, so it is tested first. No Chopmark here.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { arr, bin, dbl, dec, decode, doc, encode, get, i32, i64, plain, rawOf, str, ts } from './helpers/bson.ts';
import { FIRST_PORT, LAST_PORT, REPLICA_SET, SKIP_WITHOUT_SERVER, TEMP_PREFIX, startMongo, waitForPrimary } from './helpers/mongo-server.ts';
import { frameMsg, OP_MSG, parseFrame, scramClientFinal } from './helpers/wire.ts';

test('H-01 the BSON writer gives the bytes bsonspec.org and the corpus give', () => {
  assert.equal(encode([['a', i32(1)]]).toString('hex'), '0c0000001061000100000000');
  assert.equal(encode([['d', dbl(1)]]).toString('hex'), '10000000016400000000000000f03f00');
  assert.equal(encode([['d', dec(1n, 0)]]).toString('hex'), '180000001364000100000000000000000000000000403000');
  assert.equal(encode([['a', ts(123456789, 42)]]).toString('hex'), '100000001161002a00000015cd5b0700');
  assert.equal(encode([['a', arr(i32(10))]]).toString('hex'), '140000000461000c0000001030000a0000000000');
  assert.equal(encode([['x', bin(0, Buffer.from([0xff, 0xff]))]]).toString('hex'), '0f0000000578000200000000ffff00');
  // Duplicate keys are written as given (for documents an owner inserts by hand).
  assert.equal(encode([['foo', i32(1)], ['foo', i32(2)]]).toString('hex'), '1700000010666f6f000100000010666f6f000200000000');
});

test('H-02 the BSON reader keeps every document and array as its exact bytes', () => {
  const inner = encode([['b', i32(1)], ['a', i64(2)]]);
  const whole = encode([['_id', i32(7)], ['o', { t: 'doc', v: [['b', i32(1)], ['a', i64(2)]] }], ['n', dbl(-0)]]);
  const fields = decode(whole);
  assert.deepEqual(fields.map((f) => f[0]), ['_id', 'o', 'n']);
  assert.deepEqual(rawOf(get(fields, 'o')), inner);
  assert.equal((get(fields, 'n') as { hex: string }).hex, '8000000000000000', '-0.0 keeps its sign');
  assert.equal(plain(get(fields, '_id')), 7);
});

test('H-03 OP_MSG frames are written and read as the wire protocol documents them', () => {
  const body = encode([['hello', i32(1)], ['$db', str('admin')]]);
  const f = frameMsg(7, body, [{ id: 'documents', docs: [encode([['a', i32(1)]])] }]);
  assert.equal(f.readInt32LE(0), f.length);
  assert.equal(f.readInt32LE(4), 7);
  assert.equal(f.readInt32LE(12), OP_MSG);
  const p = parseFrame(f);
  assert.deepEqual(p.body, body);
  assert.equal(p.sequences[0]!.id, 'documents');
  assert.equal(p.sequences[0]!.docs.length, 1);
});

test('H-04 the SCRAM-SHA-256 client gives RFC 7677 own proof and expects its server signature', () => {
  const out = scramClientFinal('pencil', 'n=user,r=rOprNGfwEbeRWgbNEkqO', 'r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096');
  assert.equal(out.clientFinal, 'c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,p=dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=');
  assert.equal(out.serverSignature.toString('base64'), '6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=');
  assert.throws(() => scramClientFinal('pencil', 'n=user,r=abc', 'r=abcdef,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4095'), /4095/);
  assert.throws(() => scramClientFinal('pencil', 'n=user,r=abc', 'r=xyz,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096'), /nonce/);
});

describe('the server helper', { skip: SKIP_WITHOUT_SERVER }, () => {
  test('H-05 a one-member replica set starts on a port from 27200 to 27299, in its own directory, with the owner made', async () => {
    const m = await startMongo();
    try {
      assert.ok(m.port >= FIRST_PORT && m.port <= LAST_PORT);
      assert.ok(m.dir.includes(TEMP_PREFIX));
      const owner = await m.owner();
      try {
        await waitForPrimary(owner);
        const hello = await owner.run('admin', [['hello', i32(1)]]);
        assert.equal(plain(get(hello, 'setName')), REPLICA_SET);
        const status = await owner.run('admin', [['connectionStatus', i32(1)]]);
        assert.ok(JSON.stringify(plain(get(status, 'authInfo')), (_, v) => (typeof v === 'bigint' ? String(v) : v)).includes('"root"'));
      } finally {
        await owner.close();
      }
      assert.match(await m.version(), /^\d+\.\d+\.\d+/);
    } finally {
      await m.stop();
    }
    assert.ok(!existsSync(m.dir), 'its directory is removed');
  });

  test('H-06 a crash and a restart keep the data and the replica set', async () => {
    const m = await startMongo();
    try {
      let owner = await m.owner();
      await owner.run('shop', [['insert', str('t')], ['documents', arr(doc(['_id', i32(1)]))], ['writeConcern', doc(['w', str('majority')])]]);
      await owner.close();
      await m.crashAndRestart();
      owner = await m.owner();
      assert.equal(await owner.count('shop', 't'), 1);
      await owner.close();
    } finally {
      await m.stop();
    }
  });

  test('H-07 a standalone server has no replica set name', async () => {
    const m = await startMongo({ replicaSet: false });
    try {
      const owner = await m.owner();
      const hello = await owner.run('admin', [['hello', i32(1)]]);
      assert.equal(get(hello, 'setName'), undefined);
      await owner.close();
    } finally {
      await m.stop();
    }
  });

  test('H-08 every directory made is in the run log, and stop leaves no process of its own', async () => {
    const log = process.env.CHOPMARK_TEST_MONGO_RUN_LOG;
    const m = await startMongo();
    const pid = m.pid();
    await m.stop();
    if (log) assert.ok(readFileSync(log, 'utf8').includes(m.dir), 'logged for the leftover check');
    assert.throws(() => process.kill(pid, 0), 'the mongod it started is gone');
  });
});
