// Twins of ../actions.test.ts and ../outcome-save.test.ts on MongoDB (TESTCASES.md,
// K-actions-*, K-outcome-save-1). Plan 7.8: the writer holds insert, update and remove only
// per action granted; `--actions` narrows them; an action not granted is refused with the way
// to grant it. Finding 10: the outcome is saved once the data directory can be written again.
//
// Assumptions: A1 to A9 (ASSUMPTIONS.md).

import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { i32, str, type Field } from './helpers/bson.ts';
import { SKIP_WITHOUT_SERVER } from './helpers/mongo-server.ts';
import { docBytes, finalStatus, PASSPHRASE, readConfig, startMongoScenario, type MongoScenario } from './helpers/scenario.ts';

const order = (n: number): Field[] => [['_id', i32(n)], ['status', str('open')]];

describe('actions on MongoDB', { skip: SKIP_WITHOUT_SERVER }, () => {
  let s: MongoScenario;
  before(async () => {
    s = await startMongoScenario({ collections: [{ name: 'orders', docs: [order(1), order(2)] }], tables: ['shop.orders'], initArgs: ['--actions', 'update'] });
  });
  after(async () => {
    await s?.stop();
  });

  test('actions: --actions narrows what init grants, and an action it left out is refused with the way to grant it', async () => {
    assert.deepEqual(readConfig(s.dataDir).tables[0].actions, ['update']);
    const described = await s.agent.call('describe', {});
    assert.equal(described.collections[0].actions.update.possible, true);
    assert.equal(described.collections[0].actions.insert.possible, false);
    assert.equal(described.collections[0].actions.delete.possible, false);
    const r = await s.agent.refusal('propose', { collection: 'shop.orders', reason: 'Gone.', operations: [{ delete: { _id: { $numberInt: '1' } } }] });
    assert.match(r, /init --replace|--actions/);
  });

  test('actions: --actions takes only update, insert and delete', async () => {
    const { runInit } = await import('./helpers/scenario.ts');
    const r = await runInit(s.projectDir, { dir: join(s.projectDir, '.other'), tables: ['shop.orders'], url: s.appUrl, args: ['--actions', 'update,drop'] });
    assert.notEqual(r.code, 0);
    assert.match(r.stdout + r.stderr, /drop/);
  });

  test('finding 10: the outcome is saved once the data directory can be written again, without a restart', async () => {
    const p = await s.agent.call('propose', { collection: 'shop.orders', reason: 'Paid.', operations: [{ key: { _id: { $numberInt: '2' } }, set: { status: 'paid' } }] });
    const changes = join(s.dataDir, 'changes');
    const decided = s.browser.decide(p.change_id, 'approve', PASSPHRASE);
    await new Promise((r) => setTimeout(r, 300));
    chmodSync(changes, 0o500);
    await decided.catch(() => null);
    await new Promise((r) => setTimeout(r, 1500));
    chmodSync(changes, 0o700);
    const status = await finalStatus(s, p.change_id);
    assert.equal(status.status, 'applied');
    assert.ok(await docBytes(s.owner, 'orders', i32(2)));
  });
});
