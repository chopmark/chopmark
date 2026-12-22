// Twins of ../undo.test.ts and ../undo-actions.test.ts on MongoDB (TESTCASES.md, K-undo-*):
// an update set back, an insert deleted, a delete inserted whole (plan 2.3, undo_proposal),
// each through its own review and approval, each refused as stale when the document moved on.
//
// Bugs these catch: an undo that restores values but not types (19.90 as a double), that loses
// a removed field, that puts a deleted document back with another _id or other bytes, that
// writes over a document changed since, or that is offered for a change never applied.
//
// Assumptions: A1 to A9 (ASSUMPTIONS.md).

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { dec, decode, encode, i32, oid, str, type Field } from './helpers/bson.ts';
import { SKIP_WITHOUT_SERVER } from './helpers/mongo-server.ts';
import { approve, docBytes, ownerSet, startMongoScenario, type MongoScenario } from './helpers/scenario.ts';

const id = (n: number) => `6566a1b2c3d4e5f6012345${n.toString(16).padStart(2, '0')}`;
const order = (n: number): Field[] => [['_id', oid(id(n))], ['status', str('open')], ['total', dec(2000n, -2)], ['promo', str('X1')]];

describe('undo on MongoDB', { skip: SKIP_WITHOUT_SERVER }, () => {
  let s: MongoScenario;
  before(async () => {
    s = await startMongoScenario({ collections: [{ name: 'orders', docs: [order(1), order(2), order(3), order(4)] }], tables: ['shop.orders'] });
  });
  after(async () => {
    await s?.stop();
  });

  async function applied(n: number, set: Record<string, unknown>, unset: string[] = []): Promise<string> {
    const p = await s.agent.call('propose', { collection: 'shop.orders', reason: `Change order ${n}.`, operations: [{ key: { _id: { $oid: id(n) } }, set, ...(unset.length ? { unset } : {}) }] });
    assert.equal((await approve(s, p.change_id)).status, 'applied');
    return p.change_id;
  }

  test('undo restores every asked field exactly, types included, through its own review and approval', async () => {
    const original = await docBytes(s.owner, 'orders', oid(id(1)));
    const changeId = await applied(1, { status: 'paid', total: { $numberDecimal: '19.90' } });
    const undo = await s.agent.call('propose_undo', { change_id: changeId, reason: 'The order was not paid after all.' });
    assert.equal(undo.status, 'pending');
    assert.equal((await approve(s, undo.change_id)).status, 'applied');
    assert.deepEqual(await docBytes(s.owner, 'orders', oid(id(1))), original, 'byte for byte, 20.00 a decimal again');
  });

  test('undo of an unset puts the field back, and says it comes back at the end of the document', async () => {
    const original = decode((await docBytes(s.owner, 'orders', oid(id(2))))!);
    const changeId = await applied(2, { status: 'paid' }, ['promo']);
    const undo = await s.agent.call('propose_undo', { change_id: changeId, reason: 'Put the promotion back.' });
    const view = await s.browser.changeJson(undo.change_id);
    assert.match(JSON.stringify(view), /order/i, 'the undo says the fields will not be in their old order');
    assert.equal((await approve(s, undo.change_id)).status, 'applied');
    const now = decode((await docBytes(s.owner, 'orders', oid(id(2))))!);
    assert.deepEqual(now.map((f) => f[0]).sort(), original.map((f) => f[0]).sort());
    assert.deepEqual(now.map((f) => f[0]), ['_id', 'status', 'total', 'promo']);
  });

  test('undo is refused as stale when the document changed since the change was applied', async () => {
    const changeId = await applied(3, { status: 'paid' });
    await ownerSet(s.owner, 'orders', oid(id(3)), [['status', str('shipped')]]);
    const r = await s.agent.raw('propose_undo', { change_id: changeId, reason: 'Back.' });
    assert.equal(r.isError, true);
    assert.match(r.text, /changed/);
  });

  test('undo of an insert: a delete of the inserted document, as it was written', async () => {
    const p = await s.agent.call('propose', { collection: 'shop.orders', reason: 'New order.', operations: [{ insert: { status: 'new', qty: { $numberInt: '2' } } }] });
    assert.equal((await approve(s, p.change_id)).status, 'applied');
    const madeId = JSON.parse(p.documents[0].id).$oid as string;
    const undo = await s.agent.call('propose_undo', { change_id: p.change_id, reason: 'Not wanted.' });
    assert.equal(undo.action, 'delete');
    assert.equal((await approve(s, undo.change_id)).status, 'applied');
    assert.equal(await docBytes(s.owner, 'orders', oid(madeId)), null);
  });

  test('undo of a delete: the deleted document inserted whole, _id included, byte for byte', async () => {
    const before = await docBytes(s.owner, 'orders', oid(id(4)));
    const p = await s.agent.call('propose', { collection: 'shop.orders', reason: 'Remove order 4.', operations: [{ delete: { _id: { $oid: id(4) } } }] });
    assert.equal((await approve(s, p.change_id)).status, 'applied');
    assert.equal(await docBytes(s.owner, 'orders', oid(id(4))), null);
    const undo = await s.agent.call('propose_undo', { change_id: p.change_id, reason: 'Removed by mistake.' });
    assert.equal(undo.action, 'insert');
    assert.equal((await approve(s, undo.change_id)).status, 'applied');
    assert.deepEqual(await docBytes(s.owner, 'orders', oid(id(4))), before);
  });

  test('undo of a delete: refused when a document with that _id is there again', async () => {
    await s.owner.insertRaw('shop', 'orders', [encode([['_id', i32(500)], ['status', str('x')]])]);
    const p = await s.agent.call('propose', { collection: 'shop.orders', reason: 'Remove 500.', operations: [{ delete: { _id: { $numberInt: '500' } } }] });
    assert.equal((await approve(s, p.change_id)).status, 'applied');
    await s.owner.insertRaw('shop', 'orders', [encode([['_id', i32(500)], ['status', str('again')]])]);
    const r = await s.agent.raw('propose_undo', { change_id: p.change_id, reason: 'Back.' });
    assert.equal(r.isError, true);
  });

  test('only an applied change can be undone', async () => {
    const p = await s.agent.call('propose', { collection: 'shop.orders', reason: 'Pending.', operations: [{ key: { _id: { $oid: id(1) } }, set: { status: 'x' } }] });
    const r = await s.agent.raw('propose_undo', { change_id: p.change_id, reason: 'Back.' });
    assert.equal(r.isError, true);
    assert.match(r.text, /applied/);
  });
});
