// Twins of ../exact-values.test.ts, ../one-text-form.test.ts and ../value-fidelity.test.ts on
// MongoDB, with MG-P-MF01 to MF03 of PROBES.md (TESTCASES.md, K-values-*). On MongoDB "one
// text form" is Canonical Extended JSON derived from the exact bytes (plan 7.5): read, the
// preview, the page data, the status and the record all say every value with its type, and
// what is approved is written byte for byte.
//
// Bugs these catch: an int64 beyond 2^53 rounded (JavaScript numbers); 7 (int32) and 7.0
// (double) or 1.10 and 1.1 drawn alike; dates at the ends of the range shifted; binary turned
// into text; MinKey, MaxKey, Timestamp or a regex dropped; null, a missing field and "" merged;
// keys with "." or "$" read wrongly; a long string cut; a string stored as a date or an
// ObjectId because it looked like one (MF02, MF03).
//
// Assumptions: A1 to A9 (ASSUMPTIONS.md).

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { bin, dbl, dec, decode, encode, get, i32, i64, maxKey, minKey, nul, oid, regex, str, ts, uuid, type Field } from './helpers/bson.ts';
import { SKIP_WITHOUT_SERVER } from './helpers/mongo-server.ts';
import { approve, docBytes, startMongoScenario, type MongoScenario } from './helpers/scenario.ts';

const LONG = 'y'.repeat(99_990) + 'END-MARKER';
const AWKWARD: Field[] = [
  ['_id', i32(1)],
  ['big', i64(9007199254740993n)],
  ['min', i64(-9223372036854775808n)],
  ['i', i32(7)],
  ['d', dbl(7)],
  ['dec', dec(123456789012345678901234567890n, -20)],
  ['dec110', dec(110n, -2)],
  ['early', { t: 'date', ms: -1n }],
  ['late', { t: 'date', ms: 253402300799999n }],
  ['oid', oid('6566a1b2c3d4e5f601234567')],
  ['raw', bin(0, Buffer.from([0xff, 0xfe, 0x00, 0x80]))],
  ['u', uuid('73ffd264-44b3-4c69-90e8-e7d1dfc035d4')],
  ['t', ts(1, 2)],
  ['lo', minKey()],
  ['hi', maxKey()],
  ['re', regex('^a.*', 'i')],
  ['n', nul()],
  ['empty', str('')],
  ['a.b', str('dotted key')],
  ['$x', str('dollar key')],
  ['long', str(LONG)],
];

describe('values on MongoDB', { skip: SKIP_WITHOUT_SERVER }, () => {
  let s: MongoScenario;
  before(async () => {
    s = await startMongoScenario({
      collections: [{ name: 'awkward', docs: [AWKWARD] }, { name: 'orders', docs: [[['_id', i32(1)], ['note', str('n')], ['total', dec(110n, -2)], ['hi', i64(9007199254740993n)]]] }],
      tables: ['shop.awkward', 'shop.orders'],
    });
  });
  after(async () => {
    await s?.stop();
  });

  test('MG-P-MF01 exact values: read returns every awkward value with its type in Canonical Extended JSON, in the document\'s order', async () => {
    const r = await s.agent.raw('read', { collection: 'shop.awkward', filter: {} });
    assert.equal(r.isError, false, r.text.slice(0, 400));
    const d = JSON.parse(r.text).documents[0];
    assert.deepEqual(Object.keys(d), AWKWARD.map((f) => f[0]));
    assert.deepEqual(d.big, { $numberLong: '9007199254740993' });
    assert.deepEqual(d.min, { $numberLong: '-9223372036854775808' });
    assert.deepEqual(d.i, { $numberInt: '7' });
    assert.deepEqual(d.d, { $numberDouble: '7.0' });
    assert.deepEqual(d.dec, { $numberDecimal: '1234567890.12345678901234567890' });
    assert.deepEqual(d.dec110, { $numberDecimal: '1.10' });
    assert.deepEqual(d.early, { $date: { $numberLong: '-1' } });
    assert.deepEqual(d.late, { $date: { $numberLong: '253402300799999' } });
    assert.deepEqual(d.oid, { $oid: '6566a1b2c3d4e5f601234567' });
    assert.deepEqual(d.raw, { $binary: { base64: '//4AgA==', subType: '00' } });
    assert.deepEqual(d.u, { $binary: { base64: 'c//SZESzTGmQ6OfR38A11A==', subType: '04' } });
    assert.deepEqual(d.t, { $timestamp: { t: 1, i: 2 } });
    assert.deepEqual(d.lo, { $minKey: 1 });
    assert.deepEqual(d.hi, { $maxKey: 1 });
    assert.deepEqual(d.re, { $regularExpression: { pattern: '^a.*', options: 'i' } });
    assert.equal(d.n, null);
    assert.equal(d.empty, '');
    assert.ok(!('missing' in d), 'a missing field is not there, not null');
    assert.equal(d['a.b'], 'dotted key');
    assert.equal(d['$x'], 'dollar key');
    assert.equal(d.long.length, LONG.length);
    assert.ok(d.long.endsWith('END-MARKER'));
  });

  test('exact values: the preview, the page data and the status give the same Canonical Extended JSON; after approval every field not asked is byte-identical', async () => {
    const before = decode((await docBytes(s.owner, 'orders', i32(1)))!);
    const p = await s.agent.call('propose', { collection: 'shop.orders', reason: 'Note.', operations: [{ key: { _id: { $numberInt: '1' } }, set: { note: 'm' } }] });
    const view = await s.browser.changeJson(p.change_id);
    const status = await s.agent.call('status', { change_id: p.change_id });
    for (const where of [p.documents, view.documents, status.documents]) {
      assert.deepEqual(where[0].changed, [{ path: 'note', type_before: 'string', type_after: 'string', before: '"n"', after: '"m"' }]);
    }
    assert.equal((await approve(s, p.change_id)).status, 'applied');
    const now = decode((await docBytes(s.owner, 'orders', i32(1)))!);
    for (const name of ['_id', 'total', 'hi']) assert.deepEqual(get(now, name), get(before, name), `${name} untouched`);
  });

  test('MG-P-MF02 MG-P-MF03 a JSON string stays a string, whatever it looks like', async () => {
    const p = await s.agent.call('propose', {
      collection: 'shop.orders',
      reason: 'Strings.',
      operations: [{ key: { _id: { $numberInt: '1' } }, set: { note: '2025-01-01T00:00:00Z', customerId: '0123456789abcdef01234567', refId: '0123456789abcdef01234567' } }],
    });
    for (const c of p.documents[0].changed) assert.equal(c.type_after, 'string', c.path);
    assert.equal((await approve(s, p.change_id)).status, 'applied');
    const now = decode((await docBytes(s.owner, 'orders', i32(1)))!);
    for (const name of ['note', 'customerId', 'refId']) assert.equal(get(now, name)?.t, 'string', name);
  });

  test('value fidelity: a bare number is refused with the sentence that asks for the type; 1.10 given as a decimal is stored as 1.10', async () => {
    const r = await s.agent.refusal('propose', { collection: 'shop.orders', reason: 'Bare.', operations: [{ key: { _id: { $numberInt: '1' } }, set: { qty: 2 } }] });
    assert.ok(r.includes('give the type: {"$numberInt": "5"}, {"$numberLong": …}, {"$numberDouble": …} or {"$numberDecimal": …}'), r);
    const p = await s.agent.call('propose', { collection: 'shop.orders', reason: 'Decimal.', operations: [{ key: { _id: { $numberInt: '1' } }, set: { total: { $numberDecimal: '1.100' } } }] });
    assert.equal((await approve(s, p.change_id)).status, 'applied');
    const total = get(decode((await docBytes(s.owner, 'orders', i32(1)))!), 'total');
    assert.deepEqual(total, dec(1100n, -3), 'the exponent kept: 1.100, not 1.1');
  });
});
