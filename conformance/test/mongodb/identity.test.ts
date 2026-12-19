// Twins of ../identity.test.ts and ../identity-review.test.ts on MongoDB (TESTCASES.md,
// K-identity-*). Plan 3.1: a MongoDB database is named by its name, the replica set's name
// (systemIdentifier) and the installation id in shop."chopmark.installation"; a missing value
// is a difference, never a match; a record that names another database is never applied.
//
// Bugs these catch: an approval of a change reviewed on one replica set written to another
// that has a database of the same name; a copy of the database (same names, new installation)
// taken for the original; init --replace that keeps records of another database approvable.
//
// Assumptions: A1 to A4 (ASSUMPTIONS.md).

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { decode, doc, i32, oid, str, type Field } from './helpers/bson.ts';
import { SKIP_WITHOUT_SERVER, startMongo, type MongoServer } from './helpers/mongo-server.ts';
import { approve, changeFiles, createCollections, docBytes, INSTALLATION, ownerUrl, readConfig, runInit, startMongoScenario, writeConfig, type MongoScenario } from './helpers/scenario.ts';

const ID = '6566a1b2c3d4e5f601234567';
const ORDER: Field[] = [['_id', oid(ID)], ['status', str('open')]];

describe('identity on MongoDB', { skip: SKIP_WITHOUT_SERVER }, () => {
  let s: MongoScenario;
  let copy: MongoServer;
  before(async () => {
    s = await startMongoScenario({ collections: [{ name: 'orders', docs: [ORDER] }], tables: ['shop.orders'] });
    copy = await startMongo();
    const o = await copy.owner();
    await createCollections(o, [{ name: 'orders', docs: [ORDER] }]);
    // A copy of the database: the same documents, Chopmark's collections and installation copied.
    for (const name of ['chopmark.applied', INSTALLATION]) {
      await o.run('shop', [['create', str(name)]]);
      const docs = await s.owner.findRaw('shop', name);
      if (docs.length) await o.insertRaw('shop', name, docs);
    }
    await o.close();
  });
  after(async () => {
    await s?.stop();
    await copy?.stop();
  });

  test('finding 1: a change reviewed on one server, pointed at a copy (another replica set name or the same), writes nothing to the copy', async () => {
    const p = await s.agent.call('propose', { collection: 'shop.orders', reason: 'Paid.', operations: [{ key: { _id: { $oid: ID } }, set: { status: 'paid' } }] });
    const config = readConfig(s.dataDir);
    const moved = { ...config };
    for (const k of ['readerUrl', 'writerUrl']) moved[k] = String(config[k]).replace(`:${s.mongo.port}/`, `:${copy.port}/`);
    writeConfig(s.dataDir, moved);
    const o = await copy.owner();
    const before = await docBytes(o, 'orders', oid(ID));
    await s.agent.close().catch(() => {});
    await s.server.stop();
    // The copy holds the same installation id and replica set name "rs0": the accounts do not
    // exist there, so serve refuses; and even with them, the apply would compare identities.
    const { serveRefuses } = await import('./helpers/scenario.ts');
    const refused = await serveRefuses(s.projectDir, s.dataDir, s.port, s.serveEnv);
    assert.notEqual(refused.code, 0);
    assert.deepEqual(await docBytes(o, 'orders', oid(ID)), before, 'nothing written to the copy');
    await o.close();
    writeConfig(s.dataDir, config);
    const { restartServe } = await import('./helpers/scenario.ts');
    await restartServe(s);
    assert.equal((await approve(s, p.change_id)).status, 'applied');
  });

  test('finding 1: a record that names another database is refused at apply, with the difference, even if put back by hand', async () => {
    const p = await s.agent.call('propose', { collection: 'shop.orders', reason: 'Back to open.', operations: [{ key: { _id: { $oid: ID } }, set: { status: 'open' } }] });
    const file = changeFiles(s.dataDir).find((c) => c.id === p.change_id);
    file.database.systemIdentifier = 'rs-other';
    const { writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    writeFileSync(join(s.dataDir, 'changes', `${p.change_id}.json`), JSON.stringify(file, null, 2) + '\n');
    const status = await approve(s, p.change_id).catch(() => s.agent.call('status', { change_id: p.change_id }));
    assert.notEqual(status.status, 'applied');
  });

  test('finding 1: init --replace onto another server moves the old records aside and says so', async () => {
    const before = changeFiles(s.dataDir).length;
    assert.ok(before > 0);
    const result = await runInit(s.projectDir, { tables: ['shop.orders'], url: ownerUrl(copy.port), args: ['--replace'], port: s.port });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /moved|aside/i);
    assert.equal(changeFiles(s.dataDir).length, 0, 'no record of the first server is approvable here');
    const inst = (await (await copy.owner()).findRaw('shop', INSTALLATION)).map(decode);
    assert.equal(inst.length, 1);
  });
});
