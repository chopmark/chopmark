// MG-L-20 and MG-L-21 (TESTCASES.md): which collections and which documents can be changed.
// Plan 7.1 and 7.2: ordinary collections only (capped, time series, clustered, views and
// collections with encryptedFields are read only, each with its reason); a TTL index is allowed
// with a note; a validator is part of the shape; documents holding encrypted values (binary
// subtype 6), deprecated types or duplicate field names cannot be changed.
//
// Bugs these catch: a write offered on a collection where a transaction cannot write or where
// documents expire or are encrypted by the client; a validator's refusal hidden or turned into
// something else; validationAction "warn" letting a bad document through unseen; a document
// whose bytes Chopmark cannot read exactly changed anyway.
//
// Assumptions: A1 to A10 (ASSUMPTIONS.md).

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { bin, doc, encode, i32, oid, str, symbol, undef, type Field } from './helpers/bson.ts';
import { SKIP_WITHOUT_SERVER } from './helpers/mongo-server.ts';
import { changeFiles, docBytes, startMongoScenario, type MongoScenario } from './helpers/scenario.ts';

const ID = '6566a1b2c3d4e5f601234567';
const plainDoc: Field[] = [['_id', oid(ID)], ['status', str('open')], ['qty', i32(1)]];

describe('collections on MongoDB', { skip: SKIP_WITHOUT_SERVER }, () => {
  let s: MongoScenario;
  before(async () => {
    s = await startMongoScenario({
      collections: [
        { name: 'orders', docs: [plainDoc] },
        { name: 'capped_log', create: [['capped', { t: 'bool', v: true }], ['size', i32(1 << 20)]], docs: [plainDoc] },
        { name: 'metrics', create: [['timeseries', doc(['timeField', str('t')])]] },
        { name: 'orders_view', create: [['viewOn', str('orders')], ['pipeline', { t: 'array', v: [] }]] },
        { name: 'clustered', create: [['clusteredIndex', doc(['key', doc(['_id', i32(1)])], ['unique', { t: 'bool', v: true }])]], docs: [plainDoc] },
        { name: 'secrets', create: [['encryptedFields', doc(['fields', { t: 'array', v: [] }])]], docs: [plainDoc] },
        { name: 'sessions', indexes: [[['key', doc(['at', i32(1)])], ['name', str('at_1')], ['expireAfterSeconds', i32(86_400)]]], docs: [plainDoc] },
        { name: 'strict', create: [['validator', doc(['qty', doc(['$type', str('int')])])]], docs: [plainDoc] },
        { name: 'lenient', create: [['validator', doc(['qty', doc(['$type', str('int')])])], ['validationAction', str('warn')]], docs: [plainDoc] },
      ],
      tables: ['shop.orders', 'shop.capped_log', 'shop.metrics', 'shop.orders_view', 'shop.clustered', 'shop.secrets', 'shop.sessions', 'shop.strict', 'shop.lenient'],
    });
  });
  after(async () => {
    await s?.stop();
  });

  test('MG-L-20 capped, time series, views, clustered collections and collections with encryptedFields are read only, each with its reason; a TTL index is allowed with a note', async () => {
    const described = await s.agent.call('describe', {});
    const by = (name: string) => described.collections.find((c: any) => c.collection === `shop.${name}`);
    for (const [name, reason] of [
      ['capped_log', /capped/],
      ['metrics', /time series/],
      ['orders_view', /view/],
      ['clustered', /clustered/],
      ['secrets', /encrypt/],
    ] as [string, RegExp][]) {
      const c = by(name);
      assert.ok(c, name);
      for (const action of ['update', 'insert', 'delete']) {
        assert.equal(c.actions[action].possible, false, `${name}: ${action}`);
        assert.match(c.actions[action].reasons.join(' '), reason, `${name}: ${action}`);
      }
      const refusal = await s.agent.refusal('propose', { collection: `shop.${name}`, reason: 'Paid.', operations: [{ key: { _id: { $oid: ID } }, set: { status: 'paid' } }] });
      assert.match(refusal, reason, name);
    }
    const ttl = by('sessions');
    assert.equal(ttl.actions.update.possible, true);
    assert.match(JSON.stringify(ttl.notes ?? ttl), /TTL|expire/i, 'the note that documents can disappear by themselves');
    for (const action of ['update', 'insert', 'delete']) assert.equal(by('orders').actions[action].possible, true);
  });

  test('MG-L-20 a validator that rejects the after document refuses the preview with the server\'s message; nothing is pending', async () => {
    const refusal = await s.agent.refusal('propose', { collection: 'shop.strict', reason: 'Quantity as text.', operations: [{ key: { _id: { $oid: ID } }, set: { qty: 'one' } }] });
    assert.match(refusal, /Document failed validation/);
    assert.equal(changeFiles(s.dataDir).filter((c) => c.status === 'pending' && c.table?.name === 'strict').length, 0);
  });

  test('MG-L-20 with validationAction "warn" the preview shows the document as it would be stored, and says the validator would have refused it', async () => {
    const p = await s.agent.call('propose', { collection: 'shop.lenient', reason: 'Quantity as text.', operations: [{ key: { _id: { $oid: ID } }, set: { qty: 'one' } }] });
    assert.equal(p.status, 'pending');
    const qty = p.documents[0].changed.find((c: any) => c.path === 'qty');
    assert.deepEqual([qty.type_before, qty.type_after, qty.after], ['int32', 'string', '"one"']);
    const page = await s.browser.open(p.change_id);
    assert.match(page.html, /validat/i, 'the page says the validator only warns');
  });

  test('MG-L-21 documents holding an encrypted value, a deprecated type or two fields of one name cannot be changed', async (t) => {
    const cases: [string, Buffer, RegExp][] = [
      ['binary subtype 6', encode([['_id', i32(101)], ['card', bin(6, Buffer.from([1, 2, 3]))]]), /encrypt|subtype 6/i],
      ['undefined', encode([['_id', i32(102)], ['u', undef()]]), /undefined|deprecated/i],
      ['symbol', encode([['_id', i32(103)], ['y', symbol('s')]]), /symbol|deprecated/i],
      ['two fields of one name', encode([['_id', i32(104)], ['a', i32(1)], ['a', i32(2)]]), /twice|duplicate|same name/i],
    ];
    for (const [what, bytes, reason] of cases) {
      try {
        await s.owner.insertRaw('shop', 'orders', [bytes]);
      } catch (e) {
        t.diagnostic(`MG-F-21: the server refused to store a document with ${what}: ${(e as Error).message}`);
        continue;
      }
      const idNumber = [101, 102, 103, 104][cases.findIndex((c) => c[0] === what)]!;
      const before = await docBytes(s.owner, 'orders', i32(idNumber));
      const refusal = await s.agent.refusal('propose', { collection: 'shop.orders', reason: 'Touch it.', operations: [{ key: { _id: { $numberInt: String(idNumber) } }, set: { status: 'x' } }] });
      assert.match(refusal, reason, what);
      assert.deepEqual(await docBytes(s.owner, 'orders', i32(idNumber)), before, what);
    }
  });
});
