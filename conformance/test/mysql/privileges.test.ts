// Twin of ../privileges.test.ts on MySQL (engines plan 8.2 (a): "roles, privileges,
// role-members: MySQL grants, roles and mandatory_roles (ACC cases)"), with MY-ACC-01 to
// MY-ACC-04. Plan 6.5: init makes exactly the grants of 6.5 for accounts at the host init
// was seen as; each account checks itself with SHOW GRANTS (neither can read the other's),
// and the set of lines must equal what Chopmark expects, written in the server's own format;
// anything else refuses, with the REVOKE that removes it. MySQL has no PUBLIC, so there is
// nothing "granted to everyone" to list.
//
// Bugs these catch: init granting more than 6.5 (DELETE tonight, a database-wide grant, a
// grant option); a reach check that compares privilege names loosely, ignores a column grant,
// a database-level or global grant, or a grant option; a check that runs at serve start only,
// not before propose and apply; an expected line built in another format than the server's,
// so that every check fails or every check passes; a REVOKE that does not remove what it
// names; an account matched by MySQL to another account (an anonymous one) going unnoticed;
// init reusing an account that holds a role or a column grant.
//
// Assumptions: A2, A7, A8, A9, A12, A27, A-D1 (config.roles.host), A-D2 (a refusal quotes
// the unexpected SHOW GRANTS line as the server printed it), A-D3 (CURRENT_USER mismatch
// refusal), A-D4 (no granted_to_everyone on MySQL), A-D5 (init refuses an existing account
// with grants it did not make).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { connectAgent, startServer } from '../helpers/chopmark.ts';
import { generalLogOf, markers, rowsAsText } from './helpers/inspect.ts';
import { textConnection, type TextConnection } from './helpers/mysql-server.ts';
import { refusedBeforeAnyConnection } from './helpers/narrow.ts';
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
  writeConfig,
  WRITER,
  type MysqlScenario,
} from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE chosen (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO chosen VALUES (1, 'x'), (2, 'y'), (3, 'z');
CREATE TABLE second (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO second VALUES (1, 'x');
CREATE TABLE other (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO other VALUES (1, 'secret');
CREATE TABLE members_only (id INT PRIMARY KEY, secret VARCHAR(40)) ENGINE=InnoDB;
INSERT INTO members_only VALUES (1, 'members-secret');
CREATE TABLE col_granted (id INT PRIMARY KEY, secret VARCHAR(40), visible VARCHAR(40)) ENGINE=InnoDB;
INSERT INTO col_granted VALUES (1, 'column-secret', 'column-visible');
`;

/** Accounts and a role left over from an earlier setup, as an owner might have made them. */
const ROOT_FIRST = `
CREATE ROLE readers_club;
CREATE USER 'leftover_reader'@'localhost' IDENTIFIED BY 'leftover-reader-password-1';
CREATE USER 'leftover_writer'@'localhost' IDENTIFIED BY 'leftover-writer-password-1';
`;
const LEFTOVER_GRANTS = `
GRANT SELECT ON app.members_only TO readers_club;
GRANT readers_club TO 'leftover_reader'@'localhost';
GRANT SELECT (visible) ON app.col_granted TO 'leftover_reader'@'localhost';
`;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({
    schema: SCHEMA,
    rootFirst: ROOT_FIRST,
    tables: ['app.chosen', 'app.second'],
    serveEnv: { CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '1000' },
  });
  await s.db.exec(LEFTOVER_GRANTS);
});

after(async () => {
  await s?.stop();
});

/** SHOW GRANTS FOR an account, as the server prints it, sorted (MySQL gives no fixed order for table grants). */
async function grantsOf(db: TextConnection, user: string, host = 'localhost'): Promise<string[]> {
  return (await db.rows(`SHOW GRANTS FOR '${user}'@'${host}'`)).map((r) => r[0]!).sort();
}

/** The user and password of a connection string in the configuration. */
function credentials(url: string): { user: string; password: string } {
  const u = new URL(url);
  return { user: decodeURIComponent(u.username), password: decodeURIComponent(u.password) };
}

/** The agent token in an MCP client file init wrote. */
function tokenIn(path: string): string {
  return JSON.parse(readFileSync(path, 'utf8')).mcpServers.chopmark.headers.Authorization.replace(/^Bearer /, '');
}

const line = (privileges: string, object: string, account: string) => `GRANT ${privileges} ON ${object} TO \`${account}\`@\`localhost\``;

test('MY-ACC-01: init makes exactly the grants of plan 6.5, for accounts at the host init was seen as, and records that host', async () => {
  assert.deepEqual(await grantsOf(s.db, READER), [
    line('SELECT', '`app`.`chosen`', READER),
    line('SELECT', '`app`.`second`', READER),
    line('USAGE', '*.*', READER),
  ]);
  // Tonight's actions on a plain table are update and insert; never delete (plan 6.1).
  // UPDATE only on the columns an update may write: `id` is the primary key, so `v` alone (ruling M2-9).
  assert.deepEqual(await grantsOf(s.db, WRITER), [
    line('SELECT, INSERT, TRIGGER', '`chopmark`.`applied`', WRITER),
    line('SELECT, INSERT, UPDATE (`v`), TRIGGER', '`app`.`chosen`', WRITER),
    line('SELECT, INSERT, UPDATE (`v`), TRIGGER', '`app`.`second`', WRITER),
    line('SELECT, TRIGGER', '`chopmark`.`installation`', WRITER),
    line('USAGE', '*.*', WRITER),
  ]);
  // Over the socket, USER() of init's account is app_owner@localhost: the accounts are at 'localhost', never '%'.
  assert.deepEqual(
    await s.db.rows(
      "SELECT user, host, plugin, CAST(max_user_connections AS CHAR) FROM mysql.user WHERE user IN ('chopmark_reader', 'chopmark_writer') ORDER BY user, host",
    ),
    [
      // Sixth round (ruling R3-1): the reader's limit is the read permits plus 2 (default 4 + 2).
      [READER, 'localhost', 'caching_sha2_password', '6'],
      [WRITER, 'localhost', 'caching_sha2_password', '16'],
    ],
  );
  const config = readConfig(s.dataDir);
  assert.deepEqual(config.roles, { reader: READER, writer: WRITER, host: 'localhost' });
  // The passwords Chopmark made are in the configuration only: not in what init printed.
  for (const url of [config.readerUrl, config.writerUrl]) {
    const { password } = credentials(url);
    assert.match(password, /^[A-Za-z0-9_-]{43}$/, 'a password of 32 random bytes, base64url');
    assert.ok(!s.initOutput.includes(password), 'init printed a role password');
  }
  assert.match(s.initOutput, /CREATE USER [`']chopmark_reader[`']@[`']localhost[`'] IDENTIFIED WITH [`']?caching_sha2_password[`']? BY /);
});

test('MY-ACC-02: the SHOW GRANTS lines Chopmark expects are the server\'s text: with the grants as init made them, both accounts pass every check; a refusal quotes the server\'s own line', async () => {
  // Both accounts pass their standing checks: a read (the reader) and a preview (the writer).
  assert.deepEqual((await s.agent.call('read', { sql: 'SELECT v FROM app.chosen WHERE id = 1' })).rows, [['x']]);
  const proposal = await s.agent.call('propose', { table: 'app.chosen', reason: 'Grants as init made them.', operations: [{ key: { id: '1' }, set: { v: 'x2' } }] });
  assert.equal(proposal.status, 'pending');
  // Granting again what init granted changes no line, and nothing is refused.
  const asInit = await grantsOf(s.db, WRITER);
  await s.db.exec(`GRANT SELECT, UPDATE (v) ON app.chosen TO '${WRITER}'@'localhost'`);
  assert.deepEqual(await grantsOf(s.db, WRITER), asInit);
  assert.equal((await approve(s, proposal.change_id)).status, 'applied');
  // One privilege more: the refusal carries the server's line for that table, character for character.
  await s.db.exec(`GRANT DELETE ON app.chosen TO '${WRITER}'@'localhost'`);
  try {
    const serverLine = (await grantsOf(s.db, WRITER)).find((l) => l.includes('`app`.`chosen`'))!;
    assert.equal(serverLine, line('SELECT, INSERT, UPDATE (`v`), DELETE, TRIGGER', '`app`.`chosen`', WRITER));
    const said = await s.agent.refusal('propose', { table: 'app.chosen', reason: 'One privilege more.', operations: [{ key: { id: '2' }, set: { v: 'y2' } }] });
    assert.ok(said.includes(serverLine), said);
  } finally {
    await s.db.exec(`REVOKE DELETE ON app.chosen FROM '${WRITER}'@'localhost'`);
  }
});

// One extra grant to the writer at a time (plan 8.2 MY-ACC-03): the grant, the line SHOW GRANTS
// then holds that Chopmark did not expect, and the REVOKE that removes it (A27).
const EXTRA: { name: string; grant: string; revoke: string }[] = [
  {
    name: 'DELETE on a chosen table, which init did not grant for it',
    grant: `GRANT DELETE ON app.chosen TO '${WRITER}'@'localhost'`,
    revoke: 'REVOKE DELETE ON `app`.`chosen` FROM `chopmark_writer`@`localhost`;',
  },
  {
    name: 'SELECT on a table that was not chosen',
    grant: `GRANT SELECT ON app.other TO '${WRITER}'@'localhost'`,
    revoke: 'REVOKE SELECT ON `app`.`other` FROM `chopmark_writer`@`localhost`;',
  },
  {
    name: 'SELECT on the whole database',
    grant: `GRANT SELECT ON app.* TO '${WRITER}'@'localhost'`,
    revoke: 'REVOKE SELECT ON `app`.* FROM `chopmark_writer`@`localhost`;',
  },
  {
    name: 'SELECT on every database',
    grant: `GRANT SELECT ON *.* TO '${WRITER}'@'localhost'`,
    revoke: 'REVOKE SELECT ON *.* FROM `chopmark_writer`@`localhost`;',
  },
  {
    name: 'a column grant on a table that was not chosen',
    grant: `GRANT SELECT (v) ON app.other TO '${WRITER}'@'localhost'`,
    revoke: 'REVOKE SELECT (`v`) ON `app`.`other` FROM `chopmark_writer`@`localhost`;',
  },
  {
    // Init grants UPDATE on the changeable columns only; UPDATE on the whole table would let a
    // write reach the key. The fix is two statements: the REVOKE also removes the column grant.
    name: 'UPDATE on the whole of a chosen table, where init granted it on its changeable columns only',
    grant: `GRANT UPDATE ON app.chosen TO '${WRITER}'@'localhost'`,
    revoke: 'REVOKE UPDATE ON `app`.`chosen` FROM `chopmark_writer`@`localhost`; GRANT UPDATE (`v`) ON `app`.`chosen` TO `chopmark_writer`@`localhost`;',
  },
  {
    name: 'the grant option on a chosen table',
    grant: `GRANT SELECT ON app.chosen TO '${WRITER}'@'localhost' WITH GRANT OPTION`,
    revoke: 'REVOKE GRANT OPTION ON `app`.`chosen` FROM `chopmark_writer`@`localhost`;',
  },
];

test('MY-ACC-03: one extra grant to the writer at a time: propose refuses, apply ends not applied, serve start refuses, each with the REVOKE; with it run, the writer is as init made it', async () => {
  assert.equal(EXTRA.length, 7);
  for (const extra of EXTRA) {
    const value = `extra ${EXTRA.indexOf(extra)}`;
    // Proposed while the grants are as init made them, approved after the grant.
    const waiting = await s.agent.call('propose', { table: 'app.second', reason: 'Approved while an extra grant exists.', operations: [{ key: { id: '1' }, set: { v: value } }] });
    const before = (await rowsAsText(s.db, 'app.second'))[0]!.v;
    await s.db.exec(extra.grant);
    try {
      const said = await s.agent.refusal('propose', { table: 'app.chosen', reason: 'Another change.', operations: [{ key: { id: '2' }, set: { v: 'refused' } }] });
      assert.ok(said.includes(extra.revoke), `${extra.name}: propose said ${said}`);
      const status = await approve(s, waiting.change_id);
      assert.equal(status.status, 'not applied', `${extra.name}: ${JSON.stringify(status)}`);
      assert.ok(status.status_reason.includes(extra.revoke), `${extra.name}: apply said ${status.status_reason}`);
      assert.equal((await rowsAsText(s.db, 'app.second'))[0]!.v, before, `${extra.name}: the row was written`);
      assert.deepEqual(await markers(s.db, waiting.change_id), []);
      await s.agent.close().catch(() => {});
      await s.server.stop();
      const refused = await serveRefuses(s.projectDir, s.dataDir, s.port);
      assert.equal(refused.code, 1, refused.stdout + refused.stderr);
      assert.ok(unwrapped(refused.stderr).includes(extra.revoke), `${extra.name}: serve said ${refused.stderr}`);
      assert.doesNotMatch(refused.stdout, /Review page:/);
    } finally {
      // The REVOKE Chopmark gave, run as it was given.
      await s.db.exec(extra.revoke);
      await restartServe(s);
    }
    assert.deepEqual(
      await grantsOf(s.db, WRITER),
      [
        line('SELECT, INSERT, TRIGGER', '`chopmark`.`applied`', WRITER),
        line('SELECT, INSERT, UPDATE (`v`), TRIGGER', '`app`.`chosen`', WRITER),
        line('SELECT, INSERT, UPDATE (`v`), TRIGGER', '`app`.`second`', WRITER),
        line('SELECT, TRIGGER', '`chopmark`.`installation`', WRITER),
        line('USAGE', '*.*', WRITER),
      ],
      `${extra.name}: the REVOKE did not put the writer back as init made it`,
    );
  }
  // With every extra grant gone, a change goes through.
  const again = await s.agent.call('propose', { table: 'app.second', reason: 'The grants are as init made them again.', operations: [{ key: { id: '1' }, set: { v: 'clean' } }] });
  assert.equal((await approve(s, again.change_id)).status, 'applied');
});

test('MY-ACC-03 (the reader): a grant Chopmark did not make to the reader is refused by read within privilegeCheckIntervalMs, and at serve start, with the REVOKE', async () => {
  const revoke = 'REVOKE SELECT ON `app`.`other` FROM `chopmark_reader`@`localhost`;';
  assert.deepEqual((await s.agent.call('read', { sql: 'SELECT v FROM app.chosen WHERE id = 3' })).rows, [['z']]);
  await s.db.exec(`GRANT SELECT ON app.other TO '${READER}'@'localhost'`);
  try {
    // The serve of this file checks again before a read once a second.
    await new Promise((r) => setTimeout(r, 1200));
    const said = await s.agent.refusal('read', { sql: 'SELECT v FROM app.chosen WHERE id = 3' });
    assert.ok(said.includes(revoke), said);
    assert.doesNotMatch(said, /secret/);
    await s.agent.close().catch(() => {});
    await s.server.stop();
    const refused = await serveRefuses(s.projectDir, s.dataDir, s.port);
    assert.equal(refused.code, 1, refused.stdout + refused.stderr);
    assert.ok(unwrapped(refused.stderr).includes(revoke), refused.stderr);
  } finally {
    await s.db.exec(revoke);
    await restartServe(s);
  }
  assert.deepEqual((await s.agent.call('read', { sql: 'SELECT v FROM app.chosen WHERE id = 3' })).rows, [['z']]);
});

test("MY-ACC-04: an anonymous ''@'localhost' account is matched instead of Chopmark's accounts made for '%': CURRENT_USER() is not Chopmark's account, and every check refuses", async () => {
  const config = readConfig(s.dataDir);
  const saved = JSON.parse(JSON.stringify(config));
  const reader = credentials(config.readerUrl);
  await s.agent.close().catch(() => {});
  await s.server.stop();
  // As if init had been seen at '%': the accounts are made for '%', and the configuration says so.
  // MySQL re-sorts its in-memory list of accounts after RENAME USER only at FLUSH PRIVILEGES or
  // a restart (seen on 26.10), so the test flushes, as the next restart would.
  await s.db.exec(`RENAME USER '${READER}'@'localhost' TO '${READER}'@'%', '${WRITER}'@'localhost' TO '${WRITER}'@'%'; FLUSH PRIVILEGES`);
  config.roles.host = '%';
  writeConfig(s.dataDir, config);
  try {
    // Control: without the anonymous account, the accounts at '%' are what the configuration names: serve starts and reads.
    s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port, env: s.serveEnv });
    s.agent = await connectAgent(s.server.base, s.token);
    assert.deepEqual((await s.agent.call('read', { sql: 'SELECT v FROM app.chosen WHERE id = 3' })).rows, [['z']]);
    // An anonymous account at 'localhost' with the reader's password: MySQL matches it first
    // for a login over the socket (a host is more specific than '%'), whatever user name is sent.
    await s.db.exec(`CREATE USER ''@'localhost' IDENTIFIED BY '${reader.password.replaceAll("'", "''")}'; FLUSH PRIVILEGES`);
    const probe = await s.mysql.connect({ user: READER, password: reader.password });
    try {
      assert.deepEqual(await probe.rows('SELECT CURRENT_USER(), USER()'), [['@localhost', `${READER}@localhost`]]);
    } finally {
      await probe.end();
    }
    // The reader's next check (a read, at most privilegeCheckIntervalMs later) sees whose account the login got.
    await new Promise((r) => setTimeout(r, 1200));
    const said = await s.agent.refusal('read', { sql: 'SELECT v FROM app.chosen WHERE id = 3' });
    assert.match(said, /CURRENT_USER/);
    assert.match(said, /@localhost/);
    assert.ok(said.includes(READER), said);
    assert.ok(!said.includes(reader.password));
    // The writer's login meets the anonymous account too (with another password it is refused):
    // nothing can be proposed, and serve does not start.
    await s.agent.refusal('propose', { table: 'app.chosen', reason: 'While an anonymous account matches.', operations: [{ key: { id: '3' }, set: { v: 'anon' } }] });
    assert.equal((await rowsAsText(s.db, 'app.chosen'))[2]!.v, 'z');
    await s.agent.close().catch(() => {});
    await s.server.stop();
    const refused = await serveRefuses(s.projectDir, s.dataDir, s.port);
    assert.equal(refused.code, 1, refused.stdout + refused.stderr);
    assert.doesNotMatch(refused.stdout, /Review page:/);
    assert.ok(!refused.stderr.includes(reader.password));
  } finally {
    await s.db.exec("DROP USER IF EXISTS ''@'localhost'");
    await s.db.exec(`RENAME USER '${READER}'@'%' TO '${READER}'@'localhost', '${WRITER}'@'%' TO '${WRITER}'@'localhost'; FLUSH PRIVILEGES`);
    writeConfig(s.dataDir, saved);
    await restartServe(s);
  }
  assert.deepEqual((await s.agent.call('read', { sql: 'SELECT v FROM app.chosen WHERE id = 3' })).rows, [['z']]);
});

test('finding 4: init refuses a reused role that is a member of another role or holds a column grant, names both with the SQL that removes them, and changes nothing', async () => {
  const grantsBefore = await grantsOf(s.db, 'leftover_reader');
  assert.deepEqual(grantsBefore, [
    'GRANT SELECT (`visible`) ON `app`.`col_granted` TO `leftover_reader`@`localhost`',
    'GRANT USAGE ON *.* TO `leftover_reader`@`localhost`',
    'GRANT `readers_club`@`%` TO `leftover_reader`@`localhost`',
  ]);
  const installation = await s.db.rows('SELECT only_row, id, created_at FROM chopmark.installation');
  const ownerLogBefore = (await generalLogOf(s.db, APP_OWNER)).length;
  const result = await runInit(s.projectDir, { dir: join(s.projectDir, 'leftover'), tables: ['app.chosen'], port: await freePort(), url: s.appUrl, args: ['--role-prefix', 'leftover'], clientConfig: null });
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const said = unwrapped(result.stdout + result.stderr);
  assert.ok(said.includes('REVOKE `readers_club`@`%` FROM `leftover_reader`@`localhost`;'), said);
  assert.ok(said.includes('REVOKE SELECT (`visible`) ON `app`.`col_granted` FROM `leftover_reader`@`localhost`;'), said);
  assert.match(said, /Nothing was changed/);
  // Nothing was run: the accounts and their grants as they were, no grant on the chosen table, the marker tables as they were.
  assert.deepEqual(await grantsOf(s.db, 'leftover_reader'), grantsBefore);
  assert.deepEqual(await grantsOf(s.db, 'leftover_writer'), ['GRANT USAGE ON *.* TO `leftover_writer`@`localhost`']);
  assert.deepEqual(await s.db.rows('SELECT only_row, id, created_at FROM chopmark.installation'), installation);
  const ownerLog = (await generalLogOf(s.db, APP_OWNER)).slice(ownerLogBefore);
  assert.ok(ownerLog.length > 0, 'init connected as the owner');
  assert.deepEqual(
    ownerLog.filter((e) => e.command === 'Query' && /^\s*(CREATE|ALTER|DROP|GRANT|REVOKE|RENAME|INSERT|UPDATE|DELETE|SET\s+PASSWORD)\b/i.test(e.argument)).map((e) => e.argument),
    [],
    'init ran a statement that changes something',
  );
});

test("finding 4: with clean roles, init lists what everyone can read and the functions anyone can run with their owner's rights; describe tells the agent the same", async () => {
  // MySQL has no PUBLIC: init lists nothing granted to everyone, and describe carries no such list (A-D4).
  const port = await freePort();
  const dir = join(s.projectDir, 'clean');
  const result = await runInit(s.projectDir, { dir, tables: ['app.chosen'], port, url: s.appUrl, args: ['--role-prefix', 'clean'], clientConfig: 'clean.mcp.json' });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout, /Grants to everyone|granted to everyone/);
  // The tables not given, by name (shown, or quoted in SQL); the word "other" alone is in plan 6.12's deletes sentence (dispute D9).
  assert.doesNotMatch(result.stdout, /members_only|col_granted|\bapp\.other\b|`other`/);
  // ...while the table given is there, so the output checked is init's report, not an empty text.
  assert.match(result.stdout, /\n {2}app\.chosen {3}update, insert\n/);
  const server = await startServer({ cwd: s.projectDir, dir, port });
  const agent = await connectAgent(server.base, tokenIn(join(s.projectDir, 'clean.mcp.json')));
  try {
    const described = await agent.call('describe', {});
    assert.equal('granted_to_everyone' in described, false, JSON.stringify(Object.keys(described)));
    assert.deepEqual(described.tables.map((t: { table: string }) => t.table), ['app.chosen']);
    assert.deepEqual((await agent.call('read', { sql: 'SELECT v FROM app.chosen WHERE id = 3' })).rows, [['z']]);
    // Sixth round (ruling R3-1, "Tables: only tables chosen at init, read from the configuration"):
    // a table not chosen is now refused by Chopmark before any connection, so MySQL's own "SELECT
    // command denied" no longer reaches the agent. Both layers are asserted: the read is refused
    // before any connection (positive anchor in clean_reader's general log), and the reader account
    // itself is still denied by the server.
    const anchor = (token: string) => `SELECT v FROM app.chosen WHERE v = '${token}'`;
    for (const [sql, table] of [['SELECT secret FROM app.members_only', 'members_only'], ['SELECT visible FROM app.col_granted', 'col_granted']] as const) {
      const refused = await refusedBeforeAnyConnection(s, sql, anchor, { reader: 'clean_reader', agent });
      assert.ok(refused.includes(`app.${table}`), `the refusal names the table asked for: ${refused}`);
      assert.doesNotMatch(refused, /does not exist|no such table|denied/i, refused);
    }
    const url = new URL(readConfig(dir).readerUrl);
    const direct = await textConnection({ socketPath: url.searchParams.get('socket')!, user: decodeURIComponent(url.username), password: decodeURIComponent(url.password) });
    try {
      for (const [sql, table] of [['SELECT secret FROM app.members_only', 'members_only'], ['SELECT visible FROM app.col_granted', 'col_granted']] as const) {
        await assert.rejects(direct.rows(sql), (e: Error) => new RegExp(`SELECT command denied to user 'clean_reader'@'localhost' for table '${table}'`).test(e.message));
      }
    } finally {
      await direct.end();
    }
  } finally {
    await agent.close();
    await server.stop();
  }
});

test('finding 4: serve refuses to start when a membership or a column grant was added after init', async () => {
  const port = await freePort();
  const dir = join(s.projectDir, 'later');
  const result = await runInit(s.projectDir, { dir, tables: ['app.chosen'], port, url: s.appUrl, args: ['--role-prefix', 'later'], clientConfig: null });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const cases = [
    ["GRANT readers_club TO 'later_reader'@'localhost'", 'REVOKE `readers_club`@`%` FROM `later_reader`@`localhost`;'],
    ["GRANT SELECT (visible) ON app.col_granted TO 'later_writer'@'localhost'", 'REVOKE SELECT (`visible`) ON `app`.`col_granted` FROM `later_writer`@`localhost`;'],
  ] as const;
  assert.equal(cases.length, 2);
  for (const [grant, revoke] of cases) {
    await s.db.exec(grant);
    try {
      const refused = await serveRefuses(s.projectDir, dir, port);
      assert.equal(refused.code, 1, refused.stdout + refused.stderr);
      assert.ok(unwrapped(refused.stderr).includes(revoke), `${grant}: ${refused.stderr}`);
      assert.doesNotMatch(refused.stdout, /Review page:/);
    } finally {
      await s.db.exec(revoke);
    }
  }
  // With both removed, it starts.
  const server = await startServer({ cwd: s.projectDir, dir, port });
  await server.stop();
});
