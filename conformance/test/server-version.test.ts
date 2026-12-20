// Ruling C2 (Addendum 3 of P3-rulings-postgres-13-15.md; audit findings P3A-2 and P3A-3): the
// version is never guessed. When the server's version cannot be read, init refuses ("Chopmark
// could not read the server's version." and that nothing was changed), and serve does not start.
// At init and at serve start, the version given at login and server_version_num must name the
// same major version; if not, Chopmark refuses and names both. In any later session a missing or
// odd login version refuses the call. No check is ever left out because a version was unknown.
// Written by the test author before the build.
//
//   PG-C2-01  server_version_num unreadable: init refuses, says so and that nothing was changed;
//             nothing was changed
//   PG-C2-02  server_version_num unreadable: serve does not start
//   PG-C2-03  the login version names another major version than server_version_num: init
//             refuses and names both; nothing was changed
//   PG-C2-04  the same at serve start: serve does not start, and names both
//   PG-C2-05  no login version, or a stale one, on a later session: a setting granted to everyone
//             (GRANT SET ON PARAMETER, Postgres 15 and later) is still reported, or the call is
//             refused; it is never silently missing
//
// Chopmark reaches the server through a proxy (helpers/version-proxy.ts) that leaves
// server_version out of the login, reports another one, or writes server_version_num as x's in
// every row, as the audit's probe did.
//
// Before the build: PG-C2-01 and -03 fail on every version (init goes on); PG-C2-04 fails (serve
// starts); PG-C2-05 fails on 15 and later (the settings group is left out of the check). PG-C2-02
// states what the ruling requires of serve; whether it fails before the build is said in the
// test author's report. PG-C2-05 is skipped before 15: Postgres 14 has no grants on settings.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { connectAgent, runCli, startServer, type CliResult } from './helpers/chopmark.ts';
import { PG_MAJOR, createAppDatabase, freePort, skipBefore, startCluster, type Cluster } from './helpers/cluster.ts';
import { PASSPHRASE, unwrapped } from './helpers/scenario.ts';
import { VersionProxy } from './helpers/version-proxy.ts';

const SCHEMA = `
CREATE TABLE t (id integer PRIMARY KEY, v text);
INSERT INTO t VALUES (1, 'one'), (2, 'two');
`;

/** A login version of another major version than the server's. */
const STALE = PG_MAJOR === 14 ? '15.8' : '14.12';
const STALE_MAJOR = STALE.split('.')[0]!;

let cluster: Cluster;
let su: pg.Client;
let appUrl: string;
let proxyUrl: string;
let proxy: VersionProxy;
let project: string;
/** The server's server_version_num, as it sends it (for example 150020). */
let versionNum: string;

before(async () => {
  cluster = await startCluster();
  appUrl = await createAppDatabase(cluster, 'app', SCHEMA);
  su = await cluster.connect('app');
  versionNum = (await su.query('SHOW server_version_num')).rows[0].server_version_num as string;
  proxy = new VersionProxy(cluster.port);
  const proxyPort = await proxy.start();
  proxyUrl = appUrl.replace(`:${cluster.port}/`, `:${proxyPort}/`);
  project = join(cluster.dir, 'project');
  mkdirSync(project);
});

after(async () => {
  await su?.end().catch(() => {});
  await proxy?.stop().catch(() => {});
  cluster?.stop();
});

const said = (result: CliResult) => unwrapped(result.stdout + result.stderr);

/** init through the proxy, with its own role prefix and data directory; the client file is <prefix>.mcp.json. */
async function init(prefix: string, extra: string[] = []): Promise<{ result: CliResult; dir: string; port: number; client: string }> {
  const dir = join(project, prefix);
  const client = join(project, `${prefix}.mcp.json`);
  const port = await freePort();
  const result = await runCli(
    ['init', '--dir', dir, '--role-prefix', prefix, '--tables', 'public.t', '--port', String(port), '--approver', 'test reviewer', '--client', 'claude', '--client-config', client, '--apply', ...extra],
    { cwd: project, env: { CHOPMARK_DATABASE_URL: proxyUrl, CHOPMARK_PASSPHRASE: PASSPHRASE } },
  );
  return { result, dir, port, client };
}

/** Every role of the cluster and every schema of the database: what init would add to. */
async function rolesAndSchemas(): Promise<string> {
  const roles = await su.query('SELECT rolname::text FROM pg_catalog.pg_roles ORDER BY 1');
  const schemas = await su.query('SELECT nspname::text FROM pg_catalog.pg_namespace ORDER BY 1');
  return JSON.stringify({ roles: roles.rows.map((r) => r.rolname), schemas: schemas.rows.map((r) => r.nspname) });
}

/** The server's real version, named as a person would read it: the major number, alone or with the minor one, or server_version_num itself. */
const realVersion = () => new RegExp(`\\b${PG_MAJOR}(?:\\.\\d+)?\\b|\\b${versionNum}\\b`);

/**
 * serve started on a configuration, expected not to start. How it ended, and its refusal: what it
 * said from its first "chopmark:" line on (all it said when there is none), so that the start-up
 * lines printed before a refusal do not count as the refusal's words. A serve that starts is
 * stopped and the case fails.
 */
async function serveRefused(dir: string, port: number): Promise<{ code: number | null | undefined; output: string }> {
  let server;
  try {
    server = await startServer({ cwd: project, dir, port });
  } catch (error) {
    const e = error as { code?: number | null; output?: string; message: string };
    const output = e.output ?? e.message;
    const at = output.indexOf('chopmark:');
    return { code: e.code, output: unwrapped(at >= 0 ? output.slice(at) : output) };
  }
  const output = server.output();
  await server.stop();
  assert.fail(`serve started:\n${output}`);
}

function tokenIn(client: string): string {
  return JSON.parse(readFileSync(client, 'utf8')).mcpServers.chopmark.headers.Authorization.replace(/^Bearer /, '');
}

test("PG-C2-01 (C2): with server_version_num unreadable, init refuses, saying it could not read the server's version and that nothing was changed; nothing was changed", async () => {
  const before = await rolesAndSchemas();
  proxy.set({ blank: versionNum });
  let run;
  try {
    run = await init('blank');
  } finally {
    proxy.set({});
  }
  const text = said(run.result);
  assert.notEqual(run.result.code, 0, `init went on although the server's version could not be read:\n${text}`);
  assert.match(text, /could not read the server's version/i, text);
  assert.match(text, /Nothing was changed\./, text);
  assert.equal(await rolesAndSchemas(), before, 'a role or a schema was made');
  assert.equal(existsSync(join(run.dir, 'config.json')), false, 'init wrote a configuration');
  assert.equal(existsSync(run.client), false, 'init wrote a client file');
});

test("PG-C2-02 (C2): with server_version_num unreadable, serve does not start", async () => {
  const made = await init('srvblank');
  assert.equal(made.result.code, 0, said(made.result));
  proxy.set({ blank: versionNum });
  try {
    const refused = await serveRefused(made.dir, made.port);
    assert.ok(typeof refused.code === 'number' && refused.code !== 0, `serve did not exit with a failure: ${refused.code}\n${refused.output}`);
    assert.match(refused.output, /version/i, `serve does not say it is about the server's version:\n${refused.output}`);
  } finally {
    proxy.set({});
  }
});

test(`PG-C2-03 (C2): with the login version naming another major version (${STALE}) than server_version_num, init refuses and names both; nothing was changed`, async () => {
  const before = await rolesAndSchemas();
  proxy.set({ login: STALE });
  let run;
  try {
    run = await init('stale');
  } finally {
    proxy.set({});
  }
  const text = said(run.result);
  assert.notEqual(run.result.code, 0, `init went on although the login said ${STALE} and the server is ${versionNum}:\n${text}`);
  // The refusal itself (on standard error) names both; the Database section printed before it does not count.
  const refusal = run.result.stderr.trim() ? unwrapped(run.result.stderr) : text;
  assert.ok(refusal.includes(STALE), `the login version ${STALE} is not named:\n${text}`);
  assert.match(refusal, realVersion(), `the server's version (${versionNum}) is not named in the refusal:\n${text}`);
  assert.equal(await rolesAndSchemas(), before, 'a role or a schema was made');
  assert.equal(existsSync(join(run.dir, 'config.json')), false, 'init wrote a configuration');
  assert.equal(existsSync(run.client), false, 'init wrote a client file');
});

test(`PG-C2-04 (C2): with the login version naming another major version (${STALE}) than server_version_num, serve does not start, and names both`, async () => {
  const made = await init('srvstale');
  assert.equal(made.result.code, 0, said(made.result));
  proxy.set({ login: STALE });
  try {
    const refused = await serveRefused(made.dir, made.port);
    assert.ok(typeof refused.code === 'number' && refused.code !== 0, `serve did not exit with a failure: ${refused.code}\n${refused.output}`);
    assert.ok(refused.output.includes(STALE), `the login version ${STALE} is not named:\n${refused.output}`);
    assert.match(refused.output, realVersion(), `the server's version (${versionNum}) is not named:\n${refused.output}`);
  } finally {
    proxy.set({});
  }
});

test(
  'PG-C2-05 (C2): with no login version, or a stale one, on a later session, a setting granted to everyone is still reported or the call is refused; it is never silently missing',
  { skip: skipBefore(15, 'grants on settings (GRANT SET ON PARAMETER)') },
  async () => {
    await su.query('GRANT SET ON PARAMETER session_replication_role TO PUBLIC');
    try {
      const made = await init('later');
      assert.equal(made.result.code, 0, said(made.result));
      assert.match(made.result.stdout, /session_replication_role/, `init does not report the setting granted to everyone:\n${made.result.stdout}`);
      const server = await startServer({ cwd: project, dir: made.dir, port: made.port, env: { CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '1' } });
      try {
        assert.match(server.output(), /session_replication_role/, `serve does not report the setting at start:\n${server.output()}`);
        const agent = await connectAgent(server.base, tokenIn(made.client));
        try {
          const missing: string[] = [];
          for (const [what, mode] of [
            ['no login version', { login: 'drop' }],
            [`the login version ${STALE}`, { login: STALE }],
          ] as const) {
            // First a session as the server tells it: the check finds the setting.
            proxy.set({});
            const plain = await agent.raw('read', { sql: 'SELECT v FROM public.t ORDER BY id' });
            assert.equal(plain.isError, false, plain.text.slice(0, 300));
            assert.match((await agent.raw('describe', {})).text, /session_replication_role/, 'describe does not report the setting before the case');
            proxy.set(mode);
            try {
              const before = proxy.accepted;
              for (const [call, args] of [
                ['read', { sql: 'SELECT v FROM public.t ORDER BY id' }],
                ['propose', { table: 'public.t', reason: `A change in a session with ${what}.`, operations: [{ key: { id: '1' }, set: { v: 'uno' } }] }],
              ] as const) {
                const answer = await agent.raw(call, args);
                if (answer.isError) continue; // refused: what the ruling asks for
                const described = await agent.raw('describe', {});
                if (described.isError) continue;
                if (!/session_replication_role/.test(described.text)) missing.push(`${what}: ${call} went through, and describe no longer reports the setting granted to everyone: ${described.text.slice(0, 600)}`);
              }
              assert.ok(proxy.accepted > before, `${what}: Chopmark opened no new session through the proxy`);
            } finally {
              proxy.set({});
            }
          }
          assert.deepEqual(missing, []);
        } finally {
          await agent.close();
        }
      } finally {
        await server.stop();
      }
    } finally {
      await su.query('REVOKE SET ON PARAMETER session_replication_role FROM PUBLIC');
    }
  },
);
