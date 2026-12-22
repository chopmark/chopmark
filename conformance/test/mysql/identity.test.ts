// Twin of ../identity.test.ts on MySQL (engines plan 8.2 (a): "another server (another
// @@server_uuid), another schema, another installation"; plan 3.1, 6.2 rows 32 and 33, 6.9),
// with MY-REC-08, MY-REC-06, MY-S-15 (= MY-DUR-01) and MY-S-16. A change reviewed on one
// database is never applied to another, and is never decided from another: the identity is
// the schema's name, the server's @@server_uuid and the id in chopmark.installation, read on
// the live connection by preview, apply and recovery alike. A server that is read only, or
// that could lose a commit Chopmark already called applied, is never the judge either.
//
// Bugs these catch: an identity stamped from the configuration instead of read from the
// connection (a preview through a proxy that reaches another server would be stamped as the
// right one); an apply or a recovery that compares the schema name only (a server made again
// from a copy, or a replica after a failover, has another uuid); recovery that decides
// "not applied" on another server, or "applied" on a read-only one; propose or apply on a
// server with innodb_flush_log_at_trx_commit other than 1 (a crash could undo a commit
// Chopmark called applied) or with read_only or super_read_only on.
//
// Assumptions: A2, A9, A10, A14, A26, A-B6, A-B7 (ASSUMPTIONS.md; A-B* in this group's fragment).

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { sleep, waitFor } from '../helpers/chopmark.ts';
import { hexText, markers, rowsAsText } from './helpers/inspect.ts';
import { literal, startMysql, type MysqlServer } from './helpers/mysql-server.ts';
import { assertNoWitness, untilSealedFound } from './helpers/no-witness.ts';
import {
  changeFiles,
  createAppDatabase,
  finalStatus,
  ownerUrl,
  PASSPHRASE,
  readConfig,
  READER,
  runInit,
  startMysqlScenario,
  statuses,
  WRITER,
  type MysqlScenario,
} from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE customers (id INT PRIMARY KEY, plan VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO customers (id, plan) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20) SELECT i, 'free' FROM n;
`;
const SERVE_ENV = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200' };

let s: MysqlScenario;
let other: MysqlServer;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.customers'], viaProxy: true, serveEnv: SERVE_ENV });
  other = await startMysql();
  await createAppDatabase(other, SCHEMA);
});

after(async () => {
  await s?.stop();
  await other?.stop();
});

async function propose(id: string, plan: string): Promise<string> {
  return (await s.agent.call('propose', { table: 'app.customers', reason: 'A customer changes plan.', operations: [{ key: { id }, set: { plan } }] })).change_id;
}

async function plan(id: string): Promise<string> {
  return (await rowsAsText(s.db, 'app.customers')).find((r) => r.id === id)!.plan!;
}

async function approved(changeId: string): Promise<any> {
  assert.equal((await s.browser.decide(changeId, 'approve', PASSPHRASE)).status, 303);
  return s.agent.call('status', { change_id: changeId });
}

/** Lets recovery run at least three more rounds, then a little longer, and returns the status. */
async function afterRounds(changeId: string): Promise<any> {
  const start = (await s.agent.call('status', { change_id: changeId })).recovery?.attempts ?? 0;
  await waitFor('three more recovery attempts', async () => {
    const st = await s.agent.call('status', { change_id: changeId });
    return st.status !== 'unknown' || (st.recovery?.attempts ?? 0) >= start + 3 ? st : undefined;
  });
  await sleep(1000);
  return s.agent.call('status', { change_id: changeId });
}

/** Approves a change and holds its COMMIT; recovery's new connections go nowhere until the returned function is called. */
async function heldCommit(changeId: string): Promise<() => void> {
  const fired = s.proxy!.arm('COMMIT', 'hold').then((info) => {
    s.proxy!.retarget(join(s.mysql.dir, 'nowhere.sock'));
    return info;
  });
  assert.equal((await s.browser.decide(changeId, 'approve', PASSPHRASE)).status, 303);
  assert.match(await fired, /holding COMMIT/);
  assert.equal((await s.agent.call('status', { change_id: changeId })).status, 'unknown');
  return () => s.proxy!.retarget(s.mysql.socket);
}

test('identity (MySQL): init records what tells this database from another, as read on the live server: the schema, @@server_uuid as the system identifier, no oid, the version and the installation id; the writer reads @@server_uuid with no grant of its own', async () => {
  const config = readConfig(s.dataDir);
  const live = await s.db.objects('SELECT @@server_uuid AS uuid, @@version AS version, (SELECT id FROM chopmark.installation) AS installation');
  assert.equal(config.database.database, 'app');
  assert.equal(config.database.databaseOid, '');
  assert.equal(config.database.systemIdentifier, live[0]!.uuid);
  assert.equal(config.database.serverVersion, live[0]!.version);
  assert.equal(config.database.installationId, live[0]!.installation);
  assert.match(config.database.installationId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  // The installation id is Chopmark's own random uuid (plan 6.5), not one from UUID(), which carries the server's node.
  assert.notEqual(config.database.installationId.slice(24), live[0]!.uuid!.slice(24));
  // The change view says the same (A14).
  const id = await propose('20', 'pro');
  const view = await s.browser.changeJson(id);
  assert.equal(view.engine, 'mysql');
  assert.deepEqual(view.database_identity, { database: 'app', database_oid: '', system_identifier: live[0]!.uuid, server_version: live[0]!.version });
  assert.equal((await s.browser.decide(id, 'reject', PASSPHRASE)).status, 303);
});

test('identity: a preview whose connection reaches another database is refused and leaves no change', async () => {
  // The other server gets the same accounts, with the same passwords, and its own chopmark database.
  const project = join(other.dir, 'project');
  mkdirSync(project);
  const setup = await runInit(project, { tables: ['app.customers'], url: ownerUrl(other), clientConfig: null });
  assert.equal(setup.code, 0, setup.stdout + setup.stderr);
  const config = readConfig(s.dataDir);
  const root = await other.root();
  try {
    for (const [account, url] of [
      [READER, config.readerUrl],
      [WRITER, config.writerUrl],
    ] as const) {
      await root.exec(`ALTER USER '${account}'@'localhost' IDENTIFIED BY ${literal(decodeURIComponent(new URL(url).password))}`);
    }
    const otherUuid = (await root.value('SELECT @@server_uuid'))!;
    const ourUuid = (await s.db.value('SELECT @@server_uuid'))!;
    assert.notEqual(otherUuid, ourUuid);
    const before = changeFiles(s.dataDir).length;
    s.proxy!.retarget(other.socket);
    try {
      const result = await s.agent.raw('propose', { table: 'app.customers', reason: 'Customer 1 moves to pro.', operations: [{ key: { id: '1' }, set: { plan: 'pro' } }] });
      assert.equal(result.isError, true, `the preview on the other server was accepted: ${result.text.slice(0, 300)}`);
      assert.match(result.text, /not the database Chopmark was set up for/);
      assert.ok(result.text.includes(otherUuid) && result.text.includes(ourUuid), `the refusal names both servers' uuids: ${result.text}`);
      assert.equal(changeFiles(s.dataDir).length, before);
    } finally {
      s.proxy!.retarget(s.mysql.socket);
    }
    assert.equal(await root.value("SELECT plan FROM app.customers WHERE id = 1"), 'free');
  } finally {
    await root.end();
  }
});

test('MY-REC-08: the same data under another @@server_uuid (auto.cnf removed): propose and apply refuse, an unknown change stays unknown in recovery, and once the old uuid is back recovery decides', async () => {
  const pending = await propose('2', 'pro');
  const unknown = await propose('3', 'pro');
  // An unknown change whose transaction the server rolled back: the truth is "not applied".
  const reconnect = await heldCommit(unknown);
  s.proxy!.release('drop');
  const autoCnf = join(s.mysql.dataDir, 'auto.cnf');
  const original = readFileSync(autoCnf, 'utf8');
  const ourUuid = (await s.db.value('SELECT @@server_uuid'))!;
  await s.db.end();
  await s.mysql.restart({ newServerUuid: true });
  s.db = await s.mysql.root();
  const newUuid = (await s.db.value('SELECT @@server_uuid'))!;
  assert.notEqual(newUuid, ourUuid);
  reconnect();
  try {
    const st = await afterRounds(unknown);
    assert.equal(st.status, 'unknown', `recovery decided on another server: ${st.status}: ${st.status_reason}`);
    assert.ok(st.status_reason.includes(newUuid), `the reason names the server it reached: ${st.status_reason}`);
    const refused = await s.agent.raw('propose', { table: 'app.customers', reason: 'Customer 4 moves to pro.', operations: [{ key: { id: '4' }, set: { plan: 'pro' } }] });
    assert.equal(refused.isError, true, refused.text.slice(0, 300));
    assert.match(refused.text, /not the database Chopmark was set up for/);
    const applied = await approved(pending);
    assert.equal(applied.status, 'not applied', applied.status_reason);
    assert.ok(applied.status_reason.includes(newUuid) && applied.status_reason.includes(ourUuid), `the reason names both uuids: ${applied.status_reason}`);
    assert.equal(await plan('2'), 'free');
    assert.deepEqual(await markers(s.db, pending), []);
  } finally {
    // The server's identity as it was: auto.cnf is read only when mysqld starts.
    writeFileSync(autoCnf, original);
    await s.db.end();
    await s.mysql.restart();
    s.db = await s.mysql.root();
  }
  assert.equal(await s.db.value('SELECT @@server_uuid'), ourUuid);
  const final = await finalStatus(s, unknown);
  assert.equal(final.status, 'not applied', final.status_reason);
  assert.deepEqual(statuses(final), ['pending', 'approved', 'unknown', 'not applied']);
  assert.equal(await plan('3'), 'free');
});

test('identity (MySQL): another installation (chopmark.installation holds another id): propose refuses and a pending change is not applied; with the id put back, both work', async () => {
  const pending = await propose('5', 'pro');
  const ours = (await s.db.value('SELECT id FROM chopmark.installation'))!;
  const theirs = '0f0e0d0c-0b0a-4908-8706-050403020100';
  await s.db.exec(`UPDATE chopmark.installation SET id = ${hexText(theirs)}`);
  try {
    const refused = await s.agent.raw('propose', { table: 'app.customers', reason: 'Customer 6 moves to pro.', operations: [{ key: { id: '6' }, set: { plan: 'pro' } }] });
    assert.equal(refused.isError, true, refused.text.slice(0, 300));
    assert.match(refused.text, /not the database Chopmark was set up for/);
    assert.ok(refused.text.includes(theirs) && refused.text.includes(ours), `the refusal names both installation ids: ${refused.text}`);
    const status = await approved(pending);
    assert.equal(status.status, 'not applied', status.status_reason);
    assert.ok(status.status_reason.includes(theirs), status.status_reason);
    assert.equal(await plan('5'), 'free');
  } finally {
    await s.db.exec(`UPDATE chopmark.installation SET id = ${hexText(ours)}`);
  }
  const again = await approved(await propose('6', 'pro'));
  assert.equal(again.status, 'applied', again.status_reason);
});

test('MY-S-15 (= MY-DUR-01): with innodb_flush_log_at_trx_commit = 2, propose and apply refuse, naming it; set back to 1, the same kind of change applies', async () => {
  const first = await propose('7', 'pro');
  const second = await propose('8', 'pro');
  await s.db.exec('SET GLOBAL innodb_flush_log_at_trx_commit = 2');
  try {
    const before = changeFiles(s.dataDir).length;
    const refused = await s.agent.raw('propose', { table: 'app.customers', reason: 'Customer 9 moves to pro.', operations: [{ key: { id: '9' }, set: { plan: 'pro' } }] });
    assert.equal(refused.isError, true, refused.text.slice(0, 300));
    assert.match(refused.text, /innodb_flush_log_at_trx_commit = 2, not 1/);
    assert.equal(changeFiles(s.dataDir).length, before);
    const status = await approved(first);
    assert.equal(status.status, 'not applied', status.status_reason);
    assert.deepEqual(statuses(status), ['pending', 'approved', 'not applied']);
    assert.match(status.status_reason, /innodb_flush_log_at_trx_commit/);
    assert.equal(await plan('7'), 'free');
    assert.deepEqual(await markers(s.db, first), []);
  } finally {
    await s.db.exec('SET GLOBAL innodb_flush_log_at_trx_commit = 1');
  }
  const status = await approved(second);
  assert.equal(status.status, 'applied', status.status_reason);
  assert.equal(await plan('8'), 'pro');
});

for (const [flag, row] of [
  ['read_only', 10],
  ['super_read_only', 12],
] as const) {
  test(`MY-S-16: with ${flag} on, propose and apply refuse, naming it; nothing is written; off again, a change applies`, async () => {
    const waiting = await propose(String(row), 'pro');
    await s.db.exec(`SET GLOBAL ${flag} = 1`);
    try {
      assert.equal(await s.db.value('SELECT @@global.read_only'), '1');
      const before = changeFiles(s.dataDir).length;
      const refused = await s.agent.raw('propose', { table: 'app.customers', reason: 'A customer moves to pro.', operations: [{ key: { id: String(row + 1) }, set: { plan: 'pro' } }] });
      assert.equal(refused.isError, true, refused.text.slice(0, 300));
      // super_read_only = 1 turns read_only on as well; the refusal names read_only either way.
      assert.match(refused.text, /read_only/);
      assert.equal(changeFiles(s.dataDir).length, before);
      const status = await approved(waiting);
      assert.equal(status.status, 'not applied', status.status_reason);
      assert.match(status.status_reason, /read_only/);
      assert.equal(await plan(String(row)), 'free');
      assert.deepEqual(await markers(s.db, waiting), []);
    } finally {
      await s.db.exec('SET GLOBAL super_read_only = 0');
      await s.db.exec('SET GLOBAL read_only = 0');
    }
    const status = await approved(await propose(String(row + 1), 'pro'));
    assert.equal(status.status, 'applied', status.status_reason);
  });
}

// Ruling R12 of the owner's decisions (21 December 2026; audit M7): before it, the case ended
// "applied", learned from recovery, once the flag was off. A marker row is no proof on MySQL after
// an unknown COMMIT, so the change is "cannot decide", saying what was found.
test('MY-REC-06 (R12): recovery against a super_read_only server stays unknown, although the marker is there; with the flag off, recovery finds the sealed marker row and says "cannot decide", never applied', async () => {
  const changeId = await propose('14', 'pro');
  const reconnect = await heldCommit(changeId);
  s.proxy!.release('forward');
  await waitFor('the held COMMIT to commit', async () => (await markers(s.db, changeId)).length === 1);
  assert.equal(await plan('14'), 'pro', 'the change committed');
  await s.db.exec('SET GLOBAL super_read_only = 1');
  reconnect();
  try {
    const st = await afterRounds(changeId);
    assert.equal(st.status, 'unknown', `recovery decided on a read-only server: ${st.status}: ${st.status_reason}`);
    assert.match(st.status_reason, /read_only/);
  } finally {
    await s.db.exec('SET GLOBAL super_read_only = 0');
    await s.db.exec('SET GLOBAL read_only = 0');
  }
  await assertNoWitness(s, changeId, await untilSealedFound(s, changeId, 60_000), { table: 'app.customers', keys: ['["14"]'] });
});
