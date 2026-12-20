// Rulings C1, C7, C8 and C9 (Addendum 3 of P3-rulings-postgres-13-15.md; audit findings P3A-1,
// P3A-6, P3A-7 and P3A-8): what init, serve and describe say of a schema where everyone (PUBLIC)
// may CREATE. The facts tested in privileges-create.test.ts (the schema, both roles, that they can
// create there, the statement) stay as they are; these cases add to them. Written by the test
// author before the build.
//
//   PG-C1-01  init: the report says that a role whose search path holds the schema can be made to
//             run what the two roles create there, with its own rights; it stands under a heading of
//             its own, not under the sentence about what the roles "can also reach"
//   PG-C1-02  serve's start-up output the same, and describe says it too
//   PG-C7-01  the grant to everyone made by a role other than the schema's owner: the report names
//             the owner and that role, and says who must run what; the printed statements, run as
//             the role it names to run them, remove the grant; then the report no longer names
//             the schema
//   PG-C7-02  the schema public owned by a superuser while the operator is the database's owner
//             (as on Postgres 14): the report names that owner, and the statements, run as the
//             role it names to run them, remove the grant
//
// Who must run the statements, for C7: a role named in a clause of the report that says "run" or
// "take" (for example "helper must run:"), before the first statement on the schema. Each role
// named so runs them, each in a transaction rolled back afterwards; each must remove the grant.
//   PG-C8-01  a schema whose name holds a zero-width space or tag characters: its describe entry
//             lists them in `unseen`, as U+XXXX, as tables and columns do
//   PG-C8-02  init's and serve's output show those characters as tokens, never as the characters
//   PG-C9-01  with no function listed, "The agent's read can call these functions." is not said
//   PG-C9-02  with a function listed, it is (unchanged)
//
// Each state is a database of its own in one cluster (named <state>db), with its own init (role
// prefix <state>, data directory, port, client file):
//   reach     public and "shared" open to everyone for CREATE, and a SECURITY DEFINER function
//             everyone may run, so the section about what the roles can also reach is there too
//   only      only public open to everyone for CREATE; nothing else granted to everyone
//   granted   s2, owned by app_owner, which gave helper CREATE WITH GRANT OPTION; helper granted
//             CREATE to everyone
//   boot      public owned by the superuser root_admin, which granted CREATE to everyone
//   hidden    "zw<U+200B>space" (usable and open) and "tag" followed by six tag characters (open,
//             not usable)
// On Postgres 14 everyone may create in public by default; where public must not be open (granted,
// hidden does not care), the case takes it back first.
//
// Before the build: PG-C1-01, -02, PG-C7-01, -02, PG-C8-01, -02 and PG-C9-01 fail on every
// version. PG-C9-02 passes before and after.

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { connectAgent, runCli, startServer, type Agent, type CliResult, type RunningServer } from './helpers/chopmark.ts';
import { APP_OWNER, APP_OWNER_PASSWORD, createAppDatabase, freePort, startCluster, type Cluster } from './helpers/cluster.ts';
import { PASSPHRASE, unwrapped } from './helpers/scenario.ts';

const CHOSEN = `
CREATE TABLE chosen (id integer PRIMARY KEY, v text);
INSERT INTO chosen VALUES (1, 'x');
`;

const HELPER = 'helper';
const HELPER_PASSWORD = 'helper-password-for-tests';
const ROOT = 'root_admin';
const ROOT_PASSWORD = 'root-admin-password-for-tests';

const ZW = 'zw​space';
const TAGS = [0xe0049, 0xe0047, 0xe004e, 0xe004f, 0xe0052, 0xe0045];
const TAG = 'tag' + String.fromCodePoint(...TAGS);
const code = (cp: number) => `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
const HIDDEN: [string, string[]][] = [
  [ZW, [code(0x200b)]],
  [TAG, TAGS.map(code)],
];
/** A character the terminal must not print as itself: the zero-width space, and the tag characters. */
const RAW = /[​]|[\u{E0000}-\u{E007F}]/u;

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`;

interface Setup {
  database: string;
  url: string;
  prefix: string;
  dir: string;
  port: number;
  client: string;
  init: CliResult;
}

let cluster: Cluster;
let su: pg.Client;
let project: string;
const setups: Record<string, Setup> = {};

/** A database for one state, and init on it with a role prefix of its own. */
async function setUp(database: string, schema: string, superuser: string, prefix: string, afterwards?: () => Promise<void>): Promise<Setup> {
  const url = await createAppDatabase(cluster, database, schema, superuser);
  if (afterwards) await afterwards();
  const dir = join(project, prefix);
  const client = join(project, `${prefix}.mcp.json`);
  const port = await freePort();
  const init = await runCli(['init', '--dir', dir, '--role-prefix', prefix, '--tables', 'public.chosen', '--port', String(port), '--approver', 'test reviewer', '--client', 'claude', '--client-config', client, '--apply'], {
    cwd: project,
    env: { CHOPMARK_DATABASE_URL: url, CHOPMARK_PASSPHRASE: PASSPHRASE },
  });
  return { database, url, prefix, dir, port, client, init };
}

before(async () => {
  cluster = await startCluster();
  su = await cluster.connect();
  await su.query(`CREATE ROLE ${HELPER} LOGIN PASSWORD '${HELPER_PASSWORD}'`);
  await su.query(`CREATE ROLE ${ROOT} LOGIN SUPERUSER PASSWORD '${ROOT_PASSWORD}'`);
  project = join(cluster.dir, 'project');
  mkdirSync(project);
  setups.reach = await setUp(
    'reachdb',
    `${CHOSEN}
     CREATE SCHEMA shared;
     GRANT USAGE, CREATE ON SCHEMA shared TO PUBLIC;
     CREATE FUNCTION public.peek() RETURNS integer LANGUAGE sql SECURITY DEFINER AS 'SELECT 1';`,
    'GRANT CREATE ON SCHEMA public TO PUBLIC',
    'reach',
  );
  setups.only = await setUp('onlydb', CHOSEN, 'GRANT CREATE ON SCHEMA public TO PUBLIC', 'only');
  setups.granted = await setUp(
    'granteddb',
    `${CHOSEN}
     CREATE SCHEMA s2;
     GRANT CREATE ON SCHEMA s2 TO ${HELPER} WITH GRANT OPTION;`,
    'REVOKE CREATE ON SCHEMA public FROM PUBLIC',
    'granted',
    async () => {
      const helper = await cluster.connect('granteddb', HELPER, HELPER_PASSWORD);
      try {
        await helper.query('GRANT CREATE ON SCHEMA s2 TO PUBLIC');
      } finally {
        await helper.end();
      }
    },
  );
  setups.boot = await setUp('bootdb', CHOSEN, `ALTER SCHEMA public OWNER TO ${ROOT}; GRANT CREATE ON SCHEMA public TO PUBLIC;`, 'boot');
  setups.hidden = await setUp(
    'hiddendb',
    `${CHOSEN}
     CREATE SCHEMA ${quoteIdent(ZW)};
     GRANT USAGE, CREATE ON SCHEMA ${quoteIdent(ZW)} TO PUBLIC;
     CREATE SCHEMA ${quoteIdent(TAG)};
     GRANT CREATE ON SCHEMA ${quoteIdent(TAG)} TO PUBLIC;`,
    '',
    'hidden',
  );
});

after(async () => {
  await su?.end().catch(() => {});
  cluster?.stop();
});

const said = (result: CliResult) => result.stdout + result.stderr;

/** The statement that takes CREATE on a schema back from everyone, the name quoted or not. */
const revokeOf = (schema: string) => new RegExp(`REVOKE CREATE ON SCHEMA "?${schema}"? FROM PUBLIC\\b`);

/**
 * The section of an output that holds the first line `matches` accepts: from the line at column 0
 * above it (a heading) to the next line at column 0, wrapped lines joined. null when no line does.
 */
function sectionOf(output: string, matches: (line: string) => boolean): { heading: string; text: string } | null {
  const lines = output.split('\n');
  const at = lines.findIndex(matches);
  if (at < 0) return null;
  let start = at;
  while (start > 0 && !/^\S/.test(lines[start]!)) start--;
  let end = at + 1;
  while (end < lines.length && !/^\S/.test(lines[end]!)) end++;
  return { heading: lines[start]!, text: unwrapped(lines.slice(start, end).join('\n')) };
}

/** What a text lacks of what ruling C1 asks the report to say. */
function meaningProblems(text: string, where: string): string[] {
  const problems: string[] = [];
  if (!/search path/i.test(text)) problems.push(`${where} does not say that it matters to a role whose search path holds the schema`);
  if (!/\bruns?\b|\brunning\b/i.test(text)) problems.push(`${where} does not say that such a role can be made to run what the two roles create`);
  if (!/\bown (?:rights|privileges)\b/i.test(text)) problems.push(`${where} does not say that it runs with that role's own rights`);
  return problems;
}

/** What is wrong with the place of the schemas' report in an output (ruling C1): a heading of its own, not under "can also reach". */
function sectionProblems(output: string, schema: string, where: string): string[] {
  const section = sectionOf(output, (line) => revokeOf(schema).test(line));
  if (!section) return [`${where} gives no statement for the schema ${schema}`];
  const problems: string[] = [];
  if (/can also reach/i.test(section.text)) problems.push(`${where}: the report on ${schema} stands under the sentence about what the roles can also reach (heading ${JSON.stringify(section.heading)})`);
  if (/public\.peek\(\)/.test(section.text)) problems.push(`${where}: the report on ${schema} shares its heading (${JSON.stringify(section.heading)}) with the functions granted to everyone`);
  problems.push(...meaningProblems(section.text, `${where}, under the heading ${JSON.stringify(section.heading)},`));
  if (problems.length > 0) problems.push(`--- ${where}, the section that holds the statement for ${schema}:\n${section.text}`);
  return problems;
}

/** Every object in a JSON value, depth first. */
function* objects(value: unknown): Generator<Record<string, unknown>> {
  if (Array.isArray(value)) for (const v of value) yield* objects(v);
  else if (value !== null && typeof value === 'object') {
    yield value as Record<string, unknown>;
    for (const v of Object.values(value)) yield* objects(v);
  }
}

/** describe's entries for schemas everyone may create in: the objects with a schema and a statement. */
function schemaEntries(described: unknown): { schema: string; statement: string; unseen?: unknown }[] {
  return [...objects(described)].filter((o) => typeof o.schema === 'string' && typeof o.statement === 'string' && /REVOKE CREATE ON SCHEMA/.test(o.statement as string)) as any;
}

/** The object of describe that holds the list of those entries (its note and its list). */
function schemaReport(described: unknown): Record<string, unknown> | undefined {
  return [...objects(described)].find((o) => Object.values(o).some((v) => Array.isArray(v) && v.some((e) => e && typeof e === 'object' && typeof e.statement === 'string' && /REVOKE CREATE ON SCHEMA/.test(e.statement))));
}

/** A text with each zero-width space and tag character written as <U+XXXX>, for the test's own messages. */
const visible = (text: string) => text.replace(new RegExp(RAW.source, 'gu'), (c) => `<${code(c.codePointAt(0)!)}>`);

/** A schema's name as describe shows it, quotes taken off. */
const bare = (shown: string) => (/^".*"$/s.test(shown) ? shown.slice(1, -1).replaceAll('""', '"') : shown);

function tokenIn(client: string): string {
  return JSON.parse(readFileSync(client, 'utf8')).mcpServers.chopmark.headers.Authorization.replace(/^Bearer /, '');
}

async function withServe<T>(setup: Setup, run: (server: RunningServer, agent: Agent) => Promise<T>): Promise<T> {
  const server = await startServer({ cwd: project, dir: setup.dir, port: setup.port });
  try {
    const agent = await connectAgent(server.base, tokenIn(setup.client));
    try {
      return await run(server, agent);
    } finally {
      await agent.close();
    }
  } finally {
    await server.stop();
  }
}

/** A line of a printed statement on a schema: REVOKE ... ON SCHEMA <schema> ..., the name quoted or not. */
const statementOn = (schema: string) => new RegExp(`^\\s*(?:REVOKE|GRANT)\\b.*\\bON SCHEMA "?${schema}"?(?=[\\s;])`);

/** A role's name as a word of its own. */
const word = (name: string) => new RegExp(`(?<![\\w$])${name}(?![\\w$])`);

/** The statements printed in the section that holds a statement on `schema`, in order. */
function printedStatements(output: string, schema: string): string[] {
  const lines = output.split('\n');
  const at = lines.findIndex((line) => statementOn(schema).test(line));
  if (at < 0) return [];
  let start = at;
  while (start > 0 && !/^\S/.test(lines[start]!)) start--;
  let end = at + 1;
  while (end < lines.length && !/^\S/.test(lines[end]!)) end++;
  return lines
    .slice(start, end)
    .map((l) => l.trim())
    .filter((l) => /^(REVOKE|SET ROLE|RESET ROLE)\b.*;$/.test(l));
}

/**
 * Ruling C7: the report says who must run what, and the statements, run by that role, take CREATE
 * on `schema` from everyone. Who must run them is each role, of `candidates`, named in a clause
 * (text between full stops, semicolons and colons) that says "run" or "take" and not "not" or
 * "cannot", in the report's text before the first statement on the schema: "helper must run:",
 * "the owner, root_admin, can take that from everyone with:". The statements
 * are run as each such role in a transaction that is rolled back, so each is tried on the same
 * state. When no candidate is named so, that is a problem, and the first candidate is tried.
 */
async function instructionProblems(output: string, database: string, schema: string, candidates: [string, string][]): Promise<{ problems: string[]; runner: [string, string]; statements: string[] }> {
  const problems: string[] = [];
  const lines = output.split('\n');
  const at = lines.findIndex((line) => statementOn(schema).test(line));
  if (at < 0) return { problems: [`no statement on ${schema} is printed`], runner: candidates[0]!, statements: [] };
  let start = at;
  while (start > 0 && !/^\S/.test(lines[start]!)) start--;
  const lead = unwrapped(lines.slice(start, at).join('\n'));
  const clauses = lead.split(/[.;:](?=\s|$)/).filter((c) => /\b(?:run|runs|take|takes)\b/i.test(c) && !/\b(?:not|cannot|can't)\b/i.test(c));
  let runners = candidates.filter(([name]) => clauses.some((c) => word(name).test(c)));
  if (runners.length === 0) {
    problems.push(`the report does not say which role must run the statement for ${schema} (none of ${candidates.map(([n]) => n).join(', ')} is named where it says who can run or take it): ${JSON.stringify(lead)}`);
    runners = [candidates[0]!];
  }
  const statements = printedStatements(output, schema);
  for (const [name, password] of runners) {
    const c = await cluster.connect(database, name, password);
    const notices: string[] = [];
    c.on('notice', (n) => notices.push(String(n.message)));
    try {
      await c.query('BEGIN');
      let failed = false;
      for (const statement of statements) {
        try {
          await c.query(statement);
        } catch (error) {
          problems.push(`${statement}, run as ${name}, failed: ${String(error)}`);
          failed = true;
          break;
        }
      }
      if (!failed) {
        const open = await c.query(
          `SELECT 1 FROM pg_catalog.pg_namespace n CROSS JOIN LATERAL pg_catalog.aclexplode(n.nspacl) x WHERE n.nspname = $1 AND x.grantee = 0 AND x.privilege_type = 'CREATE'`,
          [schema],
        );
        if ((open.rowCount ?? 0) > 0) problems.push(`after ${name} ran ${JSON.stringify(statements)}, everyone may still create in ${schema}${notices.length > 0 ? ` (${notices.join('; ')})` : ''}`);
      }
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      await c.end();
    }
  }
  return { problems, runner: runners[0]!, statements };
}

/** Whether everyone (PUBLIC) may CREATE in a schema of a database, as Postgres records it. */
async function openToEveryone(database: string, schema: string): Promise<boolean> {
  const c = await cluster.connect(database);
  try {
    const rows = await c.query(
      `SELECT 1 FROM pg_catalog.pg_namespace n CROSS JOIN LATERAL pg_catalog.aclexplode(n.nspacl) x
        WHERE n.nspname = $1 AND x.grantee = 0 AND x.privilege_type = 'CREATE'`,
      [schema],
    );
    return (rows.rowCount ?? 0) > 0;
  } finally {
    await c.end();
  }
}

/** Runs statements as a role; the errors, as text. */
async function runAs(database: string, user: string, password: string, statements: string[]): Promise<string[]> {
  const c = await cluster.connect(database, user, password);
  const errors: string[] = [];
  const warnings: string[] = [];
  c.on('notice', (n) => warnings.push(String(n.message)));
  try {
    for (const statement of statements) {
      try {
        await c.query(statement);
      } catch (error) {
        errors.push(`${statement}: ${String(error)}`);
      }
    }
  } finally {
    await c.end();
  }
  return [...errors, ...warnings.map((w) => `warning: ${w}`)];
}

test('PG-C1-01 (C1): init says that a role whose search path holds the schema can be made to run what the two roles create there, with its own rights, under a heading of its own', () => {
  const { init } = setups.reach!;
  assert.equal(init.code, 0, said(init));
  const problems = ['public', 'shared'].flatMap((schema) => sectionProblems(init.stdout, schema, "init's report"));
  assert.deepEqual(problems, [], `${problems.join('\n')}\n\ninit said:\n${init.stdout}`);
});

test('PG-C1-02 (C1): serve says the same at start, under a heading of its own, and describe says it too', async () => {
  const problems: string[] = [];
  await withServe(setups.reach!, async (server, agent) => {
    problems.push(...['public', 'shared'].flatMap((schema) => sectionProblems(server.output(), schema, "serve's start-up output")));
    const described = await agent.call('describe', {});
    const report = schemaReport(described);
    if (!report) problems.push(`describe gives no statement for the schemas: ${JSON.stringify(described.granted_to_everyone)}`);
    else problems.push(...meaningProblems(JSON.stringify(report), 'describe').map((p) => `${p}: ${JSON.stringify(report)}`));
    if (problems.length > 0) problems.push(`serve said:\n${server.output()}`);
  });
  assert.deepEqual(problems, []);
});

test('PG-C7-01 (C7): CREATE granted to everyone by a role other than the schema\'s owner: the report names the owner and that role and says who must run what; run as that role, the printed statements remove the grant; then the report no longer names the schema', async () => {
  const { init } = setups.granted!;
  assert.equal(init.code, 0, said(init));
  assert.equal(await openToEveryone('granteddb', 's2'), true, 'the state the case is about');
  const problems: string[] = [];
  const section = sectionOf(init.stdout, (line) => statementOn('s2').test(line));
  if (!section) {
    problems.push(`init gives no statement for s2:\n${init.stdout}`);
  } else {
    if (!word(APP_OWNER).test(section.text)) problems.push(`init's report does not name s2's owner, ${APP_OWNER}:\n${section.text}`);
    if (!word(HELPER).test(section.text)) problems.push(`init's report does not name ${HELPER}, which granted CREATE on s2 to everyone:\n${section.text}`);
  }
  const followed = await instructionProblems(init.stdout, 'granteddb', 's2', [
    [HELPER, HELPER_PASSWORD],
    [APP_OWNER, APP_OWNER_PASSWORD],
  ]);
  problems.push(...followed.problems);
  // Followed for good, as the first role the report names to run them; then the report is asked again.
  await runAs('granteddb', followed.runner[0], followed.runner[1], followed.statements);
  await withServe(setups.granted!, async (server, agent) => {
    if (/\bs2\b/.test(server.output())) problems.push(`serve's start-up output still names s2:\n${server.output()}`);
    const described = JSON.stringify(await agent.call('describe', {}));
    if (/\bs2\b/.test(described)) problems.push(`describe still names s2: ${described}`);
  });
  assert.deepEqual(problems, []);
});

test('PG-C7-02 (C7): the schema public owned by a superuser while the operator owns the database: the report names that owner, and the printed statements, run as it, remove the grant', async () => {
  const { init } = setups.boot!;
  assert.equal(init.code, 0, said(init));
  assert.equal(await openToEveryone('bootdb', 'public'), true, 'the state the case is about');
  const problems: string[] = [];
  const section = sectionOf(init.stdout, (line) => statementOn('public').test(line));
  if (!section) problems.push(`init gives no statement for public:\n${init.stdout}`);
  else if (!word(ROOT).test(section.text)) problems.push(`init's report does not name public's owner, ${ROOT}:\n${section.text}`);
  problems.push(...(await instructionProblems(init.stdout, 'bootdb', 'public', [[ROOT, ROOT_PASSWORD]])).problems);
  assert.deepEqual(problems, []);
});

test('PG-C8-01 (C8): describe lists, in `unseen`, the characters of a schema\'s name that do not show, as U+XXXX, as it does for tables and columns', async () => {
  const { init } = setups.hidden!;
  assert.equal(init.code, 0, said(init));
  const problems: string[] = [];
  await withServe(setups.hidden!, async (_server, agent) => {
    const described = await agent.call('describe', {});
    const entries = schemaEntries(described);
    for (const [name, codes] of HIDDEN) {
      const entry = entries.find((e) => bare(e.schema) === name);
      if (!entry) {
        problems.push(visible(`describe has no entry for the schema ${JSON.stringify(name)}: ${JSON.stringify(entries)}`));
        continue;
      }
      const unseen = Array.isArray(entry.unseen) ? [...(entry.unseen as string[])].sort() : entry.unseen;
      if (JSON.stringify(unseen) !== JSON.stringify([...codes].sort())) problems.push(visible(`the entry for ${JSON.stringify(name)} has unseen ${JSON.stringify(entry.unseen)}, not ${JSON.stringify(codes)}: ${JSON.stringify(entry)}`));
    }
    // A name whose characters all show carries none (absent, as for tables).
    for (const entry of entries) if (!RAW.test(bare(entry.schema)) && Array.isArray(entry.unseen) && entry.unseen.length > 0) problems.push(`the entry for ${entry.schema} lists unseen characters: ${JSON.stringify(entry)}`);
  });
  assert.deepEqual(problems, []);
});

test('PG-C8-02 (C8): init\'s and serve\'s output write a zero-width space and tag characters in a schema\'s name as tokens, never as the characters', async () => {
  const { init } = setups.hidden!;
  assert.equal(init.code, 0, said(init));
  const outputs: [string, string][] = [["init's output", said(init)]];
  await withServe(setups.hidden!, async (server) => {
    outputs.push(["serve's start-up output", server.output()]);
  });
  const problems: string[] = [];
  for (const [where, text] of outputs) {
    if (RAW.test(text)) problems.push(`${where} holds a zero-width space or a tag character as itself, in these lines (each written here as <U+XXXX>): ${visible(JSON.stringify(text.split('\n').filter((l) => RAW.test(l))))}`);
    for (const [, codes] of HIDDEN) for (const c of codes) if (!text.includes(`<${c}>`)) problems.push(`${where} has no token <${c}>`);
  }
  assert.deepEqual(problems, [], `${problems.join('\n')}\n\ninit said (each such character written here as <U+XXXX>):\n${visible(said(init))}`);
});

const FUNCTIONS_SENTENCE = /The agent's read can call these functions\./;

test('PG-C9-01 (C9): with only schemas to report and no function listed, init and serve do not say "The agent\'s read can call these functions."', async () => {
  const { init } = setups.only!;
  assert.equal(init.code, 0, said(init));
  assert.match(unwrapped(init.stdout), revokeOf('public'), 'the state the case is about: public is reported');
  const problems: string[] = [];
  if (FUNCTIONS_SENTENCE.test(unwrapped(init.stdout))) problems.push(`init says it:\n${init.stdout}`);
  await withServe(setups.only!, async (server) => {
    if (FUNCTIONS_SENTENCE.test(unwrapped(server.output()))) problems.push(`serve says it:\n${server.output()}`);
  });
  assert.deepEqual(problems, []);
});

test('PG-C9-02 (C9): with a function listed, init and serve say "The agent\'s read can call these functions."', async () => {
  const { init } = setups.reach!;
  assert.equal(init.code, 0, said(init));
  assert.match(init.stdout, /public\.peek\(\)/, 'the state the case is about: the function is listed');
  assert.match(unwrapped(init.stdout), FUNCTIONS_SENTENCE);
  await withServe(setups.reach!, async (server) => {
    assert.match(unwrapped(server.output()), FUNCTIONS_SENTENCE);
  });
});
