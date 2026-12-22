// Design section 22.2: roles and marker tables that existed before init.
//   - init records the role it connected as (the operator). A configuration
//     without it is refused at serve start: run init --replace.
//   - The standing check (init, serve start, propose, apply) refuses every
//     membership in which the reader or the writer is the granted role, unless
//     the member is the operator. The message names the member, quoted, and
//     says what to do.
//   - The chopmark schema, chopmark.applied and chopmark.installation must be
//     owned by the operator, at init and in the standing check.

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { Browser, connectAgent, runCli, startServer } from './helpers/chopmark.ts';
import { APP_OWNER, APP_OWNER_PASSWORD, PG_MAJOR, createAppDatabase, freePort } from './helpers/cluster.ts';
import { PASSPHRASE, startScenario, type Scenario, unwrapped } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id integer PRIMARY KEY, v text);
INSERT INTO t VALUES (1, 'one'), (2, 'two');
`;

let s: Scenario;
let superuser: pg.Client;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.t'] });
  superuser = await s.cluster.connect('app');
  await superuser.query(`CREATE ROLE "spy
two" LOGIN; CREATE ROLE squatter NOLOGIN;`);
});

after(async () => {
  await superuser?.end().catch(() => {});
  await s?.stop();
});

/** serve started once more, while the scenario's server is stopped (it holds the data directory's lock). */
async function serveOnce(dir: string, port: number) {
  return runCli(['serve', '--dir', dir, '--port', String(port)], { cwd: s.projectDir, timeoutMs: 8_000 }).catch((error: Error) => ({ code: -1, stdout: '', stderr: String(error) }));
}

async function stopServer(): Promise<void> {
  await s.agent.close().catch(() => {});
  await s.server.stop();
}

async function restart(): Promise<void> {
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port });
  s.agent = await connectAgent(s.server.base, s.token);
  s.browser = await Browser.unlocked(s.port, PASSPHRASE);
}

test('operator: init records the role it connected as', () => {
  const config = JSON.parse(readFileSync(join(s.dataDir, 'config.json'), 'utf8'));
  assert.equal(config.operator, APP_OWNER);
});

test('members: a member of the writer that is not the operator stops serve start, propose and apply; the message names the member, quoted, with control characters replaced', async () => {
  // Propose first, so that an approval can be tried while the membership exists.
  const proposal = await s.agent.call('propose', { table: 'public.t', reason: 'A change to approve while a membership exists.', operations: [{ key: { id: '1' }, set: { v: 'uno' } }] });
  await superuser.query(`GRANT chopmark_writer TO "spy
two"`);
  try {
    const said = await s.agent.refusal('propose', { table: 'public.t', reason: 'Another change.', operations: [{ key: { id: '2' }, set: { v: 'dos' } }] });
    assert.match(said, /"spy<U\+000A>two" is a member of "chopmark_writer"/);
    const response = await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE);
    assert.equal(response.status, 303);
    const status = await s.agent.call('status', { change_id: proposal.change_id });
    assert.notEqual(status.status, 'applied', JSON.stringify(status));
    assert.match(JSON.stringify(status), /is a member of/);
    assert.equal((await s.db.query('SELECT v FROM t WHERE id = 1')).rows[0].v, 'one');
    await stopServer();
    const refused = await serveOnce(s.dataDir, await freePort());
    if (refused.code === -1) assert.fail(`serve started although "spy two" is a member of the writer: ${refused.stderr.slice(0, 300)}`);
    assert.equal(refused.code, 1, refused.stdout + refused.stderr);
    assert.match(unwrapped(refused.stderr), /"spy<U\+000A>two" is a member of "chopmark_writer"/);
    assert.match(unwrapped(refused.stderr), /Revoke the membership/);
    assert.doesNotMatch(unwrapped(refused.stderr), /spy\ntwo/);
  } finally {
    await superuser.query(`REVOKE chopmark_writer FROM "spy
two"`);
    await restart();
  }
  // With the membership gone, a new change goes through.
  const again = await s.agent.call('propose', { table: 'public.t', reason: 'The membership is gone.', operations: [{ key: { id: '2' }, set: { v: 'dos' } }] });
  assert.equal((await s.browser.decide(again.change_id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: again.change_id })).status, 'applied');
});

// Ruling P3-3: one rule on every version (the operator may be a member), and a fact that
// differs. From Postgres 16 on, the server makes the creator of a role a member of it; before
// 16 nothing does. init-createrole.test.ts makes the operator a member by hand there.
test('members: from Postgres 16 on, the operator is a member of both roles (Postgres made it so when it created them), and that is allowed; before 16 it is not', async () => {
  const rows = await s.db.query(
    `SELECT g.rolname AS granted FROM pg_auth_members am JOIN pg_roles g ON g.oid = am.roleid JOIN pg_roles m ON m.oid = am.member WHERE m.rolname = $1 AND g.rolname LIKE 'chopmark%' ORDER BY 1`,
    [APP_OWNER],
  );
  const expected = PG_MAJOR >= 16 ? ['chopmark_reader', 'chopmark_writer'] : [];
  assert.deepEqual(rows.rows.map((r) => r.granted), expected, `Postgres ${PG_MAJOR}: the operator's memberships in the roles init made`);
});

test('marker owner: chopmark.applied given to another owner stops apply and serve start', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.t', reason: 'While another role owns the marker table.', operations: [{ key: { id: '1' }, set: { v: 'eins' } }] });
  await superuser.query('ALTER TABLE chopmark.applied OWNER TO squatter');
  try {
    assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
    const status = await s.agent.call('status', { change_id: proposal.change_id });
    assert.notEqual(status.status, 'applied', JSON.stringify(status));
    assert.match(JSON.stringify(status), /is owned by \\"squatter\\"/);
    assert.notEqual((await s.db.query('SELECT v FROM t WHERE id = 1')).rows[0].v, 'eins');
    await stopServer();
    const refused = await serveOnce(s.dataDir, await freePort());
    if (refused.code === -1) assert.fail(`serve started although squatter owns chopmark.applied: ${refused.stderr.slice(0, 300)}`);
    assert.equal(refused.code, 1, refused.stdout + refused.stderr);
    assert.match(unwrapped(refused.stderr), /"chopmark"\."applied" is owned by "squatter", not by "app_owner"/);
  } finally {
    await superuser.query(`ALTER TABLE chopmark.applied OWNER TO ${APP_OWNER}`);
    await restart();
  }
});

test('operator: a configuration without the operator is refused at serve start, saying to run init --replace', async () => {
  const path = join(s.dataDir, 'config.json');
  const text = readFileSync(path, 'utf8');
  const config = JSON.parse(text);
  delete config.operator;
  writeFileSync(path, JSON.stringify(config, null, 2) + '\n');
  await stopServer();
  try {
    const refused = await serveOnce(s.dataDir, await freePort());
    if (refused.code === -1) assert.fail(`serve started with no operator in its configuration: ${refused.stderr.slice(0, 300)}`);
    assert.equal(refused.code, 1, refused.stdout + refused.stderr);
    assert.match(unwrapped(refused.stderr), /init --replace/);
    assert.match(unwrapped(refused.stderr), /role that ran init/);
  } finally {
    writeFileSync(path, text);
    await restart();
  }
});

test('init: a reused role with a member that is not the operator is refused, naming the member; nothing is changed', async () => {
  // Made by the operator, as an earlier init would have made it; then given a member.
  const operator = await s.cluster.connect('app', APP_OWNER, APP_OWNER_PASSWORD);
  try {
    await operator.query('CREATE ROLE taken_reader LOGIN; GRANT taken_reader TO squatter');
  } finally {
    await operator.end();
  }
  const result = await runCli(['init', '--dir', join(s.projectDir, 'taken'), '--role-prefix', 'taken', '--tables', 'public.t', '--apply'], {
    cwd: s.projectDir,
    env: { CHOPMARK_DATABASE_URL: s.appUrl, CHOPMARK_PASSPHRASE: PASSPHRASE },
  });
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const said = unwrapped(result.stdout + result.stderr);
  assert.match(said, /"squatter" is a member of "taken_reader"/);
  // The operator made the role: it may change it on every version (ruling P3-2), so the
  // member is the only reason given.
  assert.doesNotMatch(said, /ADMIN OPTION|cannot change it/, 'a reason other than the member');
  assert.match(said, /Nothing was changed/);
  assert.equal((await s.db.query("SELECT count(*)::text AS n FROM pg_roles WHERE rolname = 'taken_writer'")).rows[0].n, '0');
});

test('init: a chopmark schema owned by another role is refused, naming the owner', async () => {
  const url = await createAppDatabase(s.cluster, 'squatted', SCHEMA, `CREATE SCHEMA chopmark AUTHORIZATION squatter; GRANT USAGE, CREATE ON SCHEMA chopmark TO ${APP_OWNER} WITH GRANT OPTION;`);
  const result = await runCli(['init', '--dir', join(s.projectDir, 'squatted'), '--role-prefix', 'squatted', '--tables', 'public.t', '--apply'], {
    cwd: s.projectDir,
    env: { CHOPMARK_DATABASE_URL: url, CHOPMARK_PASSPHRASE: PASSPHRASE },
  });
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const said = unwrapped(result.stdout + result.stderr);
  assert.match(said, /schema "chopmark" is owned by "squatter", not by "app_owner"/);
  assert.match(said, /Nothing was changed/);
});

test('serve: with everything as init made it, the agent works', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.t', reason: 'Everything as init made it.', operations: [{ key: { id: '1' }, set: { v: 'one again' } }] });
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: proposal.change_id })).status, 'applied');
});
