// Twin of ../e2e.test.ts on MongoDB, with MG-L-04 and MG-L-05 (TESTCASES.md). End to end over
// real MCP HTTP, driven only from outside: describe, read, propose; a person approves on the
// review page; status becomes applied; the receipt has both parts; the marker is in
// shop."chopmark.applied"; the document holds exactly the after image the person reviewed.
//
// Bugs these catch: a preview that leaves a transaction open, writes, or leaves an oplog entry;
// an apply that runs the agent's operators again instead of writing the reviewed bytes; an
// after image that is not what the server made; a receipt that invents a transaction id; a
// change view that does not say which engine and which replica set it was reviewed on.
//
// Assumptions: A1 to A9 (ASSUMPTIONS.md).

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { connectAgent } from '../helpers/chopmark.ts';
import { dec, decode, doc, encode, get, oid, plain, str, type Field } from './helpers/bson.ts';
import { SKIP_WITHOUT_SERVER } from './helpers/mongo-server.ts';
import { APPLIED, changeFiles, docBytes, markers, openTransactions, oplogCount, PASSPHRASE, rawAnswer, startMongoScenario, type MongoScenario } from './helpers/scenario.ts';
import { i32 } from './helpers/bson.ts';

const A = '6566a1b2c3d4e5f601234567';
const B = '6566a1b2c3d4e5f601234568';
const ORDER_A: Field[] = [
  ['_id', oid(A)],
  ['status', str('open')],
  ['total', dec(2000n, -2)],
  ['shipping', doc(['carrier', str('dhl')], ['address', doc(['city', str('Dublin')])])],
  ['promo', str('X1')],
];
const ORDER_B: Field[] = [['_id', oid(B)], ['status', str('open')], ['total', dec(1500n, -2)]];

function recordOf(dataDir: string, id: string): any {
  const r = changeFiles(dataDir).find((c) => c.id === id);
  assert.ok(r, 'the change has a record');
  return r;
}

function afterBytes(dataDir: string, id: string, i = 0): Buffer {
  return Buffer.from(recordOf(dataDir, id).documents[i].after, 'base64');
}

describe('e2e on MongoDB', { skip: SKIP_WITHOUT_SERVER }, () => {
  let s: MongoScenario;
  before(async () => {
    s = await startMongoScenario({ collections: [{ name: 'orders', docs: [ORDER_A, ORDER_B] }], tables: ['shop.orders'] });
  });
  after(async () => {
    await s?.stop();
  });

  test('end to end (2025-era client): describe, read, propose; a person approves on the page; status is applied; the receipt has both parts', async () => {
    assert.equal(s.agent.client.getProtocolEra(), 'legacy');
    const described = await s.agent.call('describe', {});
    assert.equal(described.engine, 'mongodb');
    assert.equal(described.collections.length, 1);
    assert.equal(described.collections[0].collection, 'shop.orders');
    assert.equal(described.collections[0].actions.update.possible, true);

    // read gives Canonical Extended JSON in the document's own field order (A6).
    const read = await rawAnswer(s.agent, 'read', { collection: 'shop.orders', filter: { _id: { $oid: A } } });
    assert.equal(read.isError, false, read.text);
    const parsed = JSON.parse(read.text);
    assert.equal(parsed.documents.length, 1);
    assert.deepEqual(Object.keys(parsed.documents[0]), ['_id', 'status', 'total', 'shipping', 'promo']);
    assert.deepEqual(parsed.documents[0].total, { $numberDecimal: '20.00' });
    assert.ok(read.text.includes('"$numberDecimal": "20.00"') || read.text.includes('"$numberDecimal":"20.00"'), 'the decimal keeps its exponent');

    const before = await docBytes(s.owner, 'orders', oid(A));
    const oplogBefore = await oplogCount(s.owner, 'orders');
    const proposal = await s.agent.call('propose', {
      collection: 'shop.orders',
      reason: 'Order A ships with UPS at the corrected total.',
      operations: [{ key: { _id: { $oid: A } }, set: { 'shipping.carrier': 'UPS', total: { $numberDecimal: '19.90' } }, unset: ['promo'] }],
    });
    assert.equal(proposal.status, 'pending');
    assert.equal(proposal.review_url, `http://localhost:${s.port}/changes/${proposal.change_id}`);
    assert.equal(proposal.documents.length, 1);
    assert.equal(proposal.documents[0].id, `{"$oid":"${A}"}`);
    const paths = proposal.documents[0].changed.map((c: any) => c.path);
    assert.deepEqual(paths.sort(), ['promo', 'shipping.carrier', 'total']);

    // Nothing is written before a person approves: the document byte for byte, no marker, no
    // transaction left open, no oplog entry for the collection (the preview was aborted).
    assert.deepEqual(await docBytes(s.owner, 'orders', oid(A)), before);
    assert.deepEqual(await markers(s.owner), []);
    assert.equal(await openTransactions(s.owner), 0);
    assert.equal(await oplogCount(s.owner, 'orders'), oplogBefore);

    // The page's data says which engine and which replica set (A11).
    const view = await s.browser.changeJson(proposal.change_id);
    assert.equal(view.engine, 'mongodb');
    assert.equal(view.database_identity.database, 'shop');
    assert.equal(view.database_identity.database_oid, '');
    assert.equal(view.database_identity.system_identifier, 'rs0');
    assert.equal(view.database_identity.server_version, await s.mongo.version());

    const response = await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE);
    assert.equal(response.status, 303);
    const status = await s.agent.call('status', { change_id: proposal.change_id });
    assert.equal(status.status, 'applied');

    // What the person reviewed is what is stored, byte for byte (plan 7.2, row 11).
    const stored = await docBytes(s.owner, 'orders', oid(A));
    assert.deepEqual(stored, afterBytes(s.dataDir, proposal.change_id));
    const fields = decode(stored!);
    assert.equal(plain(get(fields, 'promo')), undefined);
    assert.equal(fields[0]![0], '_id', '_id first');

    const marker = await markers(s.owner, proposal.change_id);
    assert.equal(marker.length, 1);
    assert.equal(plain(get(marker[0]!, 'digest')), proposal.digest);
    assert.equal(plain(get(marker[0]!, 'approver')), 'test reviewer');

    const a = status.receipt.authorisation;
    assert.equal(a.change_id, proposal.change_id);
    assert.equal(a.digest, proposal.digest);
    assert.equal(a.approver, 'test reviewer');
    assert.equal(a.method, 'passphrase');
    const e = status.receipt.execution;
    assert.equal(e.outcome, 'applied');
    assert.equal(e.transaction_id, '', 'MongoDB gives no transaction id Chopmark shows (A9)');
    assert.equal(e.learned_from, 'commit reply');
    const appliedAt = get(marker[0]!, 'appliedAt');
    assert.ok(appliedAt && appliedAt.t === 'date');
    assert.equal(e.transaction_time, new Date(Number(appliedAt.ms)).toISOString(), "the marker's time (A9)");
    assert.equal(await openTransactions(s.owner), 0);
  });

  test('MG-L-04 a whole document written back is stored with exactly its bytes, field order and _id first', async () => {
    const proposal = await s.agent.call('propose', {
      collection: 'shop.orders',
      reason: 'Order B is paid.',
      operations: [{ key: { _id: { $oid: B } }, set: { status: 'paid' } }],
    });
    const reviewed = afterBytes(s.dataDir, proposal.change_id);
    const status = await s.agent.call('status', { change_id: proposal.change_id });
    assert.equal(status.status, 'pending');
    await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE);
    assert.equal((await s.agent.call('status', { change_id: proposal.change_id })).status, 'applied');
    assert.deepEqual(await docBytes(s.owner, 'orders', oid(B)), reviewed);
    assert.deepEqual(decode(reviewed).map((f) => f[0]), ['_id', 'status', 'total']);
  });

  test('MG-L-05 a $set of a new nested path and an $unset: the after image is the one the server made in the preview, and apply stores exactly it', async () => {
    const id = '6566a1b2c3d4e5f6012345aa';
    await s.owner.insertRaw('shop', 'orders', [encode([['_id', oid(id)], ['status', str('open')], ['note', str('n')], ['qty', i32(1)]])]);
    const proposal = await s.agent.call('propose', {
      collection: 'shop.orders',
      reason: 'Record where the order came from.',
      operations: [{ key: { _id: { $oid: id } }, set: { 'meta.source.kind': 'agent', 'meta.source.at': { $date: { $numberLong: '0' } }, zz: 'last' }, unset: ['note'] }],
    });
    const reviewed = afterBytes(s.dataDir, proposal.change_id);
    const fields = decode(reviewed);
    // Existing fields keep their place, `note` is gone, the new ones follow (their order is the
    // server's choice: MG-F-03 records its rule; Chopmark stores whatever the preview made).
    assert.deepEqual(fields.map((f) => f[0]).slice(0, 3), ['_id', 'status', 'qty']);
    assert.deepEqual(fields.map((f) => f[0]).slice(3).sort(), ['meta', 'zz']);
    const meta = get(fields, 'meta');
    assert.ok(meta && meta.t === 'doc');
    const source = get(meta.v, 'source');
    assert.ok(source && source.t === 'doc', 'the server built the missing parents');
    assert.deepEqual(source.v.map((f) => f[0]).sort(), ['at', 'kind']);
    await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE);
    assert.equal((await s.agent.call('status', { change_id: proposal.change_id })).status, 'applied');
    assert.deepEqual(await docBytes(s.owner, 'orders', oid(id)), reviewed);
  });

  test('end to end (2026-era client negotiating the protocol): the same tools work', async () => {
    const modern = await connectAgent(s.server.base, s.token, 'auto');
    try {
      assert.equal(modern.client.getProtocolEra(), 'modern');
      const tools = await modern.client.listTools();
      assert.deepEqual(tools.tools.map((t) => t.name).sort(), ['describe', 'propose', 'propose_undo', 'read', 'status']);
      const proposal = await modern.call('propose', { collection: 'orders', reason: 'Order B goes back to open.', operations: [{ key: { _id: { $oid: B } }, set: { status: 'open' } }] });
      assert.equal(proposal.collection, 'shop.orders');
      await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE);
      assert.equal((await modern.call('status', { change_id: proposal.change_id })).status, 'applied');
      assert.equal((await markers(s.owner, proposal.change_id)).length, 1);
    } finally {
      await modern.close();
    }
  });

  test('the marker collection holds one marker per applied change and nothing else', async () => {
    const all = await s.owner.findRaw('shop', APPLIED);
    const applied = changeFiles(s.dataDir).filter((c) => c.status === 'applied');
    assert.equal(all.length, applied.length);
    for (const m of all.map(decode)) {
      assert.deepEqual(m.map((f) => f[0]), ['_id', 'digest', 'approver', 'appliedAt'], 'plan 7.7');
    }
  });
});
