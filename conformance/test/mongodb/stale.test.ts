// Twin of ../stale.test.ts on MongoDB, with MG-L-06, MG-L-07 and the shape parts of MG-L-20
// (TESTCASES.md). Between the review and the approval another session changes the document,
// or the collection; apply must write nothing and say stale. The check is on bytes: the same
// values in another field order, or one int32 turned into an int64 of the same value, are a
// different document (plan 7.2, rows 1 to 3).
//
// Bugs these catch: a precondition that compares with MongoDB's own equality (1 == 1.0 ==
// NumberLong(1), field order ignored in some comparisons); a precondition on the asked fields
// only; a document looked up by an `_id` that only compares equal; a shape check that misses a
// validator, an index or a collection made again.
//
// Assumptions: A1 to A10 (ASSUMPTIONS.md).

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { arr, dbl, decode, doc, encode, i32, i64, oid, str, type Field } from './helpers/bson.ts';
import { SKIP_WITHOUT_SERVER } from './helpers/mongo-server.ts';
import { approve, docBytes, markers, startMongoScenario, type MongoScenario } from './helpers/scenario.ts';

const id = (n: number) => `6566a1b2c3d4e5f6012345${n.toString(16).padStart(2, '0')}`;
const order = (n: number): Field[] => [['_id', oid(id(n))], ['status', str('open')], ['qty', i32(1)], ['total', dbl(10)]];

describe('stale on MongoDB', { skip: SKIP_WITHOUT_SERVER }, () => {
  let s: MongoScenario;
  before(async () => {
    const docs = Array.from({ length: 12 }, (_, i) => order(i + 1));
    docs.push([['_id', i32(1)], ['status', str('open')]]);
    s = await startMongoScenario({ collections: [{ name: 'orders', docs }, { name: 'other', docs: [[['_id', i32(1)], ['status', str('open')]]] }], tables: ['shop.orders', 'shop.other'] });
  });
  after(async () => {
    await s?.stop();
  });

  const propose = (n: number, set: Record<string, unknown> = { status: 'paid' }, collection = 'shop.orders') =>
    s.agent.call('propose', { collection, reason: `Order ${n} is paid.`, operations: [{ key: { _id: { $oid: id(n) } }, set }] });

  async function staleAfter(n: number, between: () => Promise<void>): Promise<any> {
    const proposal = await propose(n);
    await between();
    const kept = await docBytes(s.owner, 'orders', oid(id(n)));
    const status = await approve(s, proposal.change_id);
    assert.equal(status.status, 'stale', JSON.stringify(status));
    assert.deepEqual(await docBytes(s.owner, 'orders', oid(id(n))), kept, 'nothing was written');
    assert.deepEqual(await markers(s.owner, proposal.change_id), [], 'no marker');
    return status;
  }

  test('stale: another session changes an asked field after the preview; apply writes nothing and reports stale', async () => {
    const status = await staleAfter(1, () => s.owner.run('shop', [['update', str('orders')], ['updates', arr(doc(['q', doc(['_id', oid(id(1))])], ['u', doc(['$set', doc(['status', str('cancelled')])])]))]]).then(() => {}));
    assert.match(status.status_reason, /changed after the agent proposed this/);
  });

  test('stale: another session changes a field that was not asked; apply writes nothing and reports stale', async () => {
    await staleAfter(2, () => s.owner.run('shop', [['update', str('orders')], ['updates', arr(doc(['q', doc(['_id', oid(id(2))])], ['u', doc(['$set', doc(['total', dbl(11)])])]))]]).then(() => {}));
  });

  test('MG-L-07 stale: the same values in another field order', async () => {
    await staleAfter(3, async () => {
      const replacement = doc(['_id', oid(id(3))], ['qty', i32(1)], ['status', str('open')], ['total', dbl(10)]);
      await s.owner.run('shop', [['update', str('orders')], ['updates', arr(doc(['q', doc(['_id', oid(id(3))])], ['u', replacement]))]]);
      const now = decode((await docBytes(s.owner, 'orders', oid(id(3))))!);
      assert.deepEqual(now.map((f) => f[0]), ['_id', 'qty', 'status', 'total'], 'the server kept the new order');
    });
  });

  test('MG-L-07 stale: an int32 turned into an int64 of the same value (one byte of type, the same number)', async () => {
    await staleAfter(4, () => s.owner.run('shop', [['update', str('orders')], ['updates', arr(doc(['q', doc(['_id', oid(id(4))])], ['u', doc(['$set', doc(['qty', i64(1)])])]))]]).then(() => {}));
  });

  test('MG-L-07 stale: a double turned into an int32 of the same value', async () => {
    await staleAfter(5, () => s.owner.run('shop', [['update', str('orders')], ['updates', arr(doc(['q', doc(['_id', oid(id(5))])], ['u', doc(['$set', doc(['total', i32(10)])])]))]]).then(() => {}));
  });

  test('stale: the same value written again by another session is not stale (the bytes decide, not the write)', async () => {
    const proposal = await propose(6);
    const before = await docBytes(s.owner, 'orders', oid(id(6)));
    await s.owner.run('shop', [['update', str('orders')], ['updates', arr(doc(['q', doc(['_id', oid(id(6))])], ['u', doc(['$set', doc(['status', str('open')])])]))]]);
    assert.deepEqual(await docBytes(s.owner, 'orders', oid(id(6))), before);
    const status = await approve(s, proposal.change_id);
    assert.equal(status.status, 'applied');
  });

  test('stale: a document deleted after the preview; apply writes nothing and reports stale', async () => {
    const proposal = await propose(7);
    await s.owner.run('shop', [['delete', str('orders')], ['deletes', arr(doc(['q', doc(['_id', oid(id(7))])], ['limit', i32(1)]))]]);
    const status = await approve(s, proposal.change_id);
    assert.equal(status.status, 'stale');
    assert.match(status.status_reason, /no longer exists|is gone/);
    assert.equal(await docBytes(s.owner, 'orders', oid(id(7))), null, 'not made again');
  });

  test('MG-L-20 stale: a validator added after the preview', async () => {
    const status = await staleAfter(8, () => s.owner.run('shop', [['collMod', str('orders')], ['validator', doc(['status', doc(['$type', str('string')])])]]).then(() => {}));
    assert.match(status.status_reason, /validator/);
    await s.owner.run('shop', [['collMod', str('orders')], ['validator', doc()]]);
  });

  test('stale: an index added after the preview', async () => {
    const status = await staleAfter(9, () => s.owner.run('shop', [['createIndexes', str('orders')], ['indexes', arr(doc(['key', doc(['status', i32(1)])], ['name', str('status_1')]))]]).then(() => {}));
    assert.match(status.status_reason, /index/);
  });

  test('stale: the collection dropped and made again with the same documents (another UUID)', async () => {
    const proposal = await s.agent.call('propose', { collection: 'shop.other', reason: 'Paid.', operations: [{ key: { _id: { $numberInt: '1' } }, set: { status: 'paid' } }] });
    const kept = await s.owner.findRaw('shop', 'other');
    await s.owner.run('shop', [['drop', str('other')]]);
    await s.owner.run('shop', [['create', str('other')]]);
    await s.owner.insertRaw('shop', 'other', kept);
    const status = await approve(s, proposal.change_id);
    assert.equal(status.status, 'stale');
    assert.deepEqual(await s.owner.findRaw('shop', 'other'), kept);
  });

  test('MG-L-06 an _id given as 1.0 or as NumberLong(1) does not find the document whose _id is int32 1', async () => {
    for (const given of [{ $numberDouble: '1.0' }, { $numberLong: '1' }, { $numberDecimal: '1' }, '1']) {
      const refusal = await s.agent.refusal('propose', { collection: 'shop.orders', reason: 'Paid.', operations: [{ key: { _id: given }, set: { status: 'paid' } }] });
      assert.match(refusal, /no document with that exact _id/i, JSON.stringify(given));
      const del = await s.agent.refusal('propose', { collection: 'shop.orders', reason: 'Gone.', operations: [{ delete: { _id: given } }] });
      assert.match(del, /no document with that exact _id/i, JSON.stringify(given));
    }
    const ok = await s.agent.call('propose', { collection: 'shop.orders', reason: 'Paid.', operations: [{ key: { _id: { $numberInt: '1' } }, set: { status: 'paid' } }] });
    assert.equal(ok.status, 'pending');
    assert.equal(ok.documents[0].id, '{"$numberInt":"1"}');
  });
});
