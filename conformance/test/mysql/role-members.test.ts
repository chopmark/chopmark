// Twin of ../role-members.test.ts on MySQL, with MY-ACC-05 and MY-ACC-06. MySQL roles are
// accounts that can be granted to accounts; a role granted to Chopmark's reader or writer
// widens what it reaches (once active, by default or by SET ROLE), and a role in the server's
// mandatory_roles is granted to every account. Plan 6.5: each account checks itself:
// CURRENT_ROLE() must be NONE, @@global.mandatory_roles must be empty, and its SHOW GRANTS
// lines must be the ones Chopmark expects; anything else refuses, at serve start, before a
// read (at most privilegeCheckIntervalMs after), at propose and at apply.
//
// What does not carry over from Postgres: MySQL tables have no owner, so there is no marker
// owner to check, and the plan records no operator for MySQL (its use on Postgres is the
// membership and ownership checks); those three Postgres tests have no twin here.
//
// Bugs these catch: a check that looks at the account's own grants but not at a role granted
// to it, or only at the active role, or ignores mandatory_roles; a refusal at serve start only;
// init reusing an account that another account holds as a role (that account would act with
// Chopmark's privileges through SET ROLE).
//
// Assumptions: A2, A8, A27, A-D6 (init names the account that holds an existing account as a
// role), A-D11 (a refusal for mandatory_roles names the variable).

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { generalLogOf, markers, rowsAsText } from './helpers/inspect.ts';
import {
  APP_OWNER,
  approve,
  freePort,
  readConfig,
  READER,
  restartServe,
  runInit,
  serveRefuses,
  startMysqlScenario,
  unwrapped,
  WRITER,
  type MysqlScenario,
} from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO t VALUES (1, 'one'), (2, 'two');
CREATE TABLE other (id INT PRIMARY KEY, v VARCHAR(40)) ENGINE=InnoDB;
INSERT INTO other VALUES (1, 'reached through a role');
`;

const ROOT_FIRST = `
CREATE ROLE readers_club;
CREATE USER 'squatter'@'localhost' IDENTIFIED BY 'squatter-password-1';
`;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({
    schema: SCHEMA,
    rootFirst: ROOT_FIRST,
    tables: ['app.t'],
    serveEnv: { CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '1000' },
  });
  await s.db.exec('GRANT SELECT ON app.other TO readers_club');
});

after(async () => {
  await s?.stop();
});

async function stopServe(): Promise<void> {
  await s.agent.close().catch(() => {});
  await s.server.stop();
}

function password(url: string): string {
  return decodeURIComponent(new URL(url).password);
}

test("members (MySQL): init refuses an existing account that another account holds as a role, naming that account and the REVOKE; nothing is changed", async () => {
  // As an earlier setup would have left it; then granted, as a role, to another account.
  await s.db.exec("CREATE USER 'taken_reader'@'localhost' IDENTIFIED BY 'taken-password-1'; GRANT 'taken_reader'@'localhost' TO 'squatter'@'localhost'");
  const ownerLogBefore = (await generalLogOf(s.db, APP_OWNER)).length;
  const result = await runInit(s.projectDir, { dir: join(s.projectDir, 'taken'), tables: ['app.t'], port: await freePort(), url: s.appUrl, args: ['--role-prefix', 'taken'], clientConfig: null });
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const said = unwrapped(result.stdout + result.stderr);
  assert.ok(said.includes('REVOKE `taken_reader`@`localhost` FROM `squatter`@`localhost`;'), said);
  assert.match(said, /Nothing was changed/);
  assert.deepEqual(await s.db.rows("SELECT user FROM mysql.user WHERE user = 'taken_writer'"), []);
  assert.deepEqual((await s.db.rows("SHOW GRANTS FOR 'taken_reader'@'localhost'")).map((r) => r[0]), ['GRANT USAGE ON *.* TO `taken_reader`@`localhost`']);
  const ownerLog = (await generalLogOf(s.db, APP_OWNER)).slice(ownerLogBefore);
  assert.ok(ownerLog.length > 0, 'init connected as the owner');
  assert.deepEqual(
    ownerLog.filter((e) => e.command === 'Query' && /^\s*(CREATE|ALTER|DROP|GRANT|REVOKE|RENAME|INSERT|UPDATE|DELETE|SET\s+PASSWORD)\b/i.test(e.argument)).map((e) => e.argument),
    [],
  );
});

test('MY-ACC-05: a role granted to the reader, not yet active, is refused at serve start with the REVOKE', async () => {
  const revoke = 'REVOKE `readers_club`@`%` FROM `chopmark_reader`@`localhost`;';
  await stopServe();
  await s.db.exec(`GRANT readers_club TO '${READER}'@'localhost'`);
  try {
    // The danger, shown with the reader's own login: SET ROLE reaches a table that was not chosen.
    const reader = await s.mysql.connect({ user: READER, password: password(readConfig(s.dataDir).readerUrl) });
    try {
      assert.deepEqual(await reader.rows('SELECT CURRENT_ROLE()'), [['NONE']]);
      await reader.exec('SET ROLE readers_club');
      assert.deepEqual(await reader.rows('SELECT v FROM app.other'), [['reached through a role']]);
    } finally {
      await reader.end();
    }
    const refused = await serveRefuses(s.projectDir, s.dataDir, s.port);
    assert.equal(refused.code, 1, refused.stdout + refused.stderr);
    assert.ok(unwrapped(refused.stderr).includes(revoke), refused.stderr);
    assert.doesNotMatch(refused.stdout, /Review page:/);
  } finally {
    await s.db.exec(revoke);
    await restartServe(s);
  }
});

test('MY-ACC-05: a role granted to the reader and made its default is refused: by read within privilegeCheckIntervalMs, and at serve start', async () => {
  const revoke = 'REVOKE `readers_club`@`%` FROM `chopmark_reader`@`localhost`;';
  assert.deepEqual((await s.agent.call('read', { sql: 'SELECT v FROM app.t WHERE id = 1' })).rows, [['one']]);
  await s.db.exec(`GRANT readers_club TO '${READER}'@'localhost'; SET DEFAULT ROLE readers_club TO '${READER}'@'localhost'`);
  try {
    const reader = await s.mysql.connect({ user: READER, password: password(readConfig(s.dataDir).readerUrl) });
    try {
      assert.deepEqual(await reader.rows('SELECT CURRENT_ROLE()'), [['`readers_club`@`%`']]);
    } finally {
      await reader.end();
    }
    await new Promise((r) => setTimeout(r, 1200));
    const said = await s.agent.refusal('read', { sql: 'SELECT v FROM app.t WHERE id = 1' });
    assert.ok(said.includes(revoke), said);
    assert.match(said, /readers_club/);
    await new Promise((r) => setTimeout(r, 1200));
    // Sixth round (ruling R3-1, "Tables: only tables chosen at init"): app.other is now refused for
    // not being chosen, before the role check; either reason keeps it unread. What is asserted is
    // that it is refused by Chopmark, its row is in no reply, and no statement of the reader's names it.
    const logMark = (await generalLogOf(s.db, READER)).length;
    const other = await s.agent.refusal('read', { sql: 'SELECT v FROM app.other' });
    assert.match(other, /^Chopmark refused the read: /, other);
    assert.ok(!other.includes('reached through a role'), 'the table reached through the role is not read either');
    const named = (await generalLogOf(s.db, READER)).slice(logMark).filter((e) => (e.command === 'Query' || e.command === 'Execute') && /`other`|\bapp\.other\b/.test(e.argument));
    assert.deepEqual(named, [], 'a statement of the reader named app.other');
    await stopServe();
    const refused = await serveRefuses(s.projectDir, s.dataDir, s.port);
    assert.equal(refused.code, 1, refused.stdout + refused.stderr);
    assert.ok(unwrapped(refused.stderr).includes(revoke), refused.stderr);
  } finally {
    await s.db.exec(`SET DEFAULT ROLE NONE TO '${READER}'@'localhost'; ${revoke}`);
    await restartServe(s);
  }
  assert.deepEqual((await s.agent.call('read', { sql: 'SELECT v FROM app.t WHERE id = 1' })).rows, [['one']]);
});

test('MY-ACC-05 (the writer): a role granted to the writer and made its default is refused by propose and by apply, with the REVOKE; nothing is written', async () => {
  const revoke = 'REVOKE `readers_club`@`%` FROM `chopmark_writer`@`localhost`;';
  const waiting = await s.agent.call('propose', { table: 'app.t', reason: 'Approved while the writer holds a role.', operations: [{ key: { id: '2' }, set: { v: 'dos' } }] });
  await s.db.exec(`GRANT readers_club TO '${WRITER}'@'localhost'; SET DEFAULT ROLE readers_club TO '${WRITER}'@'localhost'`);
  try {
    const said = await s.agent.refusal('propose', { table: 'app.t', reason: 'Another change.', operations: [{ key: { id: '1' }, set: { v: 'uno' } }] });
    assert.ok(said.includes(revoke), said);
    const status = await approve(s, waiting.change_id);
    assert.equal(status.status, 'not applied', JSON.stringify(status));
    assert.ok(status.status_reason.includes(revoke), status.status_reason);
    assert.deepEqual((await rowsAsText(s.db, 'app.t')).map((r) => r.v), ['one', 'two']);
    assert.deepEqual(await markers(s.db, waiting.change_id), []);
  } finally {
    await s.db.exec(`SET DEFAULT ROLE NONE TO '${WRITER}'@'localhost'; ${revoke}`);
  }
});

test('MY-ACC-06: mandatory_roles set on the server (a role granted to every account) is refused at serve start and by propose, naming mandatory_roles', async () => {
  await s.db.exec("SET GLOBAL mandatory_roles = 'readers_club'");
  try {
    // The danger: the writer reaches the role's table without any grant to it.
    const writer = await s.mysql.connect({ user: WRITER, password: password(readConfig(s.dataDir).writerUrl) });
    try {
      assert.deepEqual(await writer.rows('SELECT @@global.mandatory_roles'), [['readers_club']]);
      await writer.exec('SET ROLE readers_club');
      assert.deepEqual(await writer.rows('SELECT v FROM app.other'), [['reached through a role']]);
    } finally {
      await writer.end();
    }
    const said = await s.agent.refusal('propose', { table: 'app.t', reason: 'While a role is mandatory.', operations: [{ key: { id: '1' }, set: { v: 'uno' } }] });
    assert.match(said, /mandatory_roles/);
    assert.match(said, /readers_club/);
    await stopServe();
    const refused = await serveRefuses(s.projectDir, s.dataDir, s.port);
    assert.equal(refused.code, 1, refused.stdout + refused.stderr);
    assert.match(unwrapped(refused.stderr), /mandatory_roles/);
    assert.doesNotMatch(refused.stdout, /Review page:/);
  } finally {
    await s.db.exec("SET GLOBAL mandatory_roles = ''");
    await restartServe(s);
  }
});

test('serve: with everything as init made it, the agent works', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.t', reason: 'Everything as init made it.', operations: [{ key: { id: '1' }, set: { v: 'one again' } }] });
  assert.equal((await approve(s, proposal.change_id)).status, 'applied');
  assert.deepEqual((await rowsAsText(s.db, 'app.t')).map((r) => r.v), ['one again', 'two']);
});
