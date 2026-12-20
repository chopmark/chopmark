// Ruling A3 (Addendum 1 of P3-rulings-postgres-13-15.md): a schema where everyone (PUBLIC) may
// CREATE. That is the default for the schema public on Postgres 14, and it stays so in a database
// upgraded from 14. Chopmark's two roles can then create objects there. Chopmark does not change
// the person's schema grants: on every version the privileges review reports each such schema,
// says that the two roles can create objects there, and gives the statement that removes it. It
// is reported, not refused. Written by the test author before the build.
//
//   PG-A3-01  init succeeds, and its report names each such schema, the two roles and the statement
//   PG-A3-02  the roles can create an object in those schemas and nowhere else
//   PG-A3-03  serve's start-up output and describe report it too; read, propose and apply go on
//   PG-A3-04  CREATE granted to everyone while serve runs is reported after the next check, and
//             taken back, is no longer reported; nothing is refused meanwhile
//   PG-A3-05  once the statements are run, no report names those schemas and the roles can create
//             nothing
//
// The state is made by hand: GRANT CREATE ON SCHEMA public TO PUBLIC (already so on 14, the
// default there), and a schema of the application's, "shared", where everyone may use and create.
// The schema "closed" everyone may use but not create in.
//
// What is checked of each report is facts, not a sentence: the paragraph (lines with no blank line
// between them) that gives the statement REVOKE CREATE ON SCHEMA <schema> FROM PUBLIC also names
// the schema, both roles, and says that they can create. describe's granted_to_everyone holds the
// same facts.
//
// Before the build no report says any of this: PG-A3-01, -03 and -04 fail on every version.
// PG-A3-02 states what Postgres does, and PG-A3-05 guards against a report that stays after the
// statements are run; both pass before the build.

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { Browser, connectAgent, runCli, startServer, type Agent, type CliResult, type RunningServer } from './helpers/chopmark.ts';
import { createAppDatabase, freePort, startCluster, textTypes, type Cluster } from './helpers/cluster.ts';
import { PASSPHRASE, tokenFrom, unwrapped } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE chosen (id integer PRIMARY KEY, v text);
INSERT INTO chosen VALUES (1, 'x');
CREATE SCHEMA shared;
GRANT USAGE, CREATE ON SCHEMA shared TO PUBLIC;
CREATE SCHEMA closed;
GRANT USAGE ON SCHEMA closed TO PUBLIC;
`;

// As the cluster's superuser: on Postgres 15 and later the schema public is owned by
// pg_database_owner and everyone may only use it; on 14 everyone may already create there.
const SUPERUSER = 'GRANT CREATE ON SCHEMA public TO PUBLIC';

const ROLES = ['chopmark_reader', 'chopmark_writer'];
const OPEN = ['public', 'shared'];

let cluster: Cluster;
let db: pg.Client;
let appUrl: string;
let project: string;
let dir: string;
let port: number;
let init: CliResult;

before(async () => {
  cluster = await startCluster();
  appUrl = await createAppDatabase(cluster, 'app', SCHEMA, SUPERUSER);
  db = await cluster.connect('app');
  project = join(cluster.dir, 'project');
  mkdirSync(project);
  dir = join(project, '.chopmark');
  port = await freePort();
  init = await runCli(['init', '--dir', dir, '--tables', 'public.chosen', '--port', String(port), '--approver', 'test reviewer', '--client', 'claude', '--client-config', join(project, '.mcp.json'), '--apply'], {
    cwd: project,
    env: { CHOPMARK_DATABASE_URL: appUrl, CHOPMARK_PASSPHRASE: PASSPHRASE },
  });
});

after(async () => {
  await db?.end().catch(() => {});
  cluster?.stop();
});

/** The schemas of the database where everyone may create objects, as Postgres records it. */
async function openSchemas(): Promise<string[]> {
  const rows = await db.query(
    `SELECT n.nspname::text AS name FROM pg_catalog.pg_namespace n CROSS JOIN LATERAL pg_catalog.aclexplode(n.nspacl) x
      WHERE x.grantee = 0 AND x.privilege_type = 'CREATE' ORDER BY 1`,
  );
  return rows.rows.map((r: { name: string }) => r.name);
}

/** The statement that takes CREATE on a schema back from everyone, the name quoted or not. */
const revokeOf = (schema: string) => new RegExp(`REVOKE CREATE ON SCHEMA "?${schema}"? FROM PUBLIC\\b`);

/** The paragraphs of an output (lines with no blank line between them), wrapped lines joined. */
const paragraphs = (output: string) => output.split(/\n[ \t]*\n/).map((p) => unwrapped(p));

/**
 * What is wrong with an output's report on `schema`: the paragraph that gives the statement must
 * also name the schema, each of `roles`, and say that they can create. [] when nothing is.
 */
function reportProblems(output: string, schema: string, roles: string[], where: string): string[] {
  const found = paragraphs(output).find((p) => revokeOf(schema).test(p));
  if (!found) return [`${where} gives no statement that takes CREATE on the schema ${schema} back from everyone`];
  const words = found.replace(new RegExp(revokeOf(schema).source, 'g'), ' ');
  const problems: string[] = [];
  if (!new RegExp(`(?<![\\w.])"?${schema}"?(?!\\w|\\.\\w)`).test(words)) problems.push(`${where} does not name the schema ${schema} beside its statement`);
  for (const role of roles) if (!new RegExp(`\\b${role}\\b`).test(words)) problems.push(`${where} does not name ${role} beside the statement for ${schema}`);
  if (!/\bcreate\b/i.test(words)) problems.push(`${where} does not say that the roles can create objects in ${schema}`);
  return problems.map((p) => `${p}: ${JSON.stringify(found)}`);
}

/** What is wrong with describe's granted_to_everyone about `schema`; [] when nothing is. */
function describeProblems(granted: unknown, schema: string, roles: string[]): string[] {
  const text = JSON.stringify(granted);
  const problems: string[] = [];
  if (!revokeOf(schema).test(text)) problems.push(`describe gives no statement that takes CREATE on the schema ${schema} back from everyone`);
  for (const role of roles) if (!text.includes(role)) problems.push(`describe does not name ${role}`);
  if (!/\bcreate\b/i.test(text.replace(new RegExp(revokeOf(schema).source, 'g'), ' '))) problems.push('describe does not say that the roles can create objects');
  return problems.map((p) => `${p}: ${text}`);
}

/** Whether `client` can create a table in `schema` (in a transaction rolled back, so nothing stays). */
async function canCreateIn(client: pg.Client, schema: string): Promise<boolean> {
  await client.query('BEGIN');
  try {
    await client.query(`CREATE TABLE ${schema}.probe_created (id integer)`);
    return true;
  } catch (error) {
    assert.equal((error as { code?: string }).code, '42501', `not a refusal of permission: ${String(error)}`);
    return false;
  } finally {
    await client.query('ROLLBACK');
  }
}

/** Whether `client` can create a schema (in a transaction rolled back). */
async function canCreateSchema(client: pg.Client): Promise<boolean> {
  await client.query('BEGIN');
  try {
    await client.query('CREATE SCHEMA probe_schema');
    return true;
  } catch (error) {
    assert.equal((error as { code?: string }).code, '42501', `not a refusal of permission: ${String(error)}`);
    return false;
  } finally {
    await client.query('ROLLBACK');
  }
}

/** The reader and the writer of a configuration, logged in with its passwords. */
async function loginRoles(dataDir: string): Promise<pg.Client[]> {
  const config = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8'));
  const clients: pg.Client[] = [];
  for (const url of [config.readerUrl, config.writerUrl]) {
    const client = new pg.Client({ connectionString: url, types: textTypes });
    client.on('error', () => {});
    await client.connect();
    clients.push(client);
  }
  return clients;
}

/** Where each of the roles of `dataDir` can create a table, out of `schemas`, and whether it can create a schema. */
async function whereRolesCreate(dataDir: string, schemas: string[]): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  const clients = await loginRoles(dataDir);
  try {
    for (const client of clients) {
      const role = (await client.query('SELECT current_user::text AS u')).rows[0].u as string;
      out[role] = [];
      for (const schema of schemas) if (await canCreateIn(client, schema)) out[role]!.push(schema);
      if (await canCreateSchema(client)) out[role]!.push('(a new schema)');
    }
  } finally {
    for (const client of clients) await client.end().catch(() => {});
  }
  return out;
}

const ALL_SCHEMAS = ['public', 'shared', 'closed', 'chopmark'];

/** An agent on a serve started for the configuration; both are stopped after `run`. */
async function withServe<T>(env: Record<string, string>, run: (server: RunningServer, agent: Agent) => Promise<T>): Promise<T> {
  const server = await startServer({ cwd: project, dir, port, env });
  try {
    const agent = await connectAgent(server.base, tokenFrom(project));
    try {
      return await run(server, agent);
    } finally {
      await agent.close();
    }
  } finally {
    await server.stop();
  }
}

test('PG-A3-01 (A3): init succeeds where everyone may create in a schema, and its report names each such schema, says the two roles can create objects there, and gives the statement that removes it', async () => {
  assert.deepEqual(await openSchemas(), OPEN, 'the state the case is about');
  assert.equal(init.code, 0, init.stdout + init.stderr);
  const problems = OPEN.flatMap((schema) => reportProblems(init.stdout, schema, ROLES, "init's report"));
  // A schema where everyone may not create is not reported.
  for (const schema of ['closed', 'chopmark']) if (revokeOf(schema).test(unwrapped(init.stdout))) problems.push(`init's report names ${schema}, where everyone may not create`);
  assert.deepEqual(problems, [], `${problems.join('\n')}\n\ninit said:\n${init.stdout}`);
});

test('PG-A3-02 (A3): the two roles can create an object in each schema where everyone may, and nowhere else', async () => {
  assert.equal(init.code, 0, init.stdout + init.stderr);
  assert.deepEqual(await whereRolesCreate(dir, ALL_SCHEMAS), { chopmark_reader: OPEN, chopmark_writer: OPEN });
});

test('PG-A3-03 (A3): serve starts, its start-up output and describe report the same, and a read, a proposal and its apply go through', async () => {
  await withServe({}, async (server, agent) => {
    const problems = OPEN.flatMap((schema) => reportProblems(server.output(), schema, ROLES, "serve's start-up output"));
    const granted = (await agent.call('describe', {})).granted_to_everyone;
    problems.push(...OPEN.flatMap((schema) => describeProblems(granted, schema, ROLES)));
    // Reported, not refused.
    assert.deepEqual((await agent.call('read', { sql: 'SELECT v FROM public.chosen' })).rows, [['x']]);
    const proposal = await agent.call('propose', { table: 'public.chosen', reason: 'Everyone may create in two schemas.', operations: [{ key: { id: '1' }, set: { v: 'y' } }] });
    const browser = await Browser.unlocked(port, PASSPHRASE);
    assert.equal((await browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
    const status = await agent.call('status', { change_id: proposal.change_id });
    assert.equal(status.status, 'applied', status.status_reason);
    assert.deepEqual(problems, [], `${problems.join('\n')}\n\nserve said:\n${server.output()}`);
  });
});

test('PG-A3-04 (A3): CREATE granted to everyone on a schema while serve runs is reported after the next check, and no longer once taken back; nothing is refused meanwhile', async () => {
  await withServe({ CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '1' }, async (_server, agent) => {
    const before = JSON.stringify((await agent.call('describe', {})).granted_to_everyone);
    assert.doesNotMatch(before, revokeOf('closed'), 'reported before the grant');
    await db.query('GRANT CREATE ON SCHEMA closed TO PUBLIC');
    try {
      // The read runs the check (at most every millisecond here), and is not refused.
      const read = await agent.raw('read', { sql: 'SELECT v FROM public.chosen' });
      assert.equal(read.isError, false, read.text.slice(0, 300));
      const granted = (await agent.call('describe', {})).granted_to_everyone;
      assert.deepEqual(describeProblems(granted, 'closed', ROLES), []);
      const proposed = await agent.raw('propose', { table: 'public.chosen', reason: 'After the grant.', operations: [{ key: { id: '1' }, set: { v: 'z' } }] });
      assert.equal(proposed.isError, false, proposed.text.slice(0, 300));
      const browser = await Browser.unlocked(port, PASSPHRASE);
      const change = JSON.parse(proposed.text).change_id as string;
      assert.equal((await browser.decide(change, 'approve', PASSPHRASE)).status, 303);
      const status = await agent.call('status', { change_id: change });
      assert.equal(status.status, 'applied', status.status_reason);
    } finally {
      await db.query('REVOKE CREATE ON SCHEMA closed FROM PUBLIC');
    }
    const read = await agent.raw('read', { sql: 'SELECT v FROM public.chosen' });
    assert.equal(read.isError, false, read.text.slice(0, 300));
    const after = JSON.stringify((await agent.call('describe', {})).granted_to_everyone);
    assert.doesNotMatch(after, revokeOf('closed'), 'still reported after the grant was taken back');
  });
});

test('PG-A3-05 (A3): once the statements are run, serve, describe and a new init no longer report those schemas, and the roles can create nothing', async () => {
  for (const schema of OPEN) await db.query(`REVOKE CREATE ON SCHEMA ${schema} FROM PUBLIC`);
  assert.deepEqual(await openSchemas(), [], 'the state after the statements');
  const problems: string[] = [];
  await withServe({}, async (server, agent) => {
    const granted = JSON.stringify((await agent.call('describe', {})).granted_to_everyone);
    for (const schema of OPEN) {
      if (revokeOf(schema).test(unwrapped(server.output()))) problems.push(`serve's start-up output still reports ${schema}`);
      if (revokeOf(schema).test(granted)) problems.push(`describe still reports ${schema}`);
    }
  });
  const second = join(project, 'second');
  const again = await runCli(['init', '--dir', second, '--role-prefix', 'after', '--tables', 'public.chosen', '--port', String(await freePort()), '--apply'], {
    cwd: project,
    env: { CHOPMARK_DATABASE_URL: appUrl, CHOPMARK_PASSPHRASE: PASSPHRASE },
  });
  assert.equal(again.code, 0, again.stdout + again.stderr);
  for (const schema of OPEN) if (revokeOf(schema).test(unwrapped(again.stdout))) problems.push(`a new init's report still names ${schema}`);
  assert.deepEqual(problems, []);
  assert.deepEqual(await whereRolesCreate(dir, ALL_SCHEMAS), { chopmark_reader: [], chopmark_writer: [] });
  assert.deepEqual(await whereRolesCreate(second, ALL_SCHEMAS), { after_reader: [], after_writer: [] });
});
