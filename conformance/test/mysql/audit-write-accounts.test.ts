// Audit M2, finding M2-4 (high), and note M2-12. init took over an account of its own name that
// someone had made before it: it gave the account a new password with ALTER USER, which keeps a
// secondary password set with RETAIN CURRENT PASSWORD, so whoever kept that password logged in
// as Chopmark's writer. And init granted on tables it did not find, so a table made later under
// that name was readable by the agent.
//
// The rule (coordinator's ruling on M2-4): init never adopts an account. Without --replace, an
// account of either name that exists already is refused before any statement. With --replace,
// it is DROP USER, then CREATE USER, and init checks that each account has exactly what init
// set: no retained password, no other authentication factor, no role, no other grant. M2-12:
// init grants only on tables it found, and says which it left out.
//
// Bugs these catch: an existing account recognised as Chopmark's from its grants and kept; a
// new password that leaves the old one working; a grant on a table that does not exist yet.

import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { generalLogOf } from './helpers/inspect.ts';
import { startMysql, type MysqlServer, type TextConnection } from './helpers/mysql-server.ts';
import { APP_OWNER, createAppDatabase, freePort, ownerUrl, readConfig, READER, runInit, unwrapped, WRITER } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO t VALUES (1, 'x');
`;

/** The writer's account as someone with CREATE USER prepared it before init (the auditor's s5). */
const ROOT_FIRST = `
CREATE USER 'chopmark_writer'@'localhost' IDENTIFIED WITH caching_sha2_password BY 'kept-by-the-attacker';
ALTER USER 'chopmark_writer'@'localhost' IDENTIFIED WITH caching_sha2_password BY 'primary-before-init' RETAIN CURRENT PASSWORD;
`;

let my: MysqlServer;
let root: TextConnection;

before(async () => {
  my = await startMysql();
  await createAppDatabase(my, SCHEMA, { rootFirst: ROOT_FIRST });
  root = await my.root();
  await root.exec(`GRANT SELECT ON app.t TO '${WRITER}'@'localhost'`);
});

after(async () => {
  await root?.end();
  await my?.stop();
});

function project(name: string): string {
  const dir = join(my.dir, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Who a login as the account with this password is, or null when MySQL refuses it. */
async function loginAs(user: string, password: string): Promise<string | null> {
  return my.connect({ user, password }).then(
    async (c) => {
      const who = await c.value('SELECT CURRENT_USER()');
      await c.end();
      return who;
    },
    () => null,
  );
}

/** Statements of init's account since `from` (its general log) that change something. */
async function ownerChanges(from: number): Promise<string[]> {
  return (await generalLogOf(root, APP_OWNER))
    .slice(from)
    .filter((e) => e.command === 'Query' && /^\s*(CREATE|ALTER|DROP|GRANT|REVOKE|RENAME|INSERT|UPDATE|DELETE|REPLACE|SET\s+PASSWORD)\b/i.test(e.argument))
    .map((e) => e.argument);
}

test('M2-4: init refuses an account of its own name that exists already, before any statement, and leaves it as it was', async () => {
  const from = (await generalLogOf(root, APP_OWNER)).length;
  const dir = project('p1');
  const result = await runInit(dir, { tables: ['app.t'], port: await freePort(), url: ownerUrl(my), clientConfig: null });
  // Whatever init did: the password kept from before init must not log in as Chopmark's writer.
  assert.equal(await loginAs(WRITER, 'kept-by-the-attacker'), result.code === 0 ? null : `${WRITER}@localhost`, 'the password kept from before init logs in as Chopmark\'s writer');
  assert.equal(result.code, 1, `init took over the account:\n${result.stdout}\n${result.stderr}`);
  const said = unwrapped(result.stdout + result.stderr);
  assert.match(said, /The account `chopmark_writer`@`localhost` exists already, and init does not take over an account it did not make/);
  assert.match(said, /--replace/);
  assert.match(said, /Nothing was changed/);
  assert.deepEqual(await ownerChanges(from), [], 'init ran a statement that changes something');
  assert.deepEqual(await root.rows(`SELECT user FROM mysql.user WHERE user = '${READER}'`), [], 'init made the reader');
  assert.equal(await root.value(`SELECT JSON_EXTRACT(User_attributes, '$.additional_password') IS NOT NULL FROM mysql.user WHERE user = '${WRITER}'`), '1', 'the account is as it was');
});

test('M2-4: with --replace, init drops the account and makes it again; no password from before logs in, and each account has exactly what init set', async () => {
  const dir = project('p2');
  const result = await runInit(dir, { tables: ['app.t'], port: await freePort(), url: ownerUrl(my), args: ['--replace'], clientConfig: null });
  assert.equal(await loginAs(WRITER, 'kept-by-the-attacker'), null, 'the secondary password kept from before init logs in as Chopmark\'s writer');
  assert.equal(await loginAs(WRITER, 'primary-before-init'), null, 'the password from before init logs in as Chopmark\'s writer');
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const said = unwrapped(result.stdout);
  const dropAt = said.indexOf("DROP USER 'chopmark_writer'@'localhost';");
  const createAt = said.indexOf("CREATE USER 'chopmark_writer'@'localhost' IDENTIFIED WITH caching_sha2_password BY");
  assert.ok(dropAt >= 0 && createAt > dropAt, `init shows DROP USER, then CREATE USER:\n${said}`);
  assert.doesNotMatch(said, /ALTER USER/);
  // Sixth round (ruling R3-1): the reader's connection limit is the read permits plus 2 (4 + 2 with
  // the default maxConcurrentDatabaseWork, as MY-R3-SLOT-01 asserts); the writer keeps 16.
  for (const [user, limit] of [[READER, '6'], [WRITER, '16']] as const) {
    assert.deepEqual(
      await root.rows(`SELECT plugin, CAST(User_attributes AS CHAR), account_locked, password_expired, CAST(max_user_connections AS CHAR) FROM mysql.user WHERE user = '${user}' AND host = 'localhost'`),
      [['caching_sha2_password', null, 'N', 'N', limit]],
      user,
    );
    assert.deepEqual(await root.rows(`SELECT 1 FROM mysql.role_edges WHERE (TO_USER = '${user}') OR (FROM_USER = '${user}')`), [], `${user} holds or is a role`);
  }
  const config = readConfig(join(dir, '.chopmark'));
  const password = decodeURIComponent(new URL(config.writerUrl).password);
  assert.equal(await loginAs(WRITER, password), `${WRITER}@localhost`);
});

test('M2-12: init grants nothing on a table it did not find, and says it left it out; a table made later under that name is not readable by Chopmark\'s accounts', async () => {
  const dir = project('p3');
  const result = await runInit(dir, { tables: ['app.t', 'app.later'], port: await freePort(), url: ownerUrl(my), args: ['--role-prefix', 'later'], clientConfig: null });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  for (const user of ['later_reader', 'later_writer']) {
    const grants = (await root.rows(`SHOW GRANTS FOR '${user}'@'localhost'`)).map((r) => r[0]!);
    assert.ok(grants.some((g) => g.includes('`app`.`t`')), `${user}: ${JSON.stringify(grants)}`);
    assert.ok(!grants.some((g) => g.includes('`later`')), `${user} holds a grant on a table init did not find: ${JSON.stringify(grants)}`);
  }
  assert.match(unwrapped(result.stdout), /app\.later was not found, so init grants nothing on it and leaves it out/);
  const config = readConfig(join(dir, '.chopmark'));
  assert.deepEqual(config.tables.map((t: any) => `${t.schema}.${t.name}`), ['app.t']);
  await root.exec("CREATE TABLE app.later (id INT PRIMARY KEY, secret VARCHAR(20)); INSERT INTO app.later VALUES (1, 'made later')");
  const reader = await my.connect({ user: 'later_reader', password: decodeURIComponent(new URL(config.readerUrl).password) });
  try {
    await assert.rejects(reader.rows('SELECT secret FROM app.later'), (e: { errno?: number }) => e.errno === 1142);
  } finally {
    await reader.end();
  }
});
