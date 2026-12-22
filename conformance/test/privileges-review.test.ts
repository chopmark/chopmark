// Design section 16.1, "Privileges" (second review, new defects 2 and 3, and
// finding 4): what Chopmark's roles can reach is compared per object and per
// column from the access lists themselves, so a grant to everyone can never
// hide a grant to the role.
//   - Ownership is refused, whatever everyone else may do.
//   - A column grant to everyone does not hide a grant to the role on another
//     column, or on the whole table.
//   - A right to run a function as its owner, granted to the role, is refused
//     even when everyone may run it too.
//   - The system catalogs are examined too: a grant to a role is refused; a
//     grant to everyone beyond the defaults is reported.
//   - Large objects: a grant to a role is refused; one to everyone is reported.
//   - Default privileges naming a role are refused; a setting everyone may change is reported.
//   - Functions in languages that are not sandboxed, and functions from
//     extensions, that everyone may run are reported.
//   - The check runs again before each propose and each apply, and before a
//     read at most every privilegeCheckIntervalMs, so a grant made while serve
//     runs is caught.

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { Browser, connectAgent, runCli, startServer, type Agent, type RunningServer } from './helpers/chopmark.ts';
import { createAppDatabase, freePort, skipBefore, startCluster, type Cluster } from './helpers/cluster.ts';
import { PASSPHRASE, unwrapped } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE chosen (id integer PRIMARY KEY, v text);
INSERT INTO chosen VALUES (1, 'x');
CREATE TABLE users (id integer PRIMARY KEY, password_hash text, email text);
INSERT INTO users VALUES (1, 'hash-secret', 'a@example.com');
GRANT SELECT (id) ON users TO PUBLIC;
CREATE TABLE notes (id integer PRIMARY KEY, secret text);
INSERT INTO notes VALUES (1, 'notes-secret');
GRANT SELECT (id) ON notes TO PUBLIC;
CREATE TABLE open_all (id integer PRIMARY KEY, secret text);
INSERT INTO open_all VALUES (1, 'open-secret');
GRANT ALL ON open_all TO PUBLIC;
CREATE FUNCTION peek_notes() RETURNS text LANGUAGE sql SECURITY DEFINER AS $$ SELECT secret FROM public.notes LIMIT 1 $$;
`;

let cluster: Cluster;
let db: pg.Client;
let project: string;
let dir: string;
let port: number;
let largeObject: string;

before(async () => {
  cluster = await startCluster();
  const appUrl = await createAppDatabase(cluster, 'app', SCHEMA);
  db = await cluster.connect('app');
  largeObject = (await db.query("SELECT pg_catalog.lo_from_bytea(0, 'lo-secret')::text AS oid")).rows[0].oid;
  await db.query('ALTER LARGE OBJECT ' + largeObject + ' OWNER TO app_owner');
  project = join(cluster.dir, 'project');
  mkdirSync(project);
  dir = join(project, '.chopmark');
  port = await freePort();
  const result = await runCli(['init', '--dir', dir, '--role-prefix', 'mask', '--tables', 'public.chosen', '--port', String(port), '--client', 'claude', '--client-config', join(project, '.mcp.json'), '--apply'], {
    cwd: project,
    env: { CHOPMARK_DATABASE_URL: appUrl, CHOPMARK_PASSPHRASE: PASSPHRASE },
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
});

after(async () => {
  await db?.end().catch(() => {});
  cluster?.stop();
});

const token = () => JSON.parse(readFileSync(join(project, '.mcp.json'), 'utf8')).mcpServers.chopmark.headers.Authorization.replace('Bearer ', '');

/** serve must refuse to start, naming the problem; when it starts anyway, show what the roles could reach. */
async function serveRefuses(said: RegExp, reach?: string): Promise<void> {
  const refused = await runCli(['serve', '--dir', dir, '--port', String(port)], { cwd: project, timeoutMs: 8_000 }).catch((error: Error) => ({ code: -1, stdout: '', stderr: String(error) }));
  if (refused.code === -1) {
    let shown = '';
    if (reach) {
      const server = await startServer({ cwd: project, dir, port });
      const agent = await connectAgent(server.base, token());
      try {
        shown = (await agent.raw('read', { sql: reach })).text.slice(0, 300);
      } finally {
        await agent.close();
        await server.stop();
      }
    }
    assert.fail(`serve started and kept running. ${reach ? `Through read the agent's role reaches: ${shown}` : ''}`);
  }
  assert.equal(refused.code, 1, refused.stdout + refused.stderr);
  assert.match(unwrapped(refused.stderr), said);
  assert.doesNotMatch(refused.stdout, /Review page:/);
}

const cases: { name: string; grant: string; undo: string; said: RegExp; reach?: string }[] = [
  {
    name: 'a column grant to the reader, beside a column grant to everyone on another column',
    grant: 'GRANT SELECT (password_hash) ON users TO mask_reader',
    undo: 'REVOKE SELECT (password_hash) ON users FROM mask_reader',
    said: /mask_reader holds a column grant on public\.users \(password_hash: SELECT\)/,
    reach: 'SELECT password_hash FROM public.users',
  },
  {
    name: 'a table grant to the reader, beside a column grant to everyone',
    grant: 'GRANT SELECT ON notes TO mask_reader',
    undo: 'REVOKE SELECT ON notes FROM mask_reader',
    said: /mask_reader can SELECT on public\.notes through a grant Chopmark did not make/,
    reach: 'SELECT secret FROM public.notes',
  },
  {
    name: 'owning a table that everyone may do everything with',
    grant: 'ALTER TABLE open_all OWNER TO mask_reader',
    undo: 'ALTER TABLE open_all OWNER TO app_owner',
    said: /mask_reader owns table public\.open_all/,
  },
  {
    name: 'a grant to run a SECURITY DEFINER function that everyone may run too',
    grant: 'GRANT EXECUTE ON FUNCTION peek_notes() TO mask_reader',
    undo: 'REVOKE EXECUTE ON FUNCTION peek_notes() FROM mask_reader',
    said: /mask_reader can run public\.peek_notes\(\).*through a grant Chopmark did not make/,
  },
  {
    name: 'a grant on a system catalog to the writer',
    grant: 'GRANT SELECT ON pg_catalog.pg_authid TO mask_writer',
    undo: 'REVOKE SELECT ON pg_catalog.pg_authid FROM mask_writer',
    said: /mask_writer can SELECT on pg_catalog\.pg_authid through a grant Chopmark did not make/,
  },
  {
    name: 'default privileges that would grant the reader every new table',
    grant: 'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO mask_reader',
    undo: 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE SELECT ON TABLES FROM mask_reader',
    said: /mask_reader holds a grant on default privileges on new relations .* that Chopmark did not make/,
  },
  {
    name: 'a grant on a large object to the reader',
    grant: 'GRANT SELECT ON LARGE OBJECT @lo TO mask_reader',
    undo: 'REVOKE SELECT ON LARGE OBJECT @lo FROM mask_reader',
    said: /mask_reader can SELECT large object \d+ through a grant Chopmark did not make/,
    reach: 'SELECT pg_catalog.lo_get(@lo)',
  },
];

for (const c of cases) {
  test(`privileges: serve refuses ${c.name}`, async () => {
    const lo = (sql: string) => sql.replaceAll('@lo', largeObject);
    await db.query(lo(c.grant));
    try {
      await serveRefuses(c.said, c.reach ? lo(c.reach) : undefined);
    } finally {
      await db.query(lo(c.undo));
    }
  });
}

test('privileges: grants to everyone beyond the defaults are reported: a system catalog, a large object, a function in a language that is not sandboxed, an extension\'s functions', async () => {
  await db.query('GRANT SELECT ON pg_catalog.pg_statistic TO PUBLIC');
  await db.query(`GRANT SELECT ON LARGE OBJECT ${largeObject} TO PUBLIC`);
  await db.query("CREATE FUNCTION public.raw_lo(oid) RETURNS bytea LANGUAGE internal STRICT AS 'be_lo_get'");
  await db.query('CREATE EXTENSION pgcrypto');
  // Grants on a parameter came with Postgres 15 (GRANT ... ON PARAMETER, pg_parameter_acl).
  // Before 15 there is none to make, and so none to report.
  const parameterGrants = !skipBefore(15, 'grants on parameters');
  if (parameterGrants) await db.query('GRANT SET ON PARAMETER lo_compat_privileges TO PUBLIC');
  try {
    const server = await startServer({ cwd: project, dir, port });
    const agent = await connectAgent(server.base, token());
    try {
      const output = server.output();
      assert.match(output, /pg_catalog\.pg_statistic: SELECT/);
      const described = (await agent.call('describe', {})).granted_to_everyone;
      assert.ok(
        described.tables.some((t: { table: string }) => t.table === 'pg_catalog.pg_statistic'),
        `describe does not report pg_statistic: ${JSON.stringify(described.tables)}`,
      );
      assert.deepEqual(described.large_objects, { count: 1, first: [largeObject] });
      assert.ok(described.functions_in_unsandboxed_languages.includes('public.raw_lo(oid) (internal)'), JSON.stringify(described));
      assert.ok(described.extensions_with_functions.some((e: { extension: string; functions: number }) => e.extension === 'pgcrypto' && e.functions > 10), JSON.stringify(described));
      assert.match(output, /raw_lo/);
      assert.match(output, /pgcrypto/);
      assert.match(output, /Large objects anyone can read or write/);
      assert.deepEqual(described.settings_anyone_may_change, parameterGrants ? ['lo_compat_privileges (SET)'] : [], 'a setting anyone may change');
    } finally {
      await agent.close();
      await server.stop();
    }
  } finally {
    await db.query('REVOKE SELECT ON pg_catalog.pg_statistic FROM PUBLIC');
    await db.query(`REVOKE SELECT ON LARGE OBJECT ${largeObject} FROM PUBLIC`);
    await db.query('DROP FUNCTION public.raw_lo(oid)');
    await db.query('DROP EXTENSION pgcrypto');
    if (parameterGrants) await db.query('REVOKE SET ON PARAMETER lo_compat_privileges FROM PUBLIC');
  }
});

test('privileges: a grant made while serve runs is caught before the next propose, apply and read', async () => {
  const server: RunningServer = await startServer({ cwd: project, dir, port, env: { CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '1' } });
  const agent: Agent = await connectAgent(server.base, token());
  try {
    const waiting = await agent.call('propose', { table: 'public.chosen', reason: 'Proposed before the grant.', operations: [{ key: { id: '1' }, set: { v: 'y' } }] });
    await db.query('GRANT SELECT ON notes TO mask_reader');
    try {
      const read = await agent.raw('read', { sql: 'SELECT secret FROM public.notes' });
      assert.equal(read.isError, true, `read reached a table granted after serve started: ${read.text.slice(0, 200)}`);
      assert.match(read.text, /mask_reader can SELECT on public\.notes/);
      const proposed = await agent.raw('propose', { table: 'public.chosen', reason: 'After the grant.', operations: [{ key: { id: '1' }, set: { v: 'z' } }] });
      assert.equal(proposed.isError, true, proposed.text.slice(0, 200));
      assert.match(proposed.text, /mask_reader can SELECT on public\.notes/);
      const browser = await Browser.unlocked(port, PASSPHRASE);
      assert.equal((await browser.decide(waiting.change_id, 'approve', PASSPHRASE)).status, 303);
      const status = await agent.call('status', { change_id: waiting.change_id });
      assert.equal(status.status, 'not applied', status.status_reason);
      assert.match(status.status_reason, /mask_reader can SELECT on public\.notes/);
      assert.equal((await db.query('SELECT v FROM chosen WHERE id = 1')).rows[0].v, 'x');
    } finally {
      await db.query('REVOKE SELECT ON notes FROM mask_reader');
    }
    // Removed again: everything works.
    assert.deepEqual((await agent.call('read', { sql: 'SELECT v FROM public.chosen' })).rows, [['x']]);
  } finally {
    await agent.close();
    await server.stop();
  }
});
