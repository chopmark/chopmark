// Rulings R3-1 (last bullet) and R3-5 (init's refusal of an administrator), M5-rulings.md:
//   - On each new reader and writer connection, CURRENT_USER() must be the account init made; if
//     not, the read or the apply is refused with a sentence that names the account found.
//   - Serve's reach check at start also looks at performance_schema (M5-20).
//   - Init's refusal of an administrator is true in each case: privileges held only through a
//     role are named as such, an `@` in the user name is read correctly, and CONNECTION_ADMIN is
//     asked for only when a session has to be ended (M5-24, M5-25).
//
//   MY-R3-ACC-01  while serve runs (privilege checks an hour apart), the reader's login starts
//                 matching another account (an anonymous ''@'localhost' with the same password and
//                 SELECT on the table): the next read is refused, naming the account found;
//   MY-R3-ACC-02  the same for the writer: the next apply is refused, nothing written, naming it;
//   MY-R3-ACC-03  an anonymous account made after init with SELECT on performance_schema.*: serve
//                 refuses to start, naming performance_schema (M5-20, step 1);
//   MY-R3-ACC-04  a same-name account at another host granted one performance_schema table: the same (M5-20, step 2);
//   MY-R3-ACC-05  an administrator whose privileges all come from its default role: init works, or
//                 refuses saying the privileges come through a role, never that it lacks them;
//   MY-R3-ACC-06  an administrator named 'ops@corp' with every privilege: init works;
//   MY-R3-ACC-07  an administrator without CONNECTION_ADMIN (managed-cloud style), no session to
//                 end: init works.
//
// Assumptions: A-D3, A-R3-15 (ASSUMPTIONS.md, "Fifth round").

import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { checksum, rowsAsText } from './helpers/inspect.ts';
import { freePort, ownerUrl, PASSPHRASE, READER, readConfig, restartServe, runInit, serveRefuses, startMysqlScenario, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id INT PRIMARY KEY, v VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO t VALUES (1, 'one'), (2, 'two');
`;
const ENV = { CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '3600000' };

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.t'], serveEnv: ENV });
});

after(async () => {
  await s?.stop();
});

function passwordOf(url: string): string {
  return decodeURIComponent(new URL(url).password);
}

/**
 * Makes logins as `account` match an anonymous ''@'localhost' with the same password: the
 * account moves to host '%', and FLUSH PRIVILEGES makes MySQL match the anonymous one first
 * (ASSUMPTIONS, group D facts). The anonymous account gets `grants` (the account's own, copied),
 * so that without Chopmark's check the work would succeed. Returns the undo.
 */
async function swapToAnonymous(account: string, password: string): Promise<() => Promise<void>> {
  const grants = (await s.db.rows(`SHOW GRANTS FOR '${account}'@'localhost'`)).map((r) => r[0]!).filter((g) => !/^GRANT USAGE ON \*\.\*/.test(g));
  await s.db.exec(`CREATE USER ''@'localhost' IDENTIFIED WITH caching_sha2_password BY '${password}'`);
  for (const g of grants) await s.db.exec(g.replace(/ TO `[^`]+`@`localhost`$/, " TO ''@'localhost'"));
  await s.db.exec(`RENAME USER '${account}'@'localhost' TO '${account}'@'%'; FLUSH PRIVILEGES`);
  return async () => {
    await s.db.exec(`RENAME USER '${account}'@'%' TO '${account}'@'localhost'; DROP USER ''@'localhost'; FLUSH PRIVILEGES`);
  };
}

/** The account a new login as `account` with `password` gets now. */
async function matched(account: string, password: string): Promise<string> {
  const c = await s.mysql.connect({ user: account, password });
  try {
    return (await c.value('SELECT CURRENT_USER()'))!;
  } finally {
    await c.end();
  }
}

// Fails when: a new reader connection's CURRENT_USER() is checked only at start or on the interval, so a read runs as another account.
test('MY-R3-ACC-01: a new reader connection that MySQL matched to another account (the anonymous one) is refused at once, naming the account found', async () => {
  const config = readConfig(s.dataDir);
  const password = passwordOf(config.readerUrl);
  assert.deepEqual((await s.agent.call('read', { sql: 'SELECT id FROM t WHERE id = 1' })).rows, [['1']], 'a read works first (the last check is now an hour fresh)');
  const undo = await swapToAnonymous(READER, password);
  try {
    assert.equal(await matched(READER, password), '@localhost', 'the reader\'s login now matches the anonymous account');
    const refused = await s.agent.refusal('read', { sql: 'SELECT id FROM t WHERE id = 2' });
    assert.match(refused, /CURRENT_USER/, refused);
    assert.match(refused, /(''|``)?@['`]?localhost/, `names the account found: ${refused}`);
    assert.ok(!refused.includes('"two"') && !refused.includes("'two'"), 'no row came back');
  } finally {
    await undo();
  }
  assert.deepEqual((await s.agent.call('read', { sql: 'SELECT id FROM t WHERE id = 2' })).rows, [['2']], 'reads work again once the account is back');
});

// Fails when: a new writer connection's CURRENT_USER() is not checked before the apply, so the apply runs as another account.
test('MY-R3-ACC-02: a new writer connection that MySQL matched to another account is refused before the apply writes anything, naming the account found', async () => {
  const config = readConfig(s.dataDir);
  const password = passwordOf(config.writerUrl);
  const proposal = await s.agent.call('propose', { table: 'app.t', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'uno' } }] });
  const before = await checksum(s.db, 'app.t');
  const undo = await swapToAnonymous(WRITER, password);
  try {
    assert.equal(await matched(WRITER, password), '@localhost');
    const response = await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE);
    assert.ok([303, 409, 200].includes(response.status), String(response.status));
    const st = await s.agent.call('status', { change_id: proposal.change_id });
    assert.notEqual(st.status, 'applied', `applied as another account: ${st.status_reason}`);
    assert.match(st.status_reason ?? '', /CURRENT_USER/, st.status_reason);
    assert.match(st.status_reason ?? '', /(''|``)?@['`]?localhost/, `names the account found: ${st.status_reason}`);
    assert.equal(await checksum(s.db, 'app.t'), before, 'nothing written');
  } finally {
    await undo();
  }
  assert.equal((await rowsAsText(s.db, 'app.t'))[0]!.v, 'one');
});

// Fails when: serve's reach check leaves performance_schema out (conn.rs:250-251), so a grant there reaches the agent unseen (M5-20).
test('MY-R3-ACC-03: an anonymous account made after init with SELECT on performance_schema.*: serve refuses to start, naming performance_schema', async () => {
  await s.db.exec("CREATE USER ''@'%' ACCOUNT LOCK; GRANT SELECT ON performance_schema.* TO ''@'%'");
  try {
    await s.agent.close().catch(() => {});
    await s.server.stop();
    const out = await serveRefuses(s.projectDir, s.dataDir, s.port, ENV);
    assert.notEqual(out.code, 0);
    assert.match(out.stderr + out.stdout, /performance_schema/, out.stderr + out.stdout);
  } finally {
    await s.db.exec("DROP USER ''@'%'");
    await restartServe(s, ENV);
  }
});

// Fails when: a table-level grant on performance_schema to a same-name account at another host is not seen at serve start (M5-20).
test('MY-R3-ACC-04: a same-name account at another host granted SELECT on performance_schema.events_statements_history: serve refuses to start, naming it', async () => {
  await s.db.exec(`CREATE USER '${READER}'@'%' ACCOUNT LOCK; GRANT SELECT ON performance_schema.events_statements_history TO '${READER}'@'%'`);
  try {
    await s.agent.close().catch(() => {});
    await s.server.stop();
    const out = await serveRefuses(s.projectDir, s.dataDir, s.port, ENV);
    assert.notEqual(out.code, 0);
    assert.match(out.stderr + out.stdout, /performance_schema/, out.stderr + out.stdout);
  } finally {
    await s.db.exec(`DROP USER '${READER}'@'%'`);
    await restartServe(s, ENV);
  }
});

/** Runs init as another administrator, with its own prefix and directory, so it meets nothing of the main install. */
async function initAs(user: string, password: string, prefix: string) {
  const dir = join(s.mysql.dir, `project-${prefix}`);
  mkdirSync(dir, { recursive: true });
  return runInit(dir, {
    tables: ['app.t'],
    port: await freePort(),
    url: ownerUrl(s.mysql, { user, password }),
    args: ['--role-prefix', prefix],
    clientConfig: null,
  });
}

// Fails when: init reads only the account's direct grants (init.rs:355, USER_PRIVILEGES) and says an administrator whose privileges come from its default role lacks CREATE USER (M5-24).
test('MY-R3-ACC-05: an administrator whose privileges all come from its default role: init works, or refuses saying they come through a role, never that it lacks them', async () => {
  await s.db.exec(`CREATE ROLE 'dba_role'; GRANT ALL PRIVILEGES ON *.* TO 'dba_role' WITH GRANT OPTION;
    CREATE USER 'radm'@'%' IDENTIFIED WITH caching_sha2_password BY 'radm-password-1'; GRANT 'dba_role' TO 'radm'@'%'; SET DEFAULT ROLE 'dba_role' TO 'radm'@'%'`);
  const result = await initAs('radm', 'radm-password-1', 'rolea');
  const out = result.stdout + result.stderr;
  if (result.code !== 0) {
    assert.match(out, /\brole\b/i, `the refusal says the privileges come through a role: ${out}`);
    assert.doesNotMatch(out, /lacks (CREATE USER|SELECT|TRIGGER|EVENT|PROCESS|CONNECTION_ADMIN)/, `the account holds these through its role: ${out}`);
  }
});

// Fails when: the user name is cut at its first `@` (init.rs:355, :1231, SUBSTRING_INDEX), so an administrator named ops@corp is said to lack CREATE USER (M5-25).
test('MY-R3-ACC-06: an administrator named \'ops@corp\' with every privilege: init works', async () => {
  await s.db.exec("CREATE USER 'ops@corp'@'%' IDENTIFIED WITH caching_sha2_password BY 'ops-password-1'; GRANT ALL PRIVILEGES ON *.* TO 'ops@corp'@'%' WITH GRANT OPTION");
  const result = await initAs('ops@corp', 'ops-password-1', 'opsat');
  const out = result.stdout + result.stderr;
  assert.doesNotMatch(out, /lacks CREATE USER/, out);
  assert.equal(result.code, 0, out);
});

// Fails when: init asks for CONNECTION_ADMIN up front (init.rs:360-372) though no session has to be ended (M5-24).
test('MY-R3-ACC-07: an administrator without CONNECTION_ADMIN or SUPER, with no session to end: init works', async () => {
  await s.db.exec(`CREATE USER 'cloudadm'@'%' IDENTIFIED WITH caching_sha2_password BY 'cloud-password-1'; GRANT ALL PRIVILEGES ON *.* TO 'cloudadm'@'%' WITH GRANT OPTION;
    REVOKE SUPER, CONNECTION_ADMIN ON *.* FROM 'cloudadm'@'%'`);
  const result = await initAs('cloudadm', 'cloud-password-1', 'cloudp');
  const out = result.stdout + result.stderr;
  assert.doesNotMatch(out, /lacks CONNECTION_ADMIN/, out);
  assert.equal(result.code, 0, out);
});
