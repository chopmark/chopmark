// MG-L-09 to MG-L-11 (TESTCASES.md): what another client's write does to an apply, and an
// apply held too long. Plan 7.2, row 9: reads are not checked at commit, so every document
// compared is also written; a write by another client after the transaction's snapshot makes
// Chopmark's write conflict; a write after Chopmark's waits (or fails; the design found both
// sentences in the manual, and either is safe).
//
// Bugs these catch: an apply that compares, then writes over a document another client changed
// in between; a conflict reported as applied or as unknown; another client's write slipping in
// between Chopmark's write and its commit; a transaction held past its lifetime reported as
// anything but not applied.
//
// Assumptions: A1 to A9 (ASSUMPTIONS.md).

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { arr, doc, i32, oid, str, type Field } from './helpers/bson.ts';
import { SKIP_WITHOUT_SERVER } from './helpers/mongo-server.ts';
import { changeFiles, docBytes, finalStatus, markerCommits, markers, ownerSet, PASSPHRASE, startMongoScenario, type MongoScenario } from './helpers/scenario.ts';
import { decode, plain, get } from './helpers/bson.ts';

const id = (n: number) => `6566a1b2c3d4e5f6012345${n.toString(16).padStart(2, '0')}`;
const order = (n: number): Field[] => [['_id', oid(id(n))], ['status', str('open')], ['qty', i32(1)]];

describe('conflicts on MongoDB', { skip: SKIP_WITHOUT_SERVER }, () => {
  let s: MongoScenario;
  before(async () => {
    s = await startMongoScenario({
      collections: [{ name: 'orders', docs: [order(1), order(2)] }],
      tables: ['shop.orders'],
      viaProxy: true,
      serveEnv: { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '500' },
    });
  });
  after(async () => {
    await s?.stop();
  });

  const propose = (n: number) => s.agent.call('propose', { collection: 'shop.orders', reason: `Order ${n} is paid.`, operations: [{ key: { _id: { $oid: id(n) } }, set: { status: 'paid' } }] });

  test('MG-L-09 a write by another client after the apply read its document and before it wrote it: a write conflict, not applied, nothing written', async () => {
    const p = await propose(1);
    // The apply's compare has run inside its transaction when its write (`update`) reaches the proxy.
    const held = s.proxy!.arm('hold-request', 'update');
    const approving = s.browser.decide(p.change_id, 'approve', PASSPHRASE);
    await held.arrived;
    await ownerSet(s.owner, 'orders', oid(id(1)), [['status', str('cancelled')]]);
    const theirs = await docBytes(s.owner, 'orders', oid(id(1)));
    held.release();
    await approving;
    const status = await finalStatus(s, p.change_id);
    assert.equal(status.status, 'not applied', JSON.stringify(status));
    assert.deepEqual(await docBytes(s.owner, 'orders', oid(id(1))), theirs, "the other client's write stands; Chopmark's is not written");
    assert.equal(await markerCommits(s.owner, p.change_id), 0);
    assert.deepEqual(await markers(s.owner, p.change_id), []);
  });

  test("MG-L-10 another client's write while the apply holds the document does not land before the apply ends", async (t) => {
    const p = await propose(2);
    const held = s.proxy!.arm('hold-request', 'commitTransaction');
    const approving = s.browser.decide(p.change_id, 'approve', PASSPHRASE);
    await held.arrived;
    let theirs = 'pending' as string;
    let error = '';
    const other = s.owner
      .run('shop', [['update', str('orders')], ['updates', arr(doc(['q', doc(['_id', oid(id(2))])], ['u', doc(['$set', doc(['note', str('other client')])])]))], ['maxTimeMS', i32(30_000)]])
      .then(() => (theirs = 'done'))
      .catch((e: Error) => {
        theirs = 'failed';
        error = e.message;
      });
    await new Promise((r) => setTimeout(r, 1500));
    assert.notEqual(theirs, 'done', "the other client's write did not land while Chopmark's transaction held the document");
    held.release();
    await approving;
    assert.equal((await finalStatus(s, p.change_id)).status, 'applied');
    await other;
    const now = decode((await docBytes(s.owner, 'orders', oid(id(2))))!);
    assert.equal(plain(get(now, 'status')), 'paid');
    if (theirs === 'done') assert.equal(plain(get(now, 'note')), 'other client', 'it landed after the commit, on top of it');
    t.diagnostic(`MG-F-10: the other client's write ${theirs === 'done' ? 'waited and landed after the commit' : `failed: ${error}`}`);
  });
});

describe('a transaction held past its lifetime on MongoDB', { skip: SKIP_WITHOUT_SERVER }, () => {
  let s: MongoScenario;
  before(async () => {
    s = await startMongoScenario({
      collections: [{ name: 'orders', docs: [order(3)] }],
      tables: ['shop.orders'],
      viaProxy: true,
      server: { args: ['--setParameter', 'transactionLifetimeLimitSeconds=5'] },
      serveEnv: { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '500' },
    });
  });
  after(async () => {
    await s?.stop();
  });

  test('MG-L-11 an apply held past transactionLifetimeLimitSeconds is aborted by the server and ends not applied, nothing written', async () => {
    const p = await s.agent.call('propose', { collection: 'shop.orders', reason: 'Order 3 is paid.', operations: [{ key: { _id: { $oid: id(3) } }, set: { status: 'paid' } }] });
    const before = await docBytes(s.owner, 'orders', oid(id(3)));
    const held = s.proxy!.arm('hold-request', 'commitTransaction');
    const approving = s.browser.decide(p.change_id, 'approve', PASSPHRASE);
    await held.arrived;
    // The server's reaper runs periodically; wait well past the lifetime.
    await new Promise((r) => setTimeout(r, 75_000));
    held.release();
    await approving;
    const status = await finalStatus(s, p.change_id, 120_000);
    assert.equal(status.status, 'not applied');
    assert.deepEqual(await docBytes(s.owner, 'orders', oid(id(3))), before);
    assert.equal(await markerCommits(s.owner, p.change_id), 0);
  });
});
