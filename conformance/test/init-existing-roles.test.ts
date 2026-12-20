// Rulings P3-2 and P3-3 (P3-rulings-postgres-13-15.md): who may change a role that exists before
// init, on each version of Postgres. Written by the test author before the build.
//
// From Postgres 16 on, the server makes the creator of a role a member of it WITH ADMIN OPTION, and
// only such a member or a superuser may change the role: init asks pg_has_role(..., 'USAGE WITH
// ADMIN OPTION'), as before, and these cases keep that asserted. Before 16 no membership is made,
// and a role with CREATEROLE may change any role that is neither a superuser nor a replication role:
// init must ask that question there, and its refusal must give that reason, not ADMIN OPTION. On
// every version the "To fix" paragraph of a refusal never starts with "Or", and the operator being
// a member of the roles is allowed. A reused role with a member other than the operator is refused,
// naming the member: role-members.test.ts and privileges.test.ts (finding 4).
//
//   PG-P32-01  init --replace by an operator with CREATEROLE, not a superuser, on the roles it made
//   PG-P32-02  init with both roles already made by the operator, with no member
//   PG-P32-03  both roles made by a superuser: before 16 the operator may change them and init goes
//              on; from 16 on init refuses, saying the operator has no ADMIN OPTION on them
//   PG-P32-04  an operator without CREATEROLE: refused with the true reason; before 16 never "ADMIN OPTION",
//              and each existing role is named with that reason (ruling A4, Addendum 1)
//   PG-P32-05  a reused role that is a superuser, or a replication role: refused, nothing changed
//   PG-P32-06  the "To fix" paragraph of each of those refusals does not start with "Or"
//   PG-P33-01  the operator a member of both roles: init --replace and an apply go through (before 16,
//              init may say that the operator is a member: ruling C10 of Addendum 3)
//
// Before the build, on Postgres 15 and earlier, PG-P32-01 to -05 and PG-P33-01 fail: init refuses
// with "cannot change it (no ADMIN OPTION)". PG-P32-06 fails on every version: a refusal whose
// problems have no fix of their own says "To fix" and then "Or connect as a user who can ...".

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { Browser, connectAgent, runCli, startServer, type CliResult } from './helpers/chopmark.ts';
import { APP_OWNER, APP_OWNER_PASSWORD, PG_MAJOR, createAppDatabase, freePort, startCluster, type Cluster } from './helpers/cluster.ts';
import { PASSPHRASE, unwrapped } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id integer PRIMARY KEY, v text);
INSERT INTO t VALUES (1, 'one'), (2, 'two');
`;

/** From Postgres 16 on, the ADMIN OPTION rule; before 16, the CREATEROLE rule (ruling P3-2). */
const ADMIN_RULE = PG_MAJOR >= 16;
const PLAIN = 'plain_op';
const PLAIN_PASSWORD = 'plain-op-password';

let cluster: Cluster;
let su: pg.Client;
let project: string;

before(async () => {
  cluster = await startCluster();
  await createAppDatabase(cluster, 'app', SCHEMA);
  su = await cluster.connect('app');
  // An operator with neither CREATEROLE nor SUPERUSER, who can read the table.
  await su.query(`CREATE ROLE ${PLAIN} LOGIN PASSWORD '${PLAIN_PASSWORD}'`);
  await su.query(`GRANT SELECT ON t TO ${PLAIN}`);
  project = join(cluster.dir, 'project');
  mkdirSync(project);
});

after(async () => {
  await su?.end().catch(() => {});
  cluster?.stop();
});

/** A database of its own for a case, owned by app_owner (CREATEROLE, not a superuser); its URL as app_owner. */
function database(name: string): Promise<string> {
  return createAppDatabase(cluster, name, SCHEMA);
}

function init(url: string, prefix: string, dir: string, extra: string[] = []): Promise<CliResult> {
  return runCli(['init', '--dir', join(project, dir), '--role-prefix', prefix, '--tables', 'public.t', '--apply', ...extra], {
    cwd: project,
    env: { CHOPMARK_DATABASE_URL: url, CHOPMARK_PASSPHRASE: PASSPHRASE },
  });
}

/** The two roles of a prefix as the catalog holds them, password verifier included: what init would change. */
async function rolesOf(prefix: string): Promise<string> {
  const rows = await su.query(
    `SELECT rolname::text, rolsuper::text, rolcreaterole::text, rolreplication::text, rolinherit::text, rolcanlogin::text, COALESCE(rolpassword, '') AS verifier
       FROM pg_authid WHERE rolname IN ($1, $2) ORDER BY 1`,
    [`${prefix}_reader`, `${prefix}_writer`],
  );
  return JSON.stringify(rows.rows);
}

/** Who is a member of the two roles of a prefix: [member, role] pairs. */
async function membersOf(prefix: string): Promise<string[][]> {
  const rows = await su.query(
    `SELECT m.rolname::text AS member, r.rolname::text AS role FROM pg_auth_members am
       JOIN pg_roles r ON r.oid = am.roleid JOIN pg_roles m ON m.oid = am.member
      WHERE r.rolname IN ($1, $2) ORDER BY 2, 1`,
    [`${prefix}_reader`, `${prefix}_writer`],
  );
  return rows.rows.map((r: { member: string; role: string }) => [r.member, r.role]);
}

/** Whether the schema "chopmark" exists in a database. */
async function schemaIn(database: string): Promise<boolean> {
  const c = await cluster.connect(database);
  try {
    return ((await c.query("SELECT 1 FROM pg_namespace WHERE nspname = 'chopmark'")).rowCount ?? 0) > 0;
  } finally {
    await c.end();
  }
}

const said = (result: CliResult) => unwrapped(result.stdout + result.stderr);

/** The sentences of an output that name `name`. */
function sentencesNaming(text: string, name: string): string[] {
  return text.split(/(?<=\.)\s+/).filter((s) => new RegExp(`\\b${name}\\b`).test(s));
}

/** The first line of the paragraph under "To fix", trimmed; '' when there is no such heading. */
function firstFixLine(output: string): string {
  const lines = output.split('\n');
  const at = lines.findIndex((l) => l.trim() === 'To fix');
  if (at < 0) return '';
  return lines.slice(at + 1).find((l) => l.trim() !== '')?.trim() ?? '';
}

/** The sentence init gives, from Postgres 16 on, for a role the operator holds no ADMIN OPTION on. */
const noAdmin = (role: string, operator: string) => new RegExp(`The role ${role} already exists and ${operator} cannot change it \\(no ADMIN OPTION\\)\\.`);

/** The sentence init gives, on every version, for a reused role with an attribute it will not run as. */
const elevated = (role: string) => new RegExp(`The role ${role} already exists with SUPERUSER, CREATEROLE, CREATEDB, REPLICATION or BYPASSRLS; Chopmark will not run as such a role\\.`);

test('PG-P32-01 (P3-2): an operator with CREATEROLE that is not a superuser runs init --replace on the roles its own init made', async () => {
  const url = await database('replaced');
  const first = await init(url, 'again', 'again');
  assert.equal(first.code, 0, said(first));
  const before = await rolesOf('again');
  const replaced = await init(url, 'again', 'again', ['--replace']);
  assert.equal(replaced.code, 0, said(replaced));
  assert.doesNotMatch(said(replaced), /ADMIN OPTION|cannot change it/);
  assert.notEqual(await rolesOf('again'), before, 'init --replace gave the roles new passwords');
});

test('PG-P32-02 (P3-2): init with both roles already made by the operator, with no member, gives them new passwords and goes on', async () => {
  const url = await database('made');
  const operator = await cluster.connect('made', APP_OWNER, APP_OWNER_PASSWORD);
  try {
    await operator.query('CREATE ROLE made_reader LOGIN; CREATE ROLE made_writer LOGIN');
  } finally {
    await operator.end();
  }
  const before = await rolesOf('made');
  const result = await init(url, 'made', 'made');
  assert.equal(result.code, 0, said(result));
  assert.doesNotMatch(said(result), /ADMIN OPTION|cannot change it/);
  assert.notEqual(await rolesOf('made'), before, 'init gave the roles new passwords');
});

test('PG-P32-03 (P3-2): both roles made by a superuser, with no member: before Postgres 16 an operator with CREATEROLE may change them and init goes on; from 16 on init refuses, saying it has no ADMIN OPTION on them, and changes nothing', async () => {
  const url = await database('theirs');
  await su.query('CREATE ROLE theirs_reader LOGIN; CREATE ROLE theirs_writer LOGIN');
  const before = await rolesOf('theirs');
  const result = await init(url, 'theirs', 'theirs');
  if (ADMIN_RULE) {
    assert.equal(result.code, 1, said(result));
    assert.match(said(result), noAdmin('theirs_reader', APP_OWNER));
    assert.match(said(result), noAdmin('theirs_writer', APP_OWNER));
    assert.match(said(result), /Nothing was changed\./);
    assert.equal(await rolesOf('theirs'), before, 'the roles were changed');
    assert.equal(await schemaIn('theirs'), false, 'the schema "chopmark" was made');
  } else {
    assert.equal(result.code, 0, `Postgres ${PG_MAJOR}: app_owner has CREATEROLE, and the roles are neither superusers nor replication roles\n${said(result)}`);
    assert.doesNotMatch(said(result), /ADMIN OPTION|cannot change it/);
    assert.notEqual(await rolesOf('theirs'), before, 'init gave the roles new passwords');
  }
});

test('PG-P32-04 (P3-2): an operator without CREATEROLE that is not a superuser is refused with the true reason; before Postgres 16 the reason is never ADMIN OPTION; nothing is changed', async () => {
  await su.query('CREATE ROLE np_reader LOGIN; CREATE ROLE np_writer LOGIN');
  const before = await rolesOf('np');
  const result = await init(cluster.url(PLAIN, PLAIN_PASSWORD, 'app'), 'np', 'np');
  const text = said(result);
  assert.equal(result.code, 1, text);
  assert.match(text, new RegExp(`${PLAIN} cannot create roles\\.`));
  assert.match(text, /Nothing was changed\./);
  if (ADMIN_RULE) {
    assert.match(text, noAdmin('np_reader', PLAIN));
    assert.match(text, noAdmin('np_writer', PLAIN));
  } else {
    assert.doesNotMatch(text, /ADMIN OPTION/, `Postgres ${PG_MAJOR} has no such rule for changing a role`);
    // Ruling A4: each existing role is named, with its reason: the one Postgres applies before 16,
    // that the operator lacks CREATEROLE. Every sentence that names it gives that rule.
    for (const role of ['np_reader', 'np_writer']) {
      const sentences = sentencesNaming(text, role);
      assert.ok(sentences.some((s) => /CREATEROLE/.test(s)), `no sentence names ${role} and says the operator lacks CREATEROLE:\n${text}`);
      for (const sentence of sentences) assert.match(sentence, /CREATEROLE|superuser/i, `the reason given for ${role}: ${sentence}`);
    }
  }
  assert.equal(await rolesOf('np'), before, 'the roles were changed');
});

for (const [prefix, attribute, kind] of [
  ['sup', 'SUPERUSER', 'a superuser'],
  ['repl', 'REPLICATION', 'a replication role'],
] as const) {
  test(`PG-P32-05 (P3-2): a reused role that is ${kind} is refused, saying why; nothing is changed`, async () => {
    const db = `${prefix}db`;
    const url = await database(db);
    await su.query(`CREATE ROLE ${prefix}_reader LOGIN ${attribute}; CREATE ROLE ${prefix}_writer LOGIN`);
    const before = await rolesOf(prefix);
    const result = await init(url, prefix, prefix);
    const text = said(result);
    assert.equal(result.code, 1, text);
    assert.match(text, elevated(`${prefix}_reader`));
    assert.match(text, /Nothing was changed\./);
    if (ADMIN_RULE) {
      assert.match(text, noAdmin(`${prefix}_reader`, APP_OWNER));
    } else {
      assert.doesNotMatch(text, /ADMIN OPTION/, `Postgres ${PG_MAJOR} has no such rule for changing a role`);
      // The other role is neither: app_owner, with CREATEROLE, may change it before 16.
      assert.equal(sentencesNaming(text, `${prefix}_writer`).length, 0, `nothing is said against ${prefix}_writer:\n${text}`);
    }
    assert.equal(await rolesOf(prefix), before, 'the roles were changed');
    assert.equal(await schemaIn(db), false, 'the schema "chopmark" was made');
  });
}

test('PG-P32-06 (P3-2): the "To fix" paragraph of an init refusal does not start with "Or"', async () => {
  const url = await database('fixdb');
  await su.query('CREATE ROLE fixnp_reader LOGIN; CREATE ROLE fixnp_writer LOGIN');
  await su.query('CREATE ROLE fixsup_reader LOGIN SUPERUSER; CREATE ROLE fixsup_writer LOGIN');
  await su.query('CREATE ROLE fixrepl_reader LOGIN REPLICATION; CREATE ROLE fixrepl_writer LOGIN');
  const cases: [string, () => Promise<CliResult>][] = [
    ['an operator without CREATEROLE, and roles that exist', () => init(cluster.url(PLAIN, PLAIN_PASSWORD, 'fixdb'), 'fixnp', 'fixnp')],
    ['a reused superuser role', () => init(url, 'fixsup', 'fixsup')],
    ['a reused replication role', () => init(url, 'fixrepl', 'fixrepl')],
  ];
  if (ADMIN_RULE) {
    await su.query('CREATE ROLE fixtheirs_reader LOGIN; CREATE ROLE fixtheirs_writer LOGIN');
    cases.push(['roles the operator holds no ADMIN OPTION on', () => init(url, 'fixtheirs', 'fixtheirs')]);
  }
  const wrong: string[] = [];
  for (const [what, run] of cases) {
    const result = await run();
    assert.equal(result.code, 1, `${what}: init did not refuse\n${said(result)}`);
    const first = firstFixLine(result.stdout + result.stderr);
    if (first === '' || /^Or\b/.test(first)) wrong.push(`${what}: the paragraph under "To fix" starts ${JSON.stringify(first)}\n${result.stdout}${result.stderr}`);
  }
  assert.deepEqual(wrong, []);
});

test('PG-P33-01 (P3-3): with the operator a member of both roles (Postgres makes it so from 16 on; by hand before 16), init --replace and an apply go through', async () => {
  const url = await database('memdb');
  const port = await freePort();
  const dir = join(project, 'mem');
  const client = join(project, 'mem.mcp.json');
  const args = ['--port', String(port), '--approver', 'test reviewer', '--client', 'claude', '--client-config', client];
  const first = await init(url, 'mem', 'mem', args);
  assert.equal(first.code, 0, said(first));
  if (PG_MAJOR < 16) await su.query(`GRANT mem_reader, mem_writer TO ${APP_OWNER}`);
  assert.deepEqual(await membersOf('mem'), [[APP_OWNER, 'mem_reader'], [APP_OWNER, 'mem_writer']], 'the operator is a member of both roles');
  const replaced = await init(url, 'mem', 'mem', [...args, '--replace']);
  assert.equal(replaced.code, 0, said(replaced));
  // No member is reported against the roles. Before 16, ruling C10 (Addendum 3) has init say that
  // the operator is a member, with the REVOKE statement (init-role-findings.test.ts, PG-C10-01):
  // there, every sentence that says "is a member of" is about the operator.
  if (PG_MAJOR >= 16) assert.doesNotMatch(said(replaced), /is a member of/);
  else for (const sentence of said(replaced).split(/(?<=\.)\s+/).filter((s) => /is a member of/.test(s))) assert.match(sentence, new RegExp(`\\b${APP_OWNER}\\b`), `a member other than the operator is reported: ${sentence}`);
  const token = JSON.parse(readFileSync(client, 'utf8')).mcpServers.chopmark.headers.Authorization.replace(/^Bearer /, '');
  const server = await startServer({ cwd: project, dir, port });
  try {
    const agent = await connectAgent(server.base, token);
    try {
      const browser = await Browser.unlocked(port, PASSPHRASE);
      const proposal = await agent.call('propose', { table: 'public.t', reason: 'The operator is a member of both roles.', operations: [{ key: { id: '1' }, set: { v: 'uno' } }] });
      assert.equal((await browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
      const status = await agent.call('status', { change_id: proposal.change_id });
      assert.equal(status.status, 'applied', JSON.stringify(status));
    } finally {
      await agent.close();
    }
  } finally {
    await server.stop();
  }
  const memdb = await cluster.connect('memdb');
  try {
    assert.equal((await memdb.query('SELECT v FROM t WHERE id = 1')).rows[0].v, 'uno');
  } finally {
    await memdb.end();
  }
});
