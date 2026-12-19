// Twins of ../inserts.test.ts and ../deletes.test.ts on MongoDB (TESTCASES.md, K-inserts-*,
// K-deletes-*). Plan 7.4: an insert without _id gets an ObjectId made by Chopmark when the
// change is proposed, shown, and stored as shown; a delete is by _id and shows the document
// whole; MongoDB keeps no record of what points at a document (the delete's note stands in for
// ../foreign-key-reach.test.ts, which has no twin).
//
// Bugs these catch: an _id made at apply instead of at the preview (the person approved
// another document); an insert whose stored bytes are not the previewed ones; a duplicate _id
// found only at apply; a delete of a document changed since the review; the same _id twice.
//
// Assumptions: A1 to A9 (ASSUMPTIONS.md).

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { decode, encode, get, i32, oid, plain, str, type Field } from './helpers/bson.ts';
import { SKIP_WITHOUT_SERVER } from './helpers/mongo-server.ts';
import { approve, changeFiles, docBytes, markers, ownerSet, startMongoScenario, type MongoScenario } from './helpers/scenario.ts';

const id = (n: number) => `6566a1b2c3d4e5f6012345${n.toString(16).padStart(2, '0')}`;
const order = (n: number): Field[] => [['_id', oid(id(n))], ['status', str('open')]];

describe('inserts and deletes on MongoDB', { skip: SKIP_WITHOUT_SERVER }, () => {
  let s: MongoScenario;
  before(async () => {
    s = await startMongoScenario({ collections: [{ name: 'orders', docs: [order(1), order(2), order(3)] }], tables: ['shop.orders'] });
  });
  after(async () => {
    await s?.stop();
  });
  const recordOf = (changeId: string) => changeFiles(s.dataDir).find((c) => c.id === changeId);

  test('insert: the ObjectId Chopmark made at the preview is shown and is the one stored; the stored document is the previewed one, byte for byte', async () => {
    const p = await s.agent.call('propose', { collection: 'shop.orders', reason: 'New order.', operations: [{ insert: { sku: 'A1', qty: { $numberInt: '2' } } }] });
    const made = JSON.parse(p.documents[0].id).$oid as string;
    assert.match(made, /^[0-9a-f]{24}$/);
    const page = await s.browser.open(p.change_id);
    assert.ok(page.html.includes(made), 'the page shows the ObjectId');
    assert.match(page.html, /made when proposed/);
    const record = recordOf(p.change_id);
    assert.equal(record.documents[0].before, undefined, 'an insert has no before image');
    const previewed = Buffer.from(record.documents[0].after, 'base64');
    assert.deepEqual(decode(previewed).map((f) => f[0]), ['_id', 'sku', 'qty']);
    assert.equal((await approve(s, p.change_id)).status, 'applied');
    assert.deepEqual(await docBytes(s.owner, 'orders', oid(made)), previewed);
  });

  test('insert: an _id the agent gives is kept; one that exists already is refused at the preview with the server\'s duplicate-key message (MG-P-MT03), and nothing is pending', async () => {
    const own = await s.agent.call('propose', { collection: 'shop.orders', reason: 'Own id.', operations: [{ insert: { _id: 'A-1', sku: 'A1' } }] });
    assert.equal(own.documents[0].id, '"A-1"');
    const pending = changeFiles(s.dataDir).filter((c) => c.status === 'pending').length;
    const r = await s.agent.refusal('propose', { collection: 'shop.orders', reason: 'Twice.', operations: [{ insert: { _id: { $oid: id(1) }, sku: 'X' } }] });
    assert.match(r, /duplicate key|E11000/);
    assert.equal(changeFiles(s.dataDir).filter((c) => c.status === 'pending').length, pending);
  });

  test('insert: a document with the reviewed _id inserted by another session before the apply makes the change stale', async () => {
    const p = await s.agent.call('propose', { collection: 'shop.orders', reason: 'New.', operations: [{ insert: { _id: { $numberInt: '77' }, sku: 'B' } }] });
    await s.owner.insertRaw('shop', 'orders', [encode([['_id', i32(77)], ['sku', str('theirs')]])]);
    const status = await approve(s, p.change_id);
    assert.equal(status.status, 'stale');
    assert.equal(plain(get(decode((await docBytes(s.owner, 'orders', i32(77)))!), 'sku')), 'theirs');
    assert.deepEqual(await markers(s.owner, p.change_id), []);
  });

  test('insert: one action per change; a mix is refused before anything runs', async () => {
    const r = await s.agent.refusal('propose', { collection: 'shop.orders', reason: 'Mixed.', operations: [{ insert: { a: 'x' } }, { delete: { _id: { $oid: id(1) } } }] });
    assert.match(r, /same action/);
  });

  test('delete: the document is shown whole with its before image, the note that MongoDB keeps no record of what points at it, and it is removed on approval', async () => {
    const before = await docBytes(s.owner, 'orders', oid(id(2)));
    const p = await s.agent.call('propose', { collection: 'shop.orders', reason: 'Remove order 2.', operations: [{ delete: { _id: { $oid: id(2) } } }] });
    const record = recordOf(p.change_id);
    assert.deepEqual(Buffer.from(record.documents[0].before, 'base64'), before);
    assert.equal(record.documents[0].after, undefined);
    const page = await s.browser.open(p.change_id);
    assert.match(page.html, /MongoDB keeps no record of which documents point at these, so Chopmark cannot tell whether anything still refers to them/);
    assert.equal((await approve(s, p.change_id)).status, 'applied');
    assert.equal(await docBytes(s.owner, 'orders', oid(id(2))), null);
  });

  test('delete: a document changed after the review makes the change stale, and nothing is deleted', async () => {
    const p = await s.agent.call('propose', { collection: 'shop.orders', reason: 'Remove order 3.', operations: [{ delete: { _id: { $oid: id(3) } } }] });
    await ownerSet(s.owner, 'orders', oid(id(3)), [['status', str('paid')]]);
    assert.equal((await approve(s, p.change_id)).status, 'stale');
    assert.notEqual(await docBytes(s.owner, 'orders', oid(id(3))), null);
  });

  test('delete: the same _id twice is refused before anything runs; an _id with no document is refused (MG-P-MT01)', async () => {
    const twice = await s.agent.refusal('propose', { collection: 'shop.orders', reason: 'Twice.', operations: [{ delete: { _id: { $oid: id(1) } } }, { delete: { _id: { $oid: id(1) } } }] });
    assert.ok(twice.includes(id(1)));
    const none = await s.agent.refusal('propose', { collection: 'shop.orders', reason: 'None.', operations: [{ delete: { _id: { $oid: 'ffffffffffffffffffffffff' } } }] });
    assert.match(none, /no document with that exact _id/i);
  });
});
