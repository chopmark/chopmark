// Twin of ../once.test.ts on MongoDB, with MG-L-08 (TESTCASES.md): one change is applied once,
// whatever happens to its approvals. "Once" is read from the server: the number of committed
// transactions that inserted the change's marker (an oplog entry), never from Chopmark's word.
//
// Bugs these catch: a second approval that writes again; two approvals at the same moment
// that both commit; two Chopmark processes on copies of one data directory that each apply;
// an earlier attempt's marker not looked for first.
//
// Assumptions: A1 to A9 (ASSUMPTIONS.md).

import assert from 'node:assert/strict';
import { cpSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { Browser, connectAgent, startServer } from '../helpers/chopmark.ts';
import { i32, oid, str, type Field } from './helpers/bson.ts';
import { SKIP_WITHOUT_SERVER } from './helpers/mongo-server.ts';
import { finalStatus, freePort, markerCommits, markers, PASSPHRASE, startMongoScenario, type MongoScenario } from './helpers/scenario.ts';

const id = (n: number) => `6566a1b2c3d4e5f6012345${n.toString(16).padStart(2, '0')}`;
const order = (n: number): Field[] => [['_id', oid(id(n))], ['status', str('open')], ['qty', i32(1)]];

describe('once on MongoDB', { skip: SKIP_WITHOUT_SERVER }, () => {
  let s: MongoScenario;
  before(async () => {
    s = await startMongoScenario({ collections: [{ name: 'orders', docs: [order(1), order(2), order(3)] }], tables: ['shop.orders'] });
  });
  after(async () => {
    await s?.stop();
  });

  const propose = (n: number) => s.agent.call('propose', { collection: 'shop.orders', reason: `Order ${n} is paid.`, operations: [{ key: { _id: { $oid: id(n) } }, set: { status: 'paid' } }] });

  test('twice: approving the same change a second time is refused, and it is applied exactly once', async () => {
    const p = await propose(1);
    assert.equal((await s.browser.decide(p.change_id, 'approve', PASSPHRASE)).status, 303);
    assert.equal((await s.agent.call('status', { change_id: p.change_id })).status, 'applied');
    const again = await s.browser.decide(p.change_id, 'approve', PASSPHRASE);
    assert.notEqual(again.status, 500);
    const status = await s.agent.call('status', { change_id: p.change_id });
    assert.equal(status.status, 'applied');
    assert.equal(status.history.filter((h: any) => h.status === 'applied').length, 1);
    assert.equal(await markerCommits(s.owner, p.change_id), 1, 'one committed transaction');
    assert.equal((await markers(s.owner, p.change_id)).length, 1);
  });

  test('twice: two approvals of one change sent at the same moment apply it exactly once', async () => {
    const p = await propose(2);
    const second = await Browser.unlocked(s.port, PASSPHRASE);
    await Promise.all([s.browser.decide(p.change_id, 'approve', PASSPHRASE), second.decide(p.change_id, 'approve', PASSPHRASE)]);
    const status = await finalStatus(s, p.change_id);
    assert.equal(status.status, 'applied');
    assert.equal(await markerCommits(s.owner, p.change_id), 1);
  });

  test('MG-L-08 twice: two Chopmark processes applying the same change (copied data directory) apply it exactly once; the second says an earlier attempt applied it', async () => {
    const p = await propose(3);
    const copy = join(s.projectDir, '.chopmark-copy');
    cpSync(s.dataDir, copy, { recursive: true });
    const port2 = await freePort();
    const other = await startServer({ cwd: s.projectDir, dir: copy, port: port2 });
    try {
      const otherBrowser = await Browser.unlocked(port2, PASSPHRASE);
      await Promise.all([s.browser.decide(p.change_id, 'approve', PASSPHRASE), otherBrowser.decide(p.change_id, 'approve', PASSPHRASE)]);
      const otherAgent = await connectAgent(other.base, s.token);
      try {
        const a = await finalStatus(s, p.change_id);
        const b = await finalStatusOf(otherAgent, p.change_id);
        assert.deepEqual([a.status, b.status], ['applied', 'applied']);
        assert.equal(await markerCommits(s.owner, p.change_id), 1, 'one commit between them');
        const notes = [a, b].map((x) => JSON.stringify(x.history));
        assert.ok(notes.some((n) => /applied by an earlier attempt/.test(n)), `one of them learned it from the marker: ${notes.join('\n')}`);
      } finally {
        await otherAgent.close();
      }
    } finally {
      await other.stop();
    }
  });
});

async function finalStatusOf(agent: Awaited<ReturnType<typeof connectAgent>>, changeId: string): Promise<any> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const status = await agent.call('status', { change_id: changeId });
    if (status.status !== 'unknown' && status.status !== 'approved') return status;
    if (Date.now() > deadline) throw new Error('no final status');
    await new Promise((r) => setTimeout(r, 200));
  }
}
