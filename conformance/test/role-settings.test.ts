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
//
// Rulings F3, F5 and F6 (Addendum 6; re-check findings P3R-3, P3R-5, P3R-7 and P3R-10), written by
// the test author before the build of that pass:
//
//   PG-F3-01  statement_timeout = '1ms' on the writer, then (PG-F3-02) on the reader: serve start,
//             and a propose while serve runs, are refused with a message that names the role, says
//             that a setting on the role can cause this, and gives the statement that lists the
//             role's settings (a SELECT that, run, shows statement_timeout) and the statement that
//             removes them; or, where the check was not stopped, C3's refusal that names the
//             setting and the statement that removes it. Once the removing statement is run, serve
//             starts and the propose works.
//   PG-F5-03  a setting on the writer in a database whose name holds a zero-width space, two tag
//             characters and a bidi control (U+202E): serve start's refusal, and the refusal of a
//             propose sent to the agent, show none of those characters as itself (in the text a
//             token; in the statement a U&"..." escape), and the printed statement, run, removes
//             the setting
//   PG-F6-01  settings only a superuser may reset (log_statement, log_min_messages, and two custom
//             settings whose names are not plain), set on both roles by a superuser; init --replace
//             by the operator, who is not a superuser: init names each setting, says it is still
//             there, does not claim it removed it, says "A superuser can run" and not "An
//             administrator can run", and prints no fix line twice; the printed statements, run by a
//             superuser, remove them all, and init --replace then succeeds
//   PG-F6-02  (ruling G3 of Addendum 7) log_statement, which only a superuser may reset, on the
//             writer: at serve start and at a propose while serve runs, the fix says "A superuser",
//             not "An administrator"; run by a superuser it removes the setting, and then serve
//             starts and the propose works. Where the operator can reset a setting (PG-C3-04, -05),
//             "An administrator" may stay.
//   PG-F6-04  init --replace on existing roles: the summary of its SQL says that it removes the
//             roles' own settings and limits
//
// Before that build: PG-F3-01 and -02 fail on every version (serve start: "canceling statement due
// to statement timeout"; the propose too on some runs); PG-F5-03 fails on every version (the
// statement holds the zero-width space and the tag characters as themselves, and the agent's text
// U+202E); PG-F6-01 fails on every version ("An administrator can run:", and "ALTER ROLE ... RESET
// ALL;" printed twice); PG-F6-02 fails on every version ("An administrator can remove that");
// PG-F6-04 fails on every version (no such line).

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { Browser, connectAgent, runCli, startServer, waitFor, type Agent, type CliResult, type RunningServer } from './helpers/chopmark.ts';
import { APP_OWNER, APP_OWNER_PASSWORD, createAppDatabase, freePort, startCluster, textTypes, type Cluster } from './helpers/cluster.ts';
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
  /** The operator's connection string, when it is not the one for the database app. */
  url?: string;
}

const said = (result: CliResult) => unwrapped(result.stdout + result.stderr);

function initArgs(setup: Setup): string[] {
  return ['init', '--dir', setup.dir, '--role-prefix', setup.prefix, '--tables', 'public.t', '--port', String(setup.port), '--approver', 'test reviewer', '--client', 'claude', '--client-config', setup.client, '--apply'];
}

function runInit(setup: Setup, extra: string[] = []): Promise<CliResult> {
  return runCli([...initArgs(setup), ...extra], { cwd: project, env: { CHOPMARK_DATABASE_URL: setup.url ?? appUrl, CHOPMARK_PASSPHRASE: PASSPHRASE } });
}

/** A first init with a role prefix of its own (on the database app, or on `url`); it must succeed. */
async function fresh(prefix: string, url?: string): Promise<Setup> {
  const setup = { prefix, dir: join(project, prefix), port: await freePort(), client: join(project, `${prefix}.mcp.json`), url };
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

/** A role's name as a word of its own. */
const word = (name: string) => new RegExp(`(?<![\\w$])${name}(?![\\w$])`);

/** The sentences of a text (wrapped lines joined): split after a full stop followed by space. */
const sentences = (text: string) => unwrapped(text).split(/(?<=\.)\s+/);

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** A name in a statement: plain, quoted, or quoted with Unicode escapes (U&"..."). */
const NAME = String.raw`(?:U&"(?:[^"]|"")*"(?:\s+UESCAPE\s+'[^']')?|"(?:[^"]|"")+"|[a-z_][a-z0-9_$]*)`;

/** Each statement in a text that removes settings of a role: ALTER ROLE <role> [IN DATABASE <db>] RESET <setting or ALL>. */
const RESETS = new RegExp(String.raw`ALTER ROLE\s+${NAME}(?:\s+IN DATABASE\s+${NAME})?\s+RESET\s+(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_.]*)\s*;?`, 'g');

/**
 * Runs the statements a refusal gave, as a superuser, each on its own; a statement that fails is a
 * problem. With none given, runs `fallback`, so that the case goes on. What was run, as text.
 */
async function runGiven(given: string[], fallback: string, problems: string[], where: string): Promise<string> {
  for (const statement of given) {
    try {
      await su.query(statement);
    } catch (error) {
      problems.push(`${where}: ${statement}, run by a superuser, failed: ${String(error)}`);
    }
  }
  if (given.length === 0) await su.query(fallback);
  return (given.length > 0 ? given : [fallback]).join(' ');
}

/**
 * serve started on a configuration expected not to start: whether it was refused (one that starts
 * is stopped), its output from its first "chopmark:" line on, and all it said.
 */
async function serveRefusal(setup: Setup): Promise<{ refused: boolean; output: string; all: string }> {
  try {
    const server = await startServer({ cwd: project, dir: setup.dir, port: setup.port });
    const output = server.output();
    await server.stop();
    return { refused: false, output, all: output };
  } catch (error) {
    const e = error as { code?: number | null; output?: string };
    if (e.output === undefined) throw error;
    const at = e.output.indexOf('chopmark:');
    return { refused: typeof e.code === 'number' && e.code !== 0, output: at >= 0 ? e.output.slice(at) : e.output, all: e.output };
  }
}

/**
 * What a refusal lacks, when statement_timeout on `role` stopped the check (ruling F3): the role,
 * that a setting on the role can cause this, a statement that lists the role's settings (a SELECT
 * that, run by a superuser, shows statement_timeout), and one that removes them. A refusal that
 * names the setting itself, with a statement that removes it, is ruling C3's, and is right too.
 * The removing statements it gives.
 */
async function timeoutRefusal(text: string, role: string, where: string): Promise<{ problems: string[]; removing: string[] }> {
  const flat = unwrapped(text);
  const problems: string[] = [];
  if (!word(role).test(flat)) problems.push(`${where} does not name the role ${role}`);
  const removing = [...flat.matchAll(RESETS)].map((m) => m[0]).filter((s) => word(role).test(s));
  if (removing.length === 0) problems.push(`${where} gives no statement that removes ${role}'s settings (ALTER ROLE ${role} ... RESET ...)`);
  const namesIt = /\bstatement_timeout\b/.test(flat) && removing.some((s) => /\bRESET\s+(?:"?statement_timeout"?|ALL)\b/.test(s));
  if (!namesIt) {
    if (!/\bsettings?\b/i.test(flat)) problems.push(`${where} does not say that a setting on the role can cause this`);
    let listed = false;
    for (const statement of [...flat.matchAll(/\bSELECT\b[^;]*\bFROM\b[^;]*;/gi)].map((m) => m[0])) {
      try {
        if (JSON.stringify((await su.query(statement)).rows).includes('statement_timeout')) listed = true;
      } catch (error) {
        problems.push(`${where}: ${statement}, run by a superuser, failed: ${String(error)}`);
      }
    }
    if (!listed) problems.push(`${where} gives no statement that lists ${role}'s settings (a SELECT that, run, shows statement_timeout)`);
  }
  return { problems: problems.map((p) => `${p}: ${flat.slice(0, 900)}`), removing };
}

for (const [n, kind] of [
  [1, 'writer'],
  [2, 'reader'],
] as const) {
  test(`PG-F3-0${n} (F3): statement_timeout = '1ms' on the ${kind}: serve start, and a propose while serve runs, are refused, saying that a setting on the role can cause this, with the statement that lists the role's settings and the one that removes them; once that is run, serve starts and the propose works`, async () => {
    const prefix = `tm${kind[0]}`;
    const role = `${prefix}_${kind}`;
    const setup = await fresh(prefix);
    const timeout = `ALTER ROLE ${role} SET statement_timeout = '1ms'`;
    const fallback = `ALTER ROLE ${role} RESET ALL`;
    const problems: string[] = [];
    await su.query(timeout);
    const start = await serveRefusal(setup);
    if (!start.refused) {
      problems.push(`serve started although ${role} has statement_timeout = 1ms:\n${start.output}`);
    } else {
      const found = await timeoutRefusal(start.output, role, 'the refusal at serve start');
      problems.push(...found.problems);
      const ran = await runGiven(found.removing, fallback, problems, 'serve start');
      const left = await settingsOf(prefix);
      if (left.length > 0) problems.push(`after ${ran}, the roles still have settings: ${left.join('; ')}`);
    }
    await su.query(fallback);
    await withServe(setup, async (_server, agent) => {
      await su.query(timeout);
      const proposed = await agent.raw('propose', { table: 'public.t', reason: 'While the timeout is there.', operations: [{ key: { id: '1' }, set: { v: 'uno' } }] });
      if (!proposed.isError) {
        problems.push(`propose was not refused although ${role} has statement_timeout = 1ms: ${proposed.text.slice(0, 300)}`);
      } else {
        const found = await timeoutRefusal(proposed.text, role, 'the refusal of propose');
        problems.push(...found.problems);
        const ran = await runGiven(found.removing, fallback, problems, 'propose');
        const left = await settingsOf(prefix);
        if (left.length > 0) problems.push(`after ${ran}, the roles still have settings: ${left.join('; ')}`);
      }
      await su.query(fallback);
      const again = await agent.raw('propose', { table: 'public.t', reason: 'After the timeout was removed.', operations: [{ key: { id: '1' }, set: { v: 'one again' } }] });
      if (again.isError) problems.push(`after the setting was removed, propose was refused: ${again.text.slice(0, 300)}`);
    });
    assert.deepEqual(problems, []);
  });
}

// A database whose name holds a zero-width space, two tag characters and a bidi control (U+202E).
const ODD_DB = `set​db${String.fromCodePoint(0xe0041, 0xe0042)}‮x`;
const ODD_DB_TOKENS = ['<U+200B>', '<U+E0041>', '<U+E0042>', '<U+202E>'];
/** A character that does not show, as itself: a zero-width or other invisible format character, a bidi control, a tag character. */
const UNSEEN = /[​-‏‪-‮⁠-⁤⁦-⁩﻿]|[\u{E0000}-\u{E007F}]/u;
/** A text with each such character written as <raw U+XXXX>, for the test's own messages. */
const visible = (text: string) => text.replace(new RegExp(UNSEEN.source, 'gu'), (c) => `<raw U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}>`);

test('PG-F5-03 (F5): a setting on the writer in a database whose name holds characters that do not show: serve start\'s refusal and the refusal sent to the agent write each as a token in the text and as a U&"..." escape in the statement; the printed statement, run, removes the setting', async () => {
  await su.query(`CREATE DATABASE ${quoteIdent(ODD_DB)} OWNER ${APP_OWNER}`);
  const owner = new pg.Client({ host: '127.0.0.1', port: cluster.port, user: APP_OWNER, password: APP_OWNER_PASSWORD, database: ODD_DB, types: textTypes });
  owner.on('error', () => {});
  await owner.connect();
  try {
    await owner.query(SCHEMA);
  } finally {
    await owner.end();
  }
  const url = `postgres://${encodeURIComponent(APP_OWNER)}:${encodeURIComponent(APP_OWNER_PASSWORD)}@127.0.0.1:${cluster.port}/${encodeURIComponent(ODD_DB)}`;
  const setup = await fresh('odb', url);
  const role = 'odb_writer';
  const setting = `ALTER ROLE ${role} IN DATABASE ${quoteIdent(ODD_DB)} SET synchronous_commit = off`;
  const fallback = `ALTER ROLE ${role} IN DATABASE ${quoteIdent(ODD_DB)} RESET ALL`;
  const problems: string[] = [];
  const examine = async (text: string, where: string) => {
    if (UNSEEN.test(text)) problems.push(`${where} holds a character that does not show as itself (each written here as <raw U+XXXX>): ${visible(text.slice(0, 900))}`);
    const flat = unwrapped(text);
    for (const token of ODD_DB_TOKENS) if (!flat.includes(token)) problems.push(`${where} does not write ${token} in the database's name: ${visible(flat.slice(0, 900))}`);
    const given = [...flat.matchAll(RESETS)].map((m) => m[0]).filter((s) => word(role).test(s));
    if (!given.some((s) => /\bIN DATABASE\s+U&"/.test(s))) problems.push(`${where} gives no statement with the database's name as a U&"..." escape: ${visible(JSON.stringify(given))}`);
    const ran = await runGiven(given, fallback, problems, where);
    const left = await settingsOf('odb');
    if (left.length > 0) problems.push(`${where}: after ${visible(ran)}, the roles still have settings: ${visible(left.join('; '))}`);
    await su.query(fallback);
  };
  await su.query(setting);
  const start = await serveRefusal(setup);
  if (!start.refused) problems.push(`serve started although ${role} has a setting of its own:\n${visible(start.output)}`);
  else await examine(start.all, "serve start's output");
  await su.query(fallback);
  await withServe(setup, async (_server, agent) => {
    await su.query(setting);
    const proposed = await agent.raw('propose', { table: 'public.t', reason: 'While the setting is there.', operations: [{ key: { id: '1' }, set: { v: 'uno' } }] });
    if (!proposed.isError) problems.push(`propose was not refused although ${role} has a setting of its own: ${proposed.text.slice(0, 300)}`);
    else await examine(proposed.text, 'the refusal of propose');
    const again = await agent.raw('propose', { table: 'public.t', reason: 'After the setting was removed.', operations: [{ key: { id: '1' }, set: { v: 'one again' } }] });
    if (again.isError) problems.push(`after the setting was removed, propose was refused: ${visible(again.text.slice(0, 300))}`);
  });
  assert.deepEqual(problems, []);
});

/** The paragraph under "To fix": its lines, from the heading to the next line at column 0. */
function fixLines(output: string): string[] {
  const lines = output.split('\n');
  const at = lines.findIndex((l) => l.trim() === 'To fix');
  if (at < 0) return [];
  const rest: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (/^\S/.test(line)) break;
    rest.push(line);
  }
  return rest;
}

/** Settings only a superuser may reset, as set below, and as Chopmark names them. */
const SUPER_ONLY = ['log_statement', 'log_min_messages', 'MyExt.Odd', 'Up.Case'];

test('PG-F6-01 (F6): settings only a superuser may reset, set on the roles by a superuser; init --replace by the operator, who is not one: init names each, says it is still there, does not claim it removed it, says "A superuser can run" (not "An administrator can run"), prints no fix line twice; the statements, run by a superuser, remove them, and init --replace then succeeds', async () => {
  const setup = await fresh('sup');
  await su.query(`
    ALTER ROLE sup_writer SET log_statement = 'all';
    ALTER ROLE sup_writer IN DATABASE app SET log_min_messages = 'debug1';
    ALTER ROLE sup_reader SET "MyExt.Odd" = '1';
    ALTER ROLE sup_reader SET "Up.Case" = '1';
  `);
  assert.equal((await settingsOf('sup')).length, 3, 'the state the case is about');
  const replaced = await runInit(setup, ['--replace']);
  const output = replaced.stdout + replaced.stderr;
  const refusal = unwrapped(replaced.stderr.trim() ? replaced.stderr : output);
  const problems: string[] = [];
  if (replaced.code === 0) problems.push('init --replace succeeded although the roles keep settings the operator cannot reset (ruling C3)');
  for (const setting of SUPER_ONLY) if (!refusal.includes(setting)) problems.push(`init does not name the setting ${setting}`);
  if (!/\b(?:could not|cannot|can't|did not) (?:reset|remove)\b|\bstill\b|\bremains?\b|\bleft in place\b/i.test(refusal)) problems.push('init does not say that the settings are still there');
  const claims = sentences(output).filter(
    (s) => (SUPER_ONLY.some((name) => s.includes(name)) || /\ball\b[^.]*\bsettings\b/i.test(s)) && /\b(?:removed|were reset|was reset|has reset|have been reset|has been reset|are gone|is gone)\b/i.test(s) && !/\bnot\b|\bcannot\b|\bcan't\b/i.test(s),
  );
  if (claims.length > 0) problems.push(`init claims it removed what it could not: ${JSON.stringify(claims)}`);
  const fix = fixLines(output);
  const fixText = unwrapped(fix.join('\n'));
  if (!/\bA superuser can run\b/.test(fixText)) problems.push(`"To fix" does not say "A superuser can run": ${JSON.stringify(fixText)}`);
  if (/\bAn administrator can run\b/.test(unwrapped(output))) problems.push('init says "An administrator can run", where only a superuser can');
  const printed = fix.map((l) => l.trim()).filter(Boolean);
  const twice = printed.filter((l, i) => printed.indexOf(l) !== i);
  if (twice.length > 0) problems.push(`"To fix" prints these lines more than once: ${JSON.stringify([...new Set(twice)])}`);
  // As said: a superuser can run them, and they remove every setting; then init goes through.
  const statements = printed.filter((l) => /^(?:ALTER|REVOKE|GRANT|DROP|RESET)\b.*;$/.test(l));
  for (const statement of statements) {
    try {
      await su.query(statement);
    } catch (error) {
      problems.push(`${statement}, run by a superuser, failed: ${String(error)}`);
    }
  }
  const left = await settingsOf('sup');
  if (left.length > 0) problems.push(`after a superuser ran ${JSON.stringify(statements)}, the roles still have settings: ${left.join('; ')}`);
  await su.query('ALTER ROLE sup_writer RESET ALL; ALTER ROLE sup_writer IN DATABASE app RESET ALL; ALTER ROLE sup_reader RESET ALL;');
  const again = await runInit(setup, ['--replace']);
  if (again.code !== 0) problems.push(`init --replace failed once the settings were gone:\n${said(again)}`);
  assert.deepEqual(problems, [], `${problems.join('\n')}\n\ninit said:\n${output}`);
});

test('PG-F6-02 (F6 a, G3): a setting only a superuser may reset (log_statement), on the writer: at serve start and at a propose while serve runs, the fix says "A superuser", not "An administrator"; the statements, run by a superuser, remove it, and then serve starts and the propose works', async () => {
  const setup = await fresh('sus');
  const role = 'sus_writer';
  const setting = `ALTER ROLE ${role} SET log_statement = 'all'`;
  const fallback = `ALTER ROLE ${role} RESET ALL`;
  await su.query(setting);
  // The state the case is about: the operator cannot reset it.
  const operator = await cluster.connect('app', APP_OWNER, APP_OWNER_PASSWORD);
  try {
    await assert.rejects(operator.query(`ALTER ROLE ${role} RESET log_statement`), /permission denied/, `the state the case is about: ${APP_OWNER} cannot reset log_statement`);
  } finally {
    await operator.end();
  }
  const problems: string[] = [];
  const examine = async (text: string, where: string) => {
    const flat = unwrapped(text);
    if (!/\bA superuser\b/.test(flat)) problems.push(`${where} does not say "A superuser": ${flat.slice(0, 800)}`);
    if (/\bAn administrator\b/i.test(flat)) problems.push(`${where} says "An administrator", though only a superuser can reset log_statement: ${flat.slice(0, 800)}`);
    const given = [...flat.matchAll(RESETS)].map((m) => m[0]).filter((s) => word(role).test(s));
    if (given.length === 0) problems.push(`${where} gives no statement that removes the setting: ${flat.slice(0, 800)}`);
    const ran = await runGiven(given, fallback, problems, where);
    const left = await settingsOf('sus');
    if (left.length > 0) problems.push(`${where}: after a superuser ran ${ran}, the roles still have settings: ${left.join('; ')}`);
    await su.query(fallback);
  };
  const start = await serveRefusal(setup);
  if (!start.refused) problems.push(`serve started although ${role} has log_statement set:\n${start.output}`);
  else await examine(start.output, "serve start's refusal");
  await withServe(setup, async (_server, agent) => {
    await su.query(setting);
    const proposed = await agent.raw('propose', { table: 'public.t', reason: 'While log_statement is set on the writer.', operations: [{ key: { id: '2' }, set: { v: 'dos' } }] });
    if (!proposed.isError) problems.push(`propose was not refused although ${role} has log_statement set: ${proposed.text.slice(0, 300)}`);
    else await examine(proposed.text, 'the refusal of propose');
    const again = await agent.raw('propose', { table: 'public.t', reason: 'After the setting was removed.', operations: [{ key: { id: '2' }, set: { v: 'two again' } }] });
    if (again.isError) problems.push(`after the setting was removed, propose was refused: ${again.text.slice(0, 300)}`);
  });
  assert.deepEqual(problems, []);
});

/** The summary of init's SQL: the lines that start with "- " under the heading SQL, wrapped lines joined. */
function sqlSummary(stdout: string): string[] {
  const lines = stdout.split('\n');
  const at = lines.findIndex((l) => l.trim() === 'SQL');
  if (at < 0) return [];
  const items: string[] = [];
  let open = false;
  for (const line of lines.slice(at + 1)) {
    if (line.trim() === '') break;
    if (/^\s+- /.test(line)) {
      items.push(line.trim().slice(2));
      open = true;
    } else if (open && /^\s{4,}\S/.test(line)) {
      items[items.length - 1] += ` ${line.trim()}`;
    } else {
      open = false;
    }
  }
  return items;
}

test('PG-F6-04 (F6): init --replace on existing roles: the summary of its SQL says that it removes the roles\' own settings and limits', async () => {
  const setup = await fresh('sumry');
  const replaced = await runInit(setup, ['--replace']);
  assert.equal(replaced.code, 0, said(replaced));
  const items = sqlSummary(replaced.stdout);
  assert.ok(items.length > 0, `no summary under the heading SQL:\n${replaced.stdout}`);
  assert.ok(
    items.some((item) => /\bsettings?\b/i.test(item) && /\blimits?\b/i.test(item) && /\b(?:remove|removes|reset|resets|clear|clears|take|takes|drop|drops)\b/i.test(item)),
    `no line of the summary says that init removes the roles' own settings and limits: ${JSON.stringify(items)}`,
  );
});
