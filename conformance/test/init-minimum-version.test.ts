// Ruling A1 (Addendum 1 of P3-rulings-postgres-13-15.md): the minimum is Postgres 14. On 13
// every init failed, in this build and in release 0.3.0, because the table read asks for
// catalog columns that came in 14. init refuses a server older than 14 with a sentence that
// names the version it found, says that 14 or later is needed, and says that nothing was
// changed. Written by the test author before the build.
//
//   PG-A1-01  init against a server older than 14: refused, and nothing is changed
//
// The case runs only on a server older than 14. On 14 and later it is skipped by design: there
// is no older server to refuse. CI runs this file alone on Postgres 13 (job "postgres-13" in
// .github/workflows/ci.yml), and checks there that the case ran.
//
// Before the build it fails on 13: init does not say which version it found or what it needs.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { runCli } from './helpers/chopmark.ts';
import { PG_MAJOR, createAppDatabase, freePort, startCluster, type Cluster } from './helpers/cluster.ts';
import { PASSPHRASE, unwrapped } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id integer PRIMARY KEY, v text);
INSERT INTO t VALUES (1, 'one');
`;

const SKIP = PG_MAJOR >= 14 ? `Postgres ${PG_MAJOR} is supported; the refusal of a server older than 14 is checked on 13 (ruling A1)` : false;

let cluster: Cluster;
let su: pg.Client;
let appUrl: string;
let project: string;

before(async () => {
  if (SKIP) return;
  cluster = await startCluster();
  appUrl = await createAppDatabase(cluster, 'app', SCHEMA);
  su = await cluster.connect('app');
  project = join(cluster.dir, 'project');
  mkdirSync(project);
});

after(async () => {
  await su?.end().catch(() => {});
  cluster?.stop();
});

/** Every role of the cluster and every schema of the database: what init would add to. */
async function rolesAndSchemas(): Promise<string> {
  const roles = await su.query('SELECT rolname::text FROM pg_catalog.pg_roles ORDER BY 1');
  const schemas = await su.query('SELECT nspname::text FROM pg_catalog.pg_namespace ORDER BY 1');
  return JSON.stringify({ roles: roles.rows.map((r) => r.rolname), schemas: schemas.rows.map((r) => r.nspname) });
}

test('PG-A1-01 (A1): init against a server older than Postgres 14 is refused, naming the version it found and the minimum; nothing is changed', { skip: SKIP }, async () => {
  const found = (await su.query('SHOW server_version')).rows[0].server_version as string;
  const before = await rolesAndSchemas();
  const dir = join(project, '.chopmark');
  const client = join(project, '.mcp.json');
  const result = await runCli(
    ['init', '--dir', dir, '--tables', 'public.t', '--port', String(await freePort()), '--approver', 'test reviewer', '--client', 'claude', '--client-config', client, '--apply'],
    { cwd: project, env: { CHOPMARK_DATABASE_URL: appUrl, CHOPMARK_PASSPHRASE: PASSPHRASE } },
  );
  const text = unwrapped(result.stdout + result.stderr);
  assert.notEqual(result.code, 0, `init went on against Postgres ${found}:\n${text}`);
  // The version found: its major number, alone or with the minor one (the server says ${found}).
  assert.match(text, new RegExp(`\\b${PG_MAJOR}(?:\\.\\d+)?\\b`), `the version found (${found}) is not named:\n${text}`);
  assert.match(text, /\b14 or (?:later|newer)\b/, `the minimum, 14, is not named:\n${text}`);
  assert.match(text, /Nothing was changed\./, text);
  // The refusal is init's own, not the error of a catalog read that 13 cannot answer.
  assert.doesNotMatch(text, /stxexprs|rngmultitypid|does not exist/, text);
  // Nothing was changed: no role, no schema "chopmark", no configuration, no client file.
  assert.equal(await rolesAndSchemas(), before, 'a role or a schema was made');
  const chopmark = await su.query("SELECT rolname::text FROM pg_catalog.pg_roles WHERE rolname IN ('chopmark_reader', 'chopmark_writer')");
  assert.deepEqual(chopmark.rows, [], 'a Chopmark role exists');
  assert.equal((await su.query("SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = 'chopmark'")).rowCount, 0, 'the schema "chopmark" exists');
  assert.equal(existsSync(join(dir, 'config.json')), false, 'init wrote a configuration');
  assert.equal(existsSync(client), false, 'init wrote a client file');
});
