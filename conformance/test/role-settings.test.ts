// Rulings C3 and C4 (Addendum 3 of P3-rulings-postgres-13-15.md; audit findings P3A-4 and
// P3A-5a): Chopmark's two roles carry no settings and no limits of their own, and a login the
// server refuses while serve runs is written to serve's log. Written by the test author before the
// build.
//
// C3: init's ALTER ROLE restates CONNECTION LIMIT -1 VALID UNTIL 'infinity', and init resets the
// roles' settings, for all databases and for this database. The roles check (serve start, each
// propose and apply) refuses any row of pg_db_role_setting for either role, for all databases or
// this one, naming the setting and the statement that removes it. On every version.
// C4: serve writes a line to its log when the server refuses a login as either role.
//
//   PG-C3-01  existing roles with a VALID UNTIL in the past: init --replace succeeds, and both roles
//             can log in afterwards
//   PG-C3-02  existing roles with CONNECTION LIMIT 0: the same
//   PG-C3-03  settings on the roles (for all databases, and IN DATABASE): after init --replace
//             they are gone
//   PG-C3-04  a setting made while serve runs: the next propose and apply are refused, naming the
//             role, the setting and the statement that removes it, and nothing is written; once
//             that statement is run, they work
//   PG-C3-05  serve start with a setting on the writer (IN DATABASE): serve does not start, naming
//             the role, the setting and the statement that removes it; once it is run, serve starts
//   PG-C4-03  a login as the writer, then as the reader, refused by the server while serve runs
//             (each password changed behind Chopmark's back): serve's log has a line that says
//             so, naming the role; the agent's call is refused, as before
//
// Each case has a role prefix, data directory and client file of its own, so a case that fails
// leaves the others as they were. Before the build every case fails, on every version: init
// --replace commits and then fails its login check (PG-C3-01, -02), leaves the settings (-03),
// the roles check does not read pg_db_role_setting (-04, -05), and serve says nothing of a refused
// login (PG-C4-03).

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { Browser, connectAgent, runCli, startServer, waitFor, type Agent, type CliResult, type RunningServer } from './helpers/chopmark.ts';
import { createAppDatabase, freePort, startCluster, textTypes, type Cluster } from './helpers/cluster.ts';
import { PASSPHRASE, unwrapped } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id integer PRIMARY KEY, v text);
INSERT INTO t VALUES (1, 'one'), (2, 'two'), (3, 'three');
`;

let cluster: Cluster;
let su: pg.Client;
let appUrl: string;
let project: string;

before(async () => {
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

interface Setup {
  prefix: string;
  dir: string;
  port: number;
  client: string;
}

const said = (result: CliResult) => unwrapped(result.stdout + result.stderr);

function initArgs(setup: Setup): string[] {
  return ['init', '--dir', setup.dir, '--role-prefix', setup.prefix, '--tables', 'public.t', '--port', String(setup.port), '--approver', 'test reviewer', '--client', 'claude', '--client-config', setup.client, '--apply'];
}

function runInit(setup: Setup, extra: string[] = []): Promise<CliResult> {
  return runCli([...initArgs(setup), ...extra], { cwd: project, env: { CHOPMARK_DATABASE_URL: appUrl, CHOPMARK_PASSPHRASE: PASSPHRASE } });
}

/** A first init with a role prefix of its own; it must succeed. */
async function fresh(prefix: string): Promise<Setup> {
  const setup = { prefix, dir: join(project, prefix), port: await freePort(), client: join(project, `${prefix}.mcp.json`) };
  const result = await runInit(setup);
  assert.equal(result.code, 0, `the first init failed:\n${said(result)}`);
  return setup;
}

/** Logs in as each role of a configuration with its password; what failed, as text. */
async function loginFailures(dir: string): Promise<string[]> {
  const config = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
  const failures: string[] = [];
  for (const url of [config.readerUrl, config.writerUrl] as string[]) {
    const client = new pg.Client({ connectionString: url, types: textTypes });
    client.on('error', () => {});
    try {
      await client.connect();
      await client.query('SELECT 1');
    } catch (error) {
      failures.push(`${new URL(url).username}: ${String(error)}`);
    } finally {
      await client.end().catch(() => {});
    }
  }
  return failures;
}

/** The two roles' limits, as the catalog holds them. */
async function limitsOf(prefix: string): Promise<{ role: string; connlimit: string; validuntil: string | null }[]> {
  const rows = await su.query(
    `SELECT rolname::text AS role, rolconnlimit::text AS connlimit, rolvaliduntil::text AS validuntil FROM pg_catalog.pg_roles WHERE rolname IN ($1, $2) ORDER BY 1`,
    [`${prefix}_reader`, `${prefix}_writer`],
  );
  return rows.rows;
}

/** The settings of the two roles (pg_db_role_setting), each as "<role> in <database or all databases>: <setting>". */
async function settingsOf(prefix: string): Promise<string[]> {
  const rows = await su.query(
    `SELECT r.rolname::text AS role, COALESCE(d.datname::text, 'all databases') AS db, pg_catalog.array_to_string(s.setconfig, ', ') AS config
       FROM pg_catalog.pg_db_role_setting s JOIN pg_catalog.pg_roles r ON r.oid = s.setrole LEFT JOIN pg_catalog.pg_database d ON d.oid = s.setdatabase
      WHERE r.rolname IN ($1, $2) ORDER BY 1, 2`,
    [`${prefix}_reader`, `${prefix}_writer`],
  );
  return rows.rows.map((r: { role: string; db: string; config: string }) => `${r.role} in ${r.db}: ${r.config}`);
}

for (const [prefix, what, sql] of [
  ['vu', "a VALID UNTIL in the past", (role: string) => `ALTER ROLE ${role} VALID UNTIL '2000-01-01 00:00:00+00'`],
  ['cl', 'CONNECTION LIMIT 0', (role: string) => `ALTER ROLE ${role} CONNECTION LIMIT 0`],
] as const) {
  test(`PG-C3-0${prefix === 'vu' ? 1 : 2} (C3): existing roles with ${what}: init --replace succeeds, and both roles can log in afterwards`, async () => {
    const setup = await fresh(prefix);
    for (const role of [`${prefix}_reader`, `${prefix}_writer`]) await su.query(sql(role));
    assert.notDeepEqual(await loginFailures(setup.dir), [], 'the state the case is about: the roles cannot log in');
    const replaced = await runInit(setup, ['--replace']);
    assert.equal(replaced.code, 0, said(replaced));
    assert.doesNotMatch(said(replaced), /cannot log in/, said(replaced));
    assert.deepEqual(await loginFailures(setup.dir), [], 'a role cannot log in after init --replace');
    for (const limits of await limitsOf(prefix)) {
      assert.equal(limits.connlimit, '-1', `${limits.role} keeps a connection limit`);
      assert.ok(limits.validuntil === null || limits.validuntil === 'infinity', `${limits.role} is valid only until ${limits.validuntil}`);
    }
  });
}

test('PG-C3-03 (C3): settings on the roles, for all databases and for this database: after init --replace they are gone', async () => {
  const setup = await fresh('rs');
  await su.query(`
    ALTER ROLE rs_writer SET synchronous_commit = off;
    ALTER ROLE rs_writer IN DATABASE app SET synchronous_commit = off;
    ALTER ROLE rs_reader IN DATABASE app SET work_mem = '2MB';
    ALTER ROLE rs_reader SET statement_timeout = '1h';
  `);
  assert.equal((await settingsOf('rs')).length, 4, 'the state the case is about');
  const replaced = await runInit(setup, ['--replace']);
  assert.equal(replaced.code, 0, said(replaced));
  assert.deepEqual(await settingsOf('rs'), [], 'settings of the roles left after init --replace');
});

/**
 * The statement in a message that removes a role's setting: ALTER ROLE <role> [IN DATABASE <db>]
 * RESET <setting or ALL>, or SET <setting> TO DEFAULT.
 */
const RESET = /ALTER ROLE\s+(?:"(?:[^"]|"")+"|[a-z_][a-z0-9_$]*)(?:\s+IN DATABASE\s+(?:"(?:[^"]|"")+"|[a-z_][a-z0-9_$]*))?\s+(?:RESET\s+(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_.]*)|SET\s+(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_.]*)\s*(?:TO|=)\s*DEFAULT)/;
const resetFor = (role: string, setting: string, database?: string) =>
  new RegExp(
    `ALTER ROLE\\s+"?${role}"?${database ? `\\s+IN DATABASE\\s+"?${database}"?` : '(?!\\s+IN DATABASE)'}\\s+(?:RESET\\s+(?:"?${setting}"?|ALL)\\b|SET\\s+"?${setting}"?\\s*(?:TO|=)\\s*DEFAULT\\b)`,
  );

/** What a refusal lacks of the role, the setting and the statement that removes it. */
function refusalProblems(text: string, role: string, setting: string, database: string | undefined, where: string): string[] {
  const problems: string[] = [];
  if (!new RegExp(`\\b${role}\\b`).test(text)) problems.push(`${where} does not name the role ${role}`);
  if (!new RegExp(`\\b${setting}\\b`).test(text)) problems.push(`${where} does not name the setting ${setting}`);
  if (!resetFor(role, setting, database).test(text)) problems.push(`${where} does not give the statement that removes the setting (ALTER ROLE ${role}${database ? ` IN DATABASE ${database}` : ''} RESET ${setting}, or RESET ALL)`);
  return problems.map((p) => `${p}: ${text.slice(0, 800)}`);
}

/** Every text in a JSON value (so that a statement in it is read as written, its quotes not escaped). */
function stringsOf(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(stringsOf);
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(stringsOf);
  return [];
}

async function valueOf(id: number): Promise<string> {
  return (await su.query('SELECT v FROM t WHERE id = $1', [id])).rows[0].v as string;
}

async function appliedCount(change: string): Promise<number> {
  return Number((await su.query('SELECT count(*)::text AS n FROM chopmark.applied WHERE change_id = $1', [change])).rows[0].n);
}

function tokenIn(client: string): string {
  return JSON.parse(readFileSync(client, 'utf8')).mcpServers.chopmark.headers.Authorization.replace(/^Bearer /, '');
}

async function withServe<T>(setup: Setup, run: (server: RunningServer, agent: Agent, browser: Browser) => Promise<T>): Promise<T> {
  const server = await startServer({ cwd: project, dir: setup.dir, port: setup.port });
  try {
    const agent = await connectAgent(server.base, tokenIn(setup.client));
    try {
      return await run(server, agent, await Browser.unlocked(setup.port, PASSPHRASE));
    } finally {
      await agent.close();
    }
  } finally {
    await server.stop();
  }
}

test('PG-C3-04 (C3): a setting made on either role while serve runs: the next propose and apply are refused, naming the role, the setting and the statement that removes it, and nothing is written; once that statement is run, they work', async () => {
  const setup = await fresh('live');
  const problems: string[] = [];
  await withServe(setup, async (_server, agent, browser) => {
    for (const [round, role, setting, value, database, id] of [
      [1, 'live_writer', 'synchronous_commit', 'off', undefined, 1],
      [2, 'live_reader', 'work_mem', "'2MB'", 'app', 2],
    ] as const) {
      // A change proposed before the setting, to approve while it is there.
      const waiting = await agent.call('propose', { table: 'public.t', reason: `Round ${round}: proposed before the setting.`, operations: [{ key: { id: String(id) }, set: { v: `round ${round} early` } }] });
      const before = await valueOf(id);
      await su.query(`ALTER ROLE ${role}${database ? ` IN DATABASE ${database}` : ''} SET ${setting} = ${value}`);
      const where = `round ${round} (${role}${database ? ` in database ${database}` : ''}: ${setting})`;
      const proposed = await agent.raw('propose', { table: 'public.t', reason: `Round ${round}: proposed while the setting is there.`, operations: [{ key: { id: String(id) }, set: { v: `round ${round} during` } }] });
      if (!proposed.isError) problems.push(`${where}: propose was not refused: ${proposed.text.slice(0, 300)}`);
      else problems.push(...refusalProblems(proposed.text, role, setting, database, `${where}: the refusal of propose`));
      assert.equal((await browser.decide(waiting.change_id, 'approve', PASSPHRASE)).status, 303);
      const status = await agent.call('status', { change_id: waiting.change_id });
      if (status.status === 'applied') problems.push(`${where}: the change approved while the setting was there was applied`);
      else problems.push(...refusalProblems(stringsOf(status).join('\n'), role, setting, database, `${where}: the apply's status`));
      if ((await valueOf(id)) !== before) problems.push(`${where}: the row was written`);
      if ((await appliedCount(waiting.change_id)) !== 0) problems.push(`${where}: chopmark.applied has a row for the change`);
      // The statements the refusal gave, run; else the one that removes the setting, so the next round starts clean.
      const given = [...proposed.text.matchAll(new RegExp(RESET.source, 'g'))].map((m) => m[0]);
      const statement = (given.length > 0 ? given : [`ALTER ROLE ${role}${database ? ` IN DATABASE ${database}` : ''} RESET ${setting}`]).join('; ');
      await su.query(statement);
      const after = await settingsOf('live');
      if (after.length > 0) problems.push(`${where}: after ${statement}, the roles still have settings: ${after.join('; ')}`);
      const again = await agent.raw('propose', { table: 'public.t', reason: `Round ${round}: after the setting was removed.`, operations: [{ key: { id: String(id) }, set: { v: `round ${round} after` } }] });
      if (again.isError) {
        problems.push(`${where}: after ${statement}, propose was refused: ${again.text.slice(0, 300)}`);
        continue;
      }
      const change = JSON.parse(again.text).change_id as string;
      assert.equal((await browser.decide(change, 'approve', PASSPHRASE)).status, 303);
      const applied = await agent.call('status', { change_id: change });
      if (applied.status !== 'applied') problems.push(`${where}: after ${statement}, the approved change ended ${applied.status}: ${applied.status_reason}`);
    }
  });
  assert.deepEqual(problems, []);
});

test('PG-C3-05 (C3): serve does not start while either role has a setting of its own, naming the role, the setting and the statement that removes it; once that statement is run, it starts', async () => {
  const setup = await fresh('atstart');
  await su.query('ALTER ROLE atstart_writer IN DATABASE app SET synchronous_commit = off');
  let refusal = '';
  try {
    const server = await startServer({ cwd: project, dir: setup.dir, port: setup.port });
    const output = server.output();
    await server.stop();
    assert.fail(`serve started although atstart_writer has a setting of its own:\n${output}`);
  } catch (error) {
    const e = error as { code?: number | null; output?: string };
    if (e.output === undefined) throw error;
    assert.ok(typeof e.code === 'number' && e.code !== 0, `serve did not exit with a failure: ${e.code}\n${e.output}`);
    refusal = e.output;
  }
  assert.deepEqual(refusalProblems(unwrapped(refusal), 'atstart_writer', 'synchronous_commit', 'app', 'the refusal at serve start'), []);
  const given = [...unwrapped(refusal).matchAll(new RegExp(RESET.source, 'g'))].map((m) => m[0]);
  await su.query(given.join('; '));
  assert.deepEqual(await settingsOf('atstart'), [], `after ${given.join('; ')}, the roles still have settings`);
  const server = await startServer({ cwd: project, dir: setup.dir, port: setup.port });
  await server.stop();
});

test('PG-C4-03 (C4): a login as either role refused by the server while serve runs (its password changed behind Chopmark\'s back): serve\'s log has a line that says so, naming the role; the agent\'s call is refused', async () => {
  const setup = await fresh('pw');
  const problems: string[] = [];
  await withServe(setup, async (server, agent) => {
    for (const [role, call, args] of [
      ['pw_writer', 'propose', { table: 'public.t', reason: 'After the password was changed.', operations: [{ key: { id: '3' }, set: { v: 'tres' } }] }],
      ['pw_reader', 'read', { sql: 'SELECT v FROM public.t ORDER BY id' }],
    ] as const) {
      const mark = server.output().length;
      await su.query(`ALTER ROLE ${role} PASSWORD 'changed-behind-chopmarks-back'`);
      const answer = await agent.raw(call, args);
      if (!answer.isError) problems.push(`${role}: the ${call} was not refused: ${answer.text.slice(0, 300)}`);
      const said = () => server.output().slice(mark).split('\n').filter((l) => new RegExp(`\\b${role}\\b`).test(l) && /log(?:ged)? ?in|login|connect|authenticat/i.test(l));
      try {
        await waitFor(`a line in serve's log about the refused login as ${role}`, async () => said().length > 0, 5000);
      } catch {
        problems.push(`${role}: serve's log has no line that says the server refused a login as ${role}; it said after the change:\n${server.output().slice(mark)}`);
      }
      // The password Chopmark holds, given back, so the next round is about the other role alone.
      const config = JSON.parse(readFileSync(join(setup.dir, 'config.json'), 'utf8'));
      const url = new URL(role.endsWith('_writer') ? config.writerUrl : config.readerUrl);
      await su.query(`ALTER ROLE ${role} PASSWORD '${decodeURIComponent(url.password).replaceAll("'", "''")}'`);
    }
  });
  assert.equal((await su.query('SELECT v FROM t WHERE id = 3')).rows[0].v, 'three', 'the row was written');
  assert.deepEqual(problems, []);
});
