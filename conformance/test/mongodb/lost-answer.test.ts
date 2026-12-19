// Twins of ../lost-answer.test.ts and ../commit-reply.test.ts on MongoDB, with MG-L-13 and
// MG-L-14 (TESTCASES.md): the reply to commitTransaction is lost, the request itself is lost,
// the connection drops before the commit is sent, Chopmark is killed inside the transaction,
// the reply is an error. The server runs with transactionLifetimeLimitSeconds=5 so recovery's
// wait (plan 7.6, step 2) is short.
//
// What must hold in every case: the status Chopmark ends with is what the server holds. Applied
// only with the marker committed and the document exactly the reviewed after image; not
// applied only with neither, and never before the transaction could no longer commit; unknown
// in between, never a guess. Recovery's commit retry uses the attempt's own session id and
// transaction number (plan 7.6, step 1).
//
// Assumptions: A1 to A9 (ASSUMPTIONS.md). MG-F-13 records what the server does with a commit
// request that never arrived (plan section 10.3: not known from the manual).

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { Agent, Browser, connectAgent, startServer } from '../helpers/chopmark.ts';
import { i32, oid, str, type Field } from './helpers/bson.ts';
import { SKIP_WITHOUT_SERVER } from './helpers/mongo-server.ts';
import { changeFiles, docBytes, finalStatus, markerCommits, markers, PASSPHRASE, startMongoScenario, type MongoScenario } from './helpers/scenario.ts';

const LIFETIME_S = 5;
const id = (n: number) => `6566a1b2c3d4e5f6012345${n.toString(16).padStart(2, '0')}`;
const order = (n: number): Field[] => [['_id', oid(id(n))], ['status', str('open')], ['qty', i32(1)]];

describe('lost answers on MongoDB', { skip: SKIP_WITHOUT_SERVER }, () => {
  let s: MongoScenario;
  before(async () => {
    s = await startMongoScenario({
      collections: [{ name: 'orders', docs: Array.from({ length: 10 }, (_, i) => order(i + 1)) }],
      tables: ['shop.orders'],
      viaProxy: true,
      server: { args: ['--setParameter', `transactionLifetimeLimitSeconds=${LIFETIME_S}`] },
      serveEnv: { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '500' },
    });
  });
  after(async () => {
    await s?.stop();
  });

  const propose = (n: number) => s.agent.call('propose', { collection: 'shop.orders', reason: `Order ${n} is paid.`, operations: [{ key: { _id: { $oid: id(n) } }, set: { status: 'paid' } }] });
  const reviewedAfter = (changeId: string) => Buffer.from(changeFiles(s.dataDir).find((c) => c.id === changeId).documents[0].after, 'base64');

  /** The status agrees with the server: applied iff the marker is committed once and the document is the after image. */
  async function consistent(n: number, changeId: string, status: any, before: Buffer | null): Promise<void> {
    const now = await docBytes(s.owner, 'orders', oid(id(n)));
    const commits = await markerCommits(s.owner, changeId);
    if (status.status === 'applied') {
      assert.equal(commits, 1);
      assert.deepEqual(now, reviewedAfter(changeId));
    } else {
      assert.equal(status.status, 'not applied');
      assert.equal(commits, 0);
      assert.deepEqual(await markers(s.owner, changeId), []);
      assert.deepEqual(now, before);
    }
  }

  test('MG-L-13 lost answer (b): the server commits and the reply is lost; unknown until recovery, then applied by the commit retry, with the same session and number', async () => {
    const p = await propose(1);
    s.proxy!.arm('drop-reply', 'commitTransaction');
    const first = await s.browser.decide(p.change_id, 'approve', PASSPHRASE);
    assert.equal(first.status, 303);
    const right = await s.agent.call('status', { change_id: p.change_id });
    assert.equal(right.status, 'unknown', 'a lost reply is never a guess');
    const status = await finalStatus(s, p.change_id);
    assert.equal(status.status, 'applied');
    assert.equal(status.receipt.execution.learned_from, 'recovery');
    await consistent(1, p.change_id, status, null);
    const commits = s.proxy!.commands('commitTransaction');
    assert.ok(commits.length >= 2, 'the commit was retried');
    for (const c of commits.slice(1)) {
      assert.equal(c.lsid, commits[0]!.lsid, 'the same session id');
      assert.equal(c.txnNumber, commits[0]!.txnNumber, 'the same transaction number');
    }
    // The attempt saved before the commit names them (plan 7.6).
    const record = changeFiles(s.dataDir).find((c) => c.id === p.change_id);
    assert.ok(record.attempt?.lsid && record.attempt?.txnNumber !== undefined, JSON.stringify(record.attempt));
  });

  test('MG-L-14 the commit request itself is lost: unknown, then recovery decides and agrees with the server, and says "not applied" only after the transaction could no longer commit', async (t) => {
    const p = await propose(2);
    const before = await docBytes(s.owner, 'orders', oid(id(2)));
    s.proxy!.arm('drop-request', 'commitTransaction');
    const approvedAt = Date.now();
    await s.browser.decide(p.change_id, 'approve', PASSPHRASE);
    assert.equal((await s.agent.call('status', { change_id: p.change_id })).status, 'unknown');
    const status = await finalStatus(s, p.change_id, 120_000);
    await consistent(2, p.change_id, status, before);
    if (status.status === 'not applied') {
      assert.ok(Date.now() - approvedAt >= LIFETIME_S * 1000, 'not applied only once the transaction could no longer commit');
      assert.ok(s.proxy!.commands('abortTransaction').length >= 1, 'recovery aborted it first (plan 7.6, step 2)');
    }
    t.diagnostic(`MG-F-13: with its commit request lost, the transaction ended ${status.status} (learned from ${status.receipt?.execution?.learned_from ?? 'recovery'})`);
  });

  test('lost connection before the commit is sent: the transaction cannot have committed, so the status is not applied at once and nothing is written', async () => {
    const p = await propose(3);
    const before = await docBytes(s.owner, 'orders', oid(id(3)));
    s.proxy!.arm('drop-request', 'update');
    await s.browser.decide(p.change_id, 'approve', PASSPHRASE);
    const status = await s.agent.call('status', { change_id: p.change_id });
    assert.equal(status.status, 'not applied');
    await consistent(3, p.change_id, status, before);
    await new Promise((r) => setTimeout(r, (LIFETIME_S + 2) * 1000));
    await consistent(3, p.change_id, status, before);
  });

  test('commit reply: an error reply after the commit was sent leaves the change unknown, never not applied; recovery then finds it applied', async () => {
    const p = await propose(4);
    s.proxy!.arm('error-reply', 'commitTransaction');
    await s.browser.decide(p.change_id, 'approve', PASSPHRASE);
    assert.equal((await s.agent.call('status', { change_id: p.change_id })).status, 'unknown');
    const status = await finalStatus(s, p.change_id);
    assert.equal(status.status, 'applied');
    await consistent(4, p.change_id, status, null);
  });

  test('crash while applying: Chopmark is killed inside the apply transaction; after a restart the status is unknown until recovery, then decided as the server holds it', async () => {
    const p = await propose(5);
    const before = await docBytes(s.owner, 'orders', oid(id(5)));
    const held = s.proxy!.arm('hold-request', 'commitTransaction');
    const approving = s.browser.decide(p.change_id, 'approve', PASSPHRASE).catch(() => null);
    await held.arrived;
    await s.agent.close().catch(() => {});
    await s.server.kill();
    held.release();
    await approving;
    s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port, env: s.serveEnv });
    s.agent = await connectAgent(s.server.base, s.token);
    s.browser = await Browser.unlocked(s.port, PASSPHRASE);
    const status = await finalStatus(s, p.change_id, 120_000);
    await consistent(5, p.change_id, status, before);
  });

  test('after the faults, the proxy passes traffic again and a change applies normally, learned from the commit reply', async () => {
    s.proxy!.disarm();
    const p = await propose(6);
    await s.browser.decide(p.change_id, 'approve', PASSPHRASE);
    const status = await s.agent.call('status', { change_id: p.change_id });
    assert.equal(status.status, 'applied');
    assert.equal(status.receipt.execution.learned_from, 'commit reply');
    await consistent(6, p.change_id, status, null);
  });
});
