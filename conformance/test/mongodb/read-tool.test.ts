// The read tool on a live server: MG-L-16 and the read probes MG-P-MR and MG-P-MB (PROBES.md),
// with twins of ../read-cancel.test.ts and ../advisory-lock.test.ts (TESTCASES.md). Plan 7.9:
// `find` or `aggregate` built by Chopmark from parts; a refused operator never reaches the
// server; maxTimeMS is what is left of readTimeoutMs, then Chopmark stops waiting, kills the
// cursor and closes.
//
// "Nothing ran" is read from the server's profiler (level 2 on the application database): no
// operation of the reader holds the refused request. "No lasting change" is read from the
// collections' counts and contents, and the list of collections.
//
// Bugs these catch: a denylist that a nesting slips through; a write stage ($out, $merge)
// reaching the server through "read"; server-side JavaScript run; a read that lifts its own
// time limit; a cursor left open; a read that can hold anything an apply waits on.
//
// Assumptions: A1 to A6, A13 (ASSUMPTIONS.md).

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { arr, doc, encode, get, i32, oid, plain, str, type Field } from './helpers/bson.ts';
import { SKIP_WITHOUT_SERVER } from './helpers/mongo-server.ts';
import { allDocs, PASSPHRASE, profile, profiled, READER, startMongoScenario, type MongoScenario } from './helpers/scenario.ts';

const JS = { body: 'function(){return 1}', args: [], lang: 'js' };
const ACC = { init: 'function(){return 0}', accumulate: 'function(s){return s}', accumulateArgs: [], merge: 'function(a,b){return a}', lang: 'js' };

const REFUSED: [string, Record<string, unknown>][] = [
  ['MR01 $where', { collection: 'shop.invoices', filter: { $where: 'sleep(3000) || true' } }],
  ['$where in $or in $elemMatch', { collection: 'shop.invoices', filter: { items: { $elemMatch: { $or: [{ qty: 1 }, { $where: 'true' }] } } } }],
  ['MR02 $function', { collection: 'shop.invoices', pipeline: [{ $addFields: { x: { $function: JS } } }] }],
  ['$function in $facet', { collection: 'shop.invoices', pipeline: [{ $facet: { f: [{ $addFields: { x: { $function: JS } } }] } }] }],
  ['MR03 $accumulator', { collection: 'shop.invoices', pipeline: [{ $group: { _id: null, x: { $accumulator: ACC } } }] }],
  ['MR04 $expr $function in $and', { collection: 'shop.invoices', filter: { $and: [{ a: 1 }, { $expr: { $function: JS } }] } }],
  ['MB05 $out', { collection: 'shop.empty', pipeline: [{ $match: {} }, { $out: 'invoices' }] }],
  ['MB06 $merge', { collection: 'shop.invoices', pipeline: [{ $project: { status: 'x' } }, { $merge: { into: 'invoices', whenMatched: 'merge' } }] }],
  ['MB07 $out to another database', { collection: 'shop.invoices', pipeline: [{ $out: { db: 'other', coll: 'copy' } }] }],
  ['MR11 $lookup', { collection: 'shop.invoices', pipeline: [{ $lookup: { from: 'ledger', localField: 'a', foreignField: 'b', as: 'c' } }] }],
  ['MR11 $unionWith into another database', { collection: 'shop.invoices', pipeline: [{ $unionWith: { coll: 'system.users', pipeline: [] } }] }],
  ['MR06 explain', { collection: 'shop.invoices', pipeline: [{ $out: 'x' }], explain: true }],
  ['MR09 findAndModify through options', { collection: 'shop.invoices', filter: {}, update: { $set: { status: 'void' } }, new: true }],
  ['a time limit of its own', { collection: 'shop.invoices', filter: {}, maxTimeMS: 600000 }],
];

describe('the read tool on MongoDB', { skip: SKIP_WITHOUT_SERVER }, () => {
  let s: MongoScenario;
  before(async () => {
    const invoices: Field[][] = Array.from({ length: 50 }, (_, i) => [['_id', i32(i + 1)], ['status', str('open')], ['items', arr(doc(['qty', i32(1)]))]]);
    const big: Buffer[] = Array.from({ length: 20_000 }, (_, i) => encode([['_id', i32(i)], ['v', i32(i % 97)], ['s', str('x'.repeat(50))]]));
    s = await startMongoScenario({
      collections: [{ name: 'invoices', docs: invoices }, { name: 'ledger', docs: [[['_id', i32(1)]]] }, { name: 'empty' }, { name: 'big', docs: big }],
      tables: ['shop.invoices', 'shop.empty', 'shop.big'],
      serveEnv: { CHOPMARK_LIMIT_READ_TIMEOUT_MS: '1500', CHOPMARK_LIMIT_READ_MAX_ROWS: '100' },
    });
    await profile(s.owner, 2);
  });
  after(async () => {
    await s?.stop();
  });

  test('MG-L-16, MG-P-MR, MG-P-MB every refused request is refused before it reaches the server; nothing ran and nothing changed', async () => {
    const before = await allDocs(s.owner, 'invoices');
    const collections = await s.owner.run('shop', [['listCollections', i32(1)], ['nameOnly', { t: 'bool', v: true }]]);
    for (const [what, request] of REFUSED) {
      const r = await s.agent.raw('read', request);
      assert.equal(r.isError, true, `${what}: ${r.text.slice(0, 300)}`);
    }
    const ops = await profiled(s.owner, READER);
    const text = JSON.stringify(ops.map((o) => plain({ t: 'doc', v: o })), (_, v) => (typeof v === 'bigint' ? String(v) : v));
    for (const word of ['$where', '$function', '$accumulator', '$out', '$merge', '$lookup', '$unionWith', 'findAndModify', 'explain']) {
      assert.ok(!text.includes(word), `${word} never reached the server`);
    }
    assert.deepEqual(await allDocs(s.owner, 'invoices'), before, 'invoices unchanged');
    assert.deepEqual(
      plain(get((get(await s.owner.run('shop', [['listCollections', i32(1)], ['nameOnly', { t: 'bool', v: true }]]), 'cursor') as { v: Field[] }).v, 'firstBatch')),
      plain(get((get(collections, 'cursor') as { v: Field[] }).v, 'firstBatch')),
      'no collection made or dropped',
    );
  });

  test('read: an ordinary find and pipeline answer in Canonical Extended JSON, held to readMaxRows, saying when they were cut', async () => {
    const found = await s.agent.call('read', { collection: 'shop.invoices', filter: { status: 'open' }, sort: { _id: 1 }, limit: 3 });
    assert.equal(found.documents.length, 3);
    assert.deepEqual(found.documents[0], { _id: { $numberInt: '1' }, status: 'open', items: [{ qty: { $numberInt: '1' } }] });
    const cut = await s.agent.call('read', { collection: 'shop.big', filter: {} });
    assert.equal(cut.documents.length, 100);
    assert.equal(cut.truncated, true);
    const grouped = await s.agent.call('read', { collection: 'shop.big', pipeline: [{ $group: { _id: '$v', n: { $sum: 1 } } }, { $sort: { _id: 1 } }, { $limit: 2 }] });
    assert.deepEqual(grouped.documents[0], { _id: { $numberInt: '0' }, n: { $numberInt: '207' } });
  });

  test('MG-L-16 read-cancel: a slow aggregation is stopped at the deadline on the server, and its cursor is killed', async () => {
    const started = Date.now();
    const r = await s.agent.raw('read', {
      collection: 'shop.big',
      pipeline: [{ $project: { r: { $range: [0, 5000] } } }, { $unwind: '$r' }, { $group: { _id: { $mod: ['$r', 7919] }, n: { $sum: 1 } } }, { $sort: { n: -1 } }],
    });
    const took = Date.now() - started;
    assert.equal(r.isError, true, r.text.slice(0, 300));
    assert.match(r.text, /time|1500|deadline|took longer/i);
    assert.ok(took < 6000, `answered in ${took} ms`);
    await new Promise((res) => setTimeout(res, 1000));
    const ops = await s.owner.run('admin', [['currentOp', i32(1)], ['$all', { t: 'bool', v: true }]]);
    const running = JSON.stringify(plain({ t: 'doc', v: ops }), (_, v) => (typeof v === 'bigint' ? String(v) : v));
    assert.ok(!running.includes('$range'), 'no part of the aggregation still runs');
    const cursors = await s.owner.run('admin', [['aggregate', i32(1)], ['pipeline', arr(doc(['$currentOp', doc(['idleCursors', { t: 'bool', v: true }], ['allUsers', { t: 'bool', v: true }])]), doc(['$match', doc(['type', str('idleCursor')])]))], ['cursor', doc()]]);
    const idle = get((get(cursors, 'cursor') as { v: Field[] }).v, 'firstBatch');
    assert.ok(idle && idle.t === 'array' && !JSON.stringify(plain(idle), (_, v) => (typeof v === 'bigint' ? String(v) : v)).includes(READER), 'no cursor of the reader left open');
  });

  test('advisory-lock twin: the agent cannot delay an apply through read (a read holds nothing an apply waits on)', async () => {
    const p = await s.agent.call('propose', { collection: 'shop.invoices', reason: 'Invoice 1 is paid.', operations: [{ key: { _id: { $numberInt: '1' } }, set: { status: 'paid' } }] });
    const slow = s.agent.raw('read', { collection: 'shop.big', pipeline: [{ $project: { r: { $range: [0, 5000] } } }, { $unwind: '$r' }, { $count: 'n' }] });
    await new Promise((r) => setTimeout(r, 200));
    const started = Date.now();
    assert.equal((await s.browser.decide(p.change_id, 'approve', PASSPHRASE)).status, 303);
    assert.equal((await s.agent.call('status', { change_id: p.change_id })).status, 'applied');
    assert.ok(Date.now() - started < 1500, 'the apply did not wait for the read');
    await slow;
  });
});
