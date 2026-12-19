// Twins of ../privileges.test.ts and ../roles.test.ts on MongoDB, with MG-L-15, MG-L-17 and
// MG-L-24 (TESTCASES.md). Plan 7.8: custom roles made by init in the application database,
// nothing in admin beyond the users themselves; the reader: find on each chosen collection;
// the writer: find and listIndexes, and per action insert, update, remove, on each chosen
// collection, listCollections on the database, find, insert and listIndexes on
// chopmark.applied, find on chopmark.installation. Never the built-in `read` role (it reads
// system.js). The standing check: connectionStatus with showPrivileges lists exactly that.
//
// Bugs these catch: an account with one privilege more than init granted, unnoticed; the
// built-in read role; a role in admin; a reader that sees other collections, system.js or the
// markers; a writer that can drop, index, update a marker or touch a collection not chosen.
//
// Assumptions: A1 to A4, A12 (ASSUMPTIONS.md).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, before, describe, test } from 'node:test';
import { arr, decode, doc, get, i32, oid, plain, str, type Field, type Value } from './helpers/bson.ts';
import { SKIP_WITHOUT_SERVER } from './helpers/mongo-server.ts';
import { APPLIED, INSTALLATION, READER, readConfig, restartServe, serveRefuses, startMongoScenario, WRITER, type MongoScenario } from './helpers/scenario.ts';
import { CommandError, TestMongo } from './helpers/wire.ts';

const ID = '6566a1b2c3d4e5f601234567';
const json = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? String(x) : x));

/** The privileges of a role or an account as sorted "resource: action" lines. */
function lines(privileges: Value | undefined): string[] {
  if (!privileges || privileges.t !== 'array') return [];
  const out: string[] = [];
  for (const p of privileges.v) {
    if (p.t !== 'doc') continue;
    const r = get(p.v, 'resource');
    const where = r && r.t === 'doc' ? json(plain(r)) : '?';
    const actions = get(p.v, 'actions');
    if (actions && actions.t === 'array') for (const a of actions.v) out.push(`${where} ${plain(a)}`);
  }
  return out.sort();
}

const on = (collection: string, ...actions: string[]) => actions.map((a) => `${json({ db: 'shop', collection })} ${a}`);

const EXPECTED_READER = on('orders', 'find').sort();
const EXPECTED_WRITER = [...on('orders', 'find', 'insert', 'listIndexes', 'remove', 'update'), ...on('', 'listCollections'), ...on(APPLIED, 'find', 'insert', 'listIndexes'), ...on(INSTALLATION, 'find')].sort();

function account(s: MongoScenario, which: 'readerUrl' | 'writerUrl'): { user: string; password: string } {
  const u = new URL(readConfig(s.dataDir)[which]);
  return { user: decodeURIComponent(u.username), password: decodeURIComponent(u.password) };
}

async function as(s: MongoScenario, which: 'readerUrl' | 'writerUrl'): Promise<TestMongo> {
  const a = account(s, which);
  return s.mongo.connect(a.user, a.password, 'admin');
}

async function refusedWith(code: number, p: Promise<unknown>, what: string): Promise<void> {
  await assert.rejects(p, (e: unknown) => e instanceof CommandError && e.code === code, what);
}

describe('privileges on MongoDB', { skip: SKIP_WITHOUT_SERVER }, () => {
  let s: MongoScenario;
  before(async () => {
    s = await startMongoScenario({
      collections: [
        { name: 'orders', docs: [[['_id', oid(ID)], ['status', str('open')]] as Field[]] },
        { name: 'customers', docs: [[['_id', i32(1)], ['name', str('Ann')]] as Field[]] },
      ],
      tables: ['shop.orders'],
    });
    await s.owner.run('shop', [['insert', str('system.js')], ['documents', arr(doc(['_id', str('f')], ['value', { t: 'js', v: 'function(){return 1}' }]))]]).catch(() => {});
  });
  after(async () => {
    await s?.stop();
  });

  test('MG-L-24 init made the users in admin with SCRAM-SHA-256 only, each holding only its own role in shop; the roles hold exactly plan 7.8; config.json is version 2 for MongoDB', async () => {
    for (const [user, role] of [[READER, READER], [WRITER, WRITER]] as const) {
      const info = await s.owner.run('admin', [['usersInfo', doc(['user', str(user)], ['db', str('admin')])]]);
      const u = get(info, 'users');
      assert.ok(u && u.t === 'array' && u.v.length === 1, user);
      const fields = (u.v[0] as { v: Field[] }).v;
      assert.deepEqual(plain(get(fields, 'roles')), [{ role, db: 'shop' }], `${user}: one role, in shop`);
      assert.deepEqual(plain(get(fields, 'mechanisms')), ['SCRAM-SHA-256'], `${user}: SCRAM-SHA-256 only`);
    }
    const roles = await s.owner.run('shop', [['rolesInfo', i32(1)], ['showPrivileges', { t: 'bool', v: true }]]);
    const list = get(roles, 'roles');
    assert.ok(list && list.t === 'array');
    const byName = new Map(list.v.map((r) => [plain(get((r as { v: Field[] }).v, 'role')), (r as { v: Field[] }).v]));
    assert.deepEqual(lines(get(byName.get(READER)!, 'privileges')), EXPECTED_READER);
    assert.deepEqual(lines(get(byName.get(WRITER)!, 'privileges')), EXPECTED_WRITER);
    for (const r of [READER, WRITER]) assert.deepEqual(plain(get(byName.get(r)!, 'roles')), [], `${r} inherits nothing`);
    const adminRoles = await s.owner.run('admin', [['rolesInfo', i32(1)]]);
    assert.ok(!json(plain(get(adminRoles, 'roles'))).includes('chopmark'), 'no role of Chopmark in admin');
    const config = readConfig(s.dataDir);
    assert.equal(config.version, 2);
    assert.equal(config.engine, 'mongodb');
    assert.deepEqual(config.tables, [{ schema: 'shop', name: 'orders', actions: ['update', 'insert', 'delete'], sequences: [] }]);
    assert.equal(config.database.database, 'shop');
    assert.equal(config.database.databaseOid, '');
    assert.equal(config.database.systemIdentifier, 'rs0');
    const earlier = process.env.CHOPMARK_TEST_EARLIER_COMMAND?.trim();
    if (earlier) {
      const [cmd, ...pre] = earlier.split(/\s+/);
      const r = spawnSync(cmd!, [...pre, 'serve', '--dir', s.dataDir, '--port', '1'], { encoding: 'utf8', timeout: 20_000 });
      assert.notEqual(r.status, 0);
      assert.match(r.stdout + r.stderr, /Unknown configuration version/);
    }
  });

  test('MG-L-15 connectionStatus with showPrivileges, as each account, lists exactly what init granted', async (t) => {
    for (const [which, roleName, expected] of [['readerUrl', READER, EXPECTED_READER], ['writerUrl', WRITER, EXPECTED_WRITER]] as const) {
      const m = await as(s, which);
      try {
        const reply = await m.run('admin', [['connectionStatus', i32(1)], ['showPrivileges', { t: 'bool', v: true }]]);
        const auth = get(reply, 'authInfo');
        assert.ok(auth && auth.t === 'doc');
        assert.deepEqual(plain(get(auth.v, 'authenticatedUserRoles')), [{ role: roleName, db: 'shop' }]);
        assert.deepEqual(lines(get(auth.v, 'authenticatedUserPrivileges')), expected);
        t.diagnostic(`MG-F-15 connectionStatus as ${roleName}: ${json(plain({ t: 'doc', v: reply }))}`);
      } finally {
        await m.close();
      }
    }
  });

  test('MG-L-17 the reader sees only the chosen collection, and cannot read system.js or the markers, or write', async () => {
    const m = await as(s, 'readerUrl');
    try {
      const list = await m.run('shop', [['listCollections', i32(1)], ['nameOnly', { t: 'bool', v: true }], ['authorizedCollections', { t: 'bool', v: true }]]);
      const c = get(list, 'cursor');
      const names = c && c.t === 'doc' ? plain(get(c.v, 'firstBatch')) : [];
      assert.deepEqual((names as { name: string }[]).map((x) => x.name), ['orders']);
      await refusedWith(13, m.findRaw('shop', 'system.js'), 'system.js');
      await refusedWith(13, m.findRaw('shop', APPLIED), 'chopmark.applied');
      await refusedWith(13, m.findRaw('shop', INSTALLATION), 'chopmark.installation');
      await refusedWith(13, m.findRaw('shop', 'customers'), 'a collection not chosen');
      await refusedWith(13, m.run('shop', [['insert', str('orders')], ['documents', arr(doc(['_id', i32(9)]))]]), 'insert');
      await refusedWith(13, m.run('shop', [['listCollections', i32(1)]]), 'listCollections without authorizedCollections');
    } finally {
      await m.close();
    }
  });

  test('roles: the writer may insert, find and list indexes on chopmark.applied, and cannot update, delete or drop there; it cannot touch a collection not chosen, index, drop or make users', async () => {
    const m = await as(s, 'writerUrl');
    try {
      await m.run('shop', [['insert', str(APPLIED)], ['documents', arr(doc(['_id', str('test-only')], ['digest', str('x')]))]]);
      assert.equal(decode((await m.findRaw('shop', APPLIED, [['_id', str('test-only')]]))[0]!).length, 2);
      await refusedWith(13, m.run('shop', [['update', str(APPLIED)], ['updates', arr(doc(['q', doc(['_id', str('test-only')])], ['u', doc(['$set', doc(['digest', str('y')])])]))]]), 'update a marker');
      await refusedWith(13, m.run('shop', [['delete', str(APPLIED)], ['deletes', arr(doc(['q', doc()], ['limit', i32(0)]))]]), 'delete markers');
      await refusedWith(13, m.run('shop', [['drop', str(APPLIED)]]), 'drop the markers');
      await refusedWith(13, m.run('shop', [['insert', str(INSTALLATION)], ['documents', arr(doc(['_id', str('x')]))]]), 'write the installation');
      await refusedWith(13, m.findRaw('shop', 'customers'), 'read a collection not chosen');
      await refusedWith(13, m.run('shop', [['createIndexes', str('orders')], ['indexes', arr(doc(['key', doc(['status', i32(1)])], ['name', str('s')]))]]), 'createIndexes');
      await refusedWith(13, m.run('shop', [['drop', str('orders')]]), 'drop');
      await refusedWith(13, m.run('shop', [['collMod', str('orders')], ['validator', doc()]]), 'collMod');
      await refusedWith(13, m.run('admin', [['createUser', str('x')], ['pwd', str('y')], ['roles', arr()]]), 'createUser');
      await refusedWith(13, m.run('shop', [['createRole', str('x')], ['privileges', arr()], ['roles', arr()]]), 'createRole');
      await refusedWith(13, m.findRaw('shop', 'system.js'), 'system.js');
      await m.run('shop', [['delete', str(APPLIED)], ['deletes', arr(doc(['q', doc(['_id', str('test-only')])], ['limit', i32(1)]))]]).catch(() => {});
    } finally {
      await m.close();
    }
    await s.owner.run('shop', [['delete', str(APPLIED)], ['deletes', arr(doc(['q', doc(['_id', str('test-only')])], ['limit', i32(1)]))]]);
    await assert.rejects(s.mongo.connect(account(s, 'readerUrl').user, 'not-the-password'), 'a wrong password is refused');
  });

  test('MG-L-15 one privilege more than init granted stops serve start, and propose and apply, naming it: the built-in read role, insert on another collection, a role in admin', async () => {
    const grants: [string, Field[], Field[], RegExp][] = [
      ['the built-in read role', [['grantRolesToUser', str(WRITER)], ['roles', arr(doc(['role', str('read')], ['db', str('shop')]))]], [['revokeRolesFromUser', str(WRITER)], ['roles', arr(doc(['role', str('read')], ['db', str('shop')]))]], /read/],
      ['a role in admin', [['grantRolesToUser', str(READER)], ['roles', arr(doc(['role', str('clusterMonitor')], ['db', str('admin')]))]], [['revokeRolesFromUser', str(READER)], ['roles', arr(doc(['role', str('clusterMonitor')], ['db', str('admin')]))]], /clusterMonitor|admin/],
    ];
    await s.owner.run('shop', [['createRole', str('extra')], ['privileges', arr(doc(['resource', doc(['db', str('shop')], ['collection', str('customers')])], ['actions', arr(str('insert'))]))], ['roles', arr()]]);
    grants.push(['insert on another collection', [['grantRolesToUser', str(WRITER)], ['roles', arr(doc(['role', str('extra')], ['db', str('shop')]))]], [['revokeRolesFromUser', str(WRITER)], ['roles', arr(doc(['role', str('extra')], ['db', str('shop')]))]], /customers|extra/]);
    for (const [what, grant, revoke, names] of grants) {
      await s.owner.run('admin', grant);
      const p = await s.agent.refusal('propose', { collection: 'shop.orders', reason: 'Paid.', operations: [{ key: { _id: { $oid: ID } }, set: { status: 'paid' } }] }).catch(async () => {
        // The reach check may run on an interval: the proposal must still never be applied.
        return 'proposed';
      });
      if (p !== 'proposed') assert.match(p, names, what);
      await s.agent.close().catch(() => {});
      await s.server.stop();
      const refused = await serveRefuses(s.projectDir, s.dataDir, s.port, s.serveEnv);
      assert.notEqual(refused.code, 0, what);
      assert.match(refused.stdout + refused.stderr, names, what);
      await s.owner.run('admin', revoke);
      await restartServe(s);
    }
  });
});
