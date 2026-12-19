// Twins of ../limits.test.ts, ../flood.test.ts, ../sizes.test.ts and ../memory.test.ts on
// MongoDB (TESTCASES.md, K-limits-*, K-flood-*, K-sizes-*, K-memory-*). maxRows is 200 on a
// MongoDB install (plan 7.1; 10.1, item 12); maxImageBytes is 4 MiB, under MongoDB's 16 MiB.
//
// Bugs these catch: a limit counted on operations but not on documents; an image over the
// budget read whole before it is refused; a flood of pending changes kept; more database work
// for the agent at once than allowed; a catalog answer (a huge validator) held in memory.
//
// Assumptions: A1 to A9 (ASSUMPTIONS.md).

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { doc, encode, i32, str, type Field } from './helpers/bson.ts';
import { SKIP_WITHOUT_SERVER } from './helpers/mongo-server.ts';
import { changeFiles, serveRefuses, startMongoScenario, restartServe, type MongoScenario } from './helpers/scenario.ts';

describe('limits on MongoDB', { skip: SKIP_WITHOUT_SERVER }, () => {
  let s: MongoScenario;
  before(async () => {
    const docs: Buffer[] = Array.from({ length: 250 }, (_, i) => encode([['_id', i32(i)], ['status', str('open')]]));
    docs.push(encode([['_id', i32(1000)], ['blob', str('x'.repeat(3 * 1024 * 1024))]]));
    s = await startMongoScenario({
      collections: [{ name: 'orders', docs }],
      tables: ['shop.orders'],
      serveEnv: { CHOPMARK_LIMIT_MAX_PENDING_CHANGES: '5', CHOPMARK_LIMIT_MAX_CONCURRENT_DATABASE_WORK: '2', CHOPMARK_LIMIT_READ_TIMEOUT_MS: '4000' },
    });
  });
  after(async () => {
    await s?.stop();
  });
  const ops = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ key: { _id: { $numberInt: String(from + i) } }, set: { status: 'paid' } }));
  const clean = async () => {
    for (const c of changeFiles(s.dataDir).filter((c) => c.status === 'pending')) await s.browser.decide(c.id, 'reject', 'tests approve with this passphrase');
  };

  test('more than 200 documents are refused; exactly 200 are accepted', async () => {
    const ok = await s.agent.call('propose', { collection: 'shop.orders', reason: 'Two hundred.', operations: ops(0, 200) });
    assert.equal(ok.documents.length, 200);
    const r = await s.agent.refusal('propose', { collection: 'shop.orders', reason: 'Too many.', operations: ops(0, 201) });
    assert.equal(r, 'A change may touch at most 200 documents; this one has 201 operations. Split it into smaller changes.');
    await clean();
  });

  test('image size limit: a change whose before and after images exceed maxImageBytes is refused, and nothing is pending', async () => {
    const r = await s.agent.refusal('propose', { collection: 'shop.orders', reason: 'Big.', operations: [{ key: { _id: { $numberInt: '1000' } }, set: { more: 'x'.repeat(1024 * 1024 + 10) } }] });
    assert.match(r, /maxImageBytes|bytes|too large/i);
    assert.equal(changeFiles(s.dataDir).filter((c) => c.status === 'pending').length, 0);
  });

  test('a reason is required, and the reason is one sentence of at most 500 characters', async () => {
    assert.equal(await s.agent.refusal('propose', { collection: 'shop.orders', reason: '', operations: ops(0, 1) }), 'Give one sentence of reason for the change.');
    assert.equal(await s.agent.refusal('propose', { collection: 'shop.orders', reason: 'x'.repeat(501), operations: ops(0, 1) }), 'The reason is longer than 500 characters; give one sentence.');
  });

  test('finding 13: pending changes are limited in number; past the limit a proposal is refused, and deciding one makes room', async () => {
    const made: string[] = [];
    for (let i = 0; i < 5; i++) made.push((await s.agent.call('propose', { collection: 'shop.orders', reason: `P ${i}.`, operations: ops(i, 1) })).change_id);
    const r = await s.agent.refusal('propose', { collection: 'shop.orders', reason: 'One more.', operations: ops(10, 1) });
    assert.match(r, /pending|waiting/i);
    await s.browser.decide(made[0]!, 'reject', 'tests approve with this passphrase');
    assert.equal((await s.agent.call('propose', { collection: 'shop.orders', reason: 'Room now.', operations: ops(10, 1) })).status, 'pending');
    await clean();
  });

  test('finding 13: database work for the agent is limited: of six slow reads sent at once, at most two run, the rest are refused at once', async () => {
    const slow = { collection: 'shop.orders', pipeline: [{ $project: { r: { $range: [0, 20000] } } }, { $unwind: '$r' }, { $count: 'n' }] };
    const results = await Promise.all(Array.from({ length: 6 }, () => s.agent.raw('read', slow)));
    const refusedAtOnce = results.filter((r) => r.isError && /busy|at once|try again/i.test(r.text));
    assert.ok(refusedAtOnce.length >= 4, results.map((r) => r.text.slice(0, 80)).join('\n'));
  });

  test('memory: a catalog answer larger than catalogMaxBytes (a validator of 2 MB) is refused, not kept: serve does not start on it', async () => {
    const big = doc(['$or', { t: 'array', v: Array.from({ length: 40_000 }, (_, i) => doc([`f${i}`, str('x'.repeat(40))])) }]);
    await s.owner.run('shop', [['collMod', str('orders')], ['validator', big], ['validationLevel', str('off')]] as Field[]);
    await s.agent.close().catch(() => {});
    await s.server.stop();
    const refused = await serveRefuses(s.projectDir, s.dataDir, s.port, { ...s.serveEnv, CHOPMARK_LIMIT_CATALOG_MAX_BYTES: '1000000' });
    assert.notEqual(refused.code, 0);
    assert.match(refused.stdout + refused.stderr, /catalogMaxBytes|too large|bytes/i);
    await s.owner.run('shop', [['collMod', str('orders')], ['validator', doc()]]);
    await restartServe(s);
  });
});
