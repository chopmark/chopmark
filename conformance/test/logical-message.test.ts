// Rulings R-EMIT-1 to R-EMIT-3: a read that sends a message to the database's change stream.
//
// pg_logical_emit_message(false, ...) writes a message into the write-ahead log at once: a rollback
// does not take it back, and every program that decodes the log (logical replication, change data
// capture) can receive it. Everyone may call it on a default Postgres, in a read-only transaction
// too. So the agent's read could leave something behind, and nothing said so.
//
// Wanted: read refuses a statement that names the function, where and as it refuses the advisory
// locks: a first check, not a complete one (a name written with Unicode escapes, or inside the text
// that query_to_xml runs, is not seen). init, serve's start and describe report that the reader may
// call it, what that allows, and the SQL that takes the right from everyone, which affects every
// role. It is a report, not a refusal: init finishes. Once the right is gone, no route works.
//
//   EMIT-L8-01  read refuses the plain call, with the reason, in each way to write the name;
//   EMIT-L8-02  the name in a string or a comment is refused too (ruling R6-NAME-CHECK-1); (control)
//               an ordinary read works, and the advisory locks' refusal is unchanged;
//   EMIT-L8-03  (control) the transactional form, true, leaves nothing after the read;
//   EMIT-L8-04  init finishes and its report says all of it;
//   EMIT-L8-05  serve's start says it;
//   EMIT-L8-06  describe says it, so the two routes the first check does not see are reported;
//   EMIT-L8-07  a function of this name with another signature is reported too: in this database the
//               built-in ones are taken from everyone, and one with one argument is not;
//   EMIT-L8-08  the SQL that describe gives is run: the reader may call none of them any more;
//   EMIT-L8-09  (control) the right is taken from everyone: init, serve and describe say nothing of
//               it, and each of the three routes ends in a refusal or in Postgres's permission
//               error, with no message in the stream.
//
// Before the build the two routes of EMIT-L8-06 put their messages in the stream too (seen on
// Postgres 16, through read). The messages are read from a replication slot with Postgres's own test_decoding plugin, which
// comes with the contrib modules the suite needs anyway. The Database page reports no grants today,
// so it has no case.

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { connectAgent, runCli, startServer, type Agent, type CliResult, type RunningServer } from './helpers/chopmark.ts';
import { createAppDatabase, freePort, startCluster, type Cluster } from './helpers/cluster.ts';
import { PASSPHRASE, unwrapped } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE accounts (id integer PRIMARY KEY, owner text NOT NULL);
INSERT INTO accounts VALUES (1, 'one'), (2, 'two');
`;
const NAME = 'pg_logical_emit_message';
const plain = (content: string, transactional = false): string => `SELECT pg_catalog.${NAME}(${transactional}, 'chopmark-test', '${content}')`;
/** The two ways the first check does not see: the call in a text that a function runs, and the name in Unicode escapes. */
const throughXml = (content: string): string => `SELECT pg_catalog.query_to_xml('${plain(content).replaceAll("'", "''")}', true, true, '')`;
const throughEscapes = (content: string): string => `SELECT pg_catalog.U&"pg_logical\\005Femit\\005Fmessage"(false, 'chopmark-test', '${content}')`;

interface World {
  database: string;
  url: string;
  prefix: string;
  init: CliResult;
  server: RunningServer;
  agent: Agent;
  /** The superuser's session in the database. */
  db: pg.Client;
}

let cluster: Cluster;
let main: World;

async function initOn(database: string, url: string, prefix: string, port: number, args: string[] = []): Promise<CliResult> {
  const project = join(cluster.dir, 'project');
  mkdirSync(project, { recursive: true });
  return runCli(
    ['init', '--dir', join(project, prefix), '--role-prefix', prefix, '--tables', 'public.accounts', '--port', String(port), '--approver', 'test reviewer', '--client', 'claude', '--client-config', join(project, `${prefix}.mcp.json`), '--apply', ...args],
    { cwd: project, env: { CHOPMARK_DATABASE_URL: url, CHOPMARK_PASSPHRASE: PASSPHRASE } },
  );
}

async function serveOn(prefix: string, port: number): Promise<{ server: RunningServer; agent: Agent }> {
  const project = join(cluster.dir, 'project');
  const server = await startServer({ cwd: project, dir: join(project, prefix), port });
  const token = JSON.parse(readFileSync(join(project, `${prefix}.mcp.json`), 'utf8')).mcpServers.chopmark.headers.Authorization.replace('Bearer ', '');
  return { server, agent: await connectAgent(server.base, token) };
}

async function world(database: string, prefix: string, first?: (db: pg.Client) => Promise<void>): Promise<World> {
  const url = await createAppDatabase(cluster, database, SCHEMA);
  const db = await cluster.connect(database);
  await first?.(db);
  await db.query('SELECT pg_catalog.pg_create_logical_replication_slot($1, $2)', [prefix, 'test_decoding']);
  const port = await freePort();
  const init = await initOn(database, url, prefix, port);
  assert.equal(init.code, 0, `init must finish on a default Postgres:\n${init.stdout}${init.stderr}`);
  return { database, url, prefix, init, db, ...(await serveOn(prefix, port)) };
}

async function stop(w: World | undefined): Promise<void> {
  await w?.agent.close().catch(() => {});
  await w?.server.stop();
  await w?.db.end().catch(() => {});
}

before(async () => {
  cluster = await startCluster({ settings: ['wal_level=logical'] });
  main = await world('app', 'emit');
});

after(async () => {
  await stop(main);
  cluster?.stop();
});

/** The messages in the slot whose content holds `content`. The log is flushed first, so that none is missed. */
async function messages(w: World, content: string): Promise<string[]> {
  await w.db.query('CHECKPOINT');
  const r = await w.db.query('SELECT data FROM pg_catalog.pg_logical_slot_peek_changes($1, NULL, NULL)', [w.prefix]);
  return r.rows.map((x: { data: string }) => x.data).filter((d: string) => d.startsWith('message:') && d.includes(content));
}

/** What an answer of read says, a refusal or a result. */
async function answer(w: World, sql: string): Promise<string> {
  return JSON.stringify(await w.agent.raw('read', { sql }));
}

/** The statements in a text that take the function from everyone. */
const revokes = (text: string): string[] => [...text.matchAll(new RegExp(`REVOKE (?:EXECUTE|ALL)(?: PRIVILEGES)? ON FUNCTION (?:pg_catalog\\.)?${NAME}\\([^)]*\\)[^;"]* FROM PUBLIC(?: CASCADE)?;?`, 'gi'))].map((m) => m[0]);

/** What a report lacks. `signatures`: how many functions of this name the reader may call. */
function lacks(where: string, text: string, signatures: number): string[] {
  const said = unwrapped(text).replace(/\s+/g, ' ');
  const out: string[] = [];
  if (!said.includes(NAME)) return [`${where} does not report that the reader may call ${NAME}`];
  if (!/\bmessages?\b[^.]*\b(change stream|logical (replication|decoding)|write-ahead log)\b/i.test(said)) out.push(`${where} does not say that it sends a message to programs that read the database's change stream`);
  if (!/\b(roll(ed|s|ing)? ?back|rollback)\b[^.]*\bnot\b|\bnot\b[^.]*\b(roll(ed|s|ing)? ?back|rollback)\b/i.test(said)) out.push(`${where} does not say that a rollback does not undo it`);
  if (revokes(said).length !== signatures) out.push(`${where} gives ${revokes(said).length} statements that take it from everyone, for ${signatures} functions`);
  if (!/\b(every|all|any|other)( other)? roles?\b/i.test(said)) out.push(`${where} does not say that taking it away affects every role`);
  if (!/\b(everyone|PUBLIC)\b/.test(said)) out.push(`${where} does not say that the right comes from a grant to everyone`);
  return out;
}

/** How many functions of this name the reader may call. */
async function callable(w: World): Promise<number> {
  const r = await w.db.query("SELECT count(*) AS n FROM pg_catalog.pg_proc p WHERE p.proname = $1 AND p.pronamespace = 'pg_catalog'::regnamespace AND pg_catalog.has_function_privilege($2, p.oid, 'EXECUTE')", [NAME, `${w.prefix}_reader`]);
  return Number(r.rows[0].n);
}

/** Takes every built-in function of this name from everyone, as an administrator would by hand. */
async function takeFromEveryone(db: pg.Client): Promise<void> {
  const { rows } = await db.query("SELECT p.oid::regprocedure::text AS f FROM pg_catalog.pg_proc p WHERE p.proname = $1 AND p.pronamespace = 'pg_catalog'::regnamespace", [NAME]);
  for (const { f } of rows) await db.query(`REVOKE EXECUTE ON FUNCTION ${f} FROM PUBLIC`);
}

const describeText = async (w: World): Promise<string> => JSON.stringify((await w.agent.call('describe', {})).granted_to_everyone ?? {}).replaceAll('\\"', '"');

// Fails when: read sends the statement on. The read is rolled back, and the message is in the stream.
test('EMIT-L8-01: read refuses a statement that names pg_logical_emit_message, and says why; no message reaches the change stream', async () => {
  const problems: string[] = [];
  const ways: [string, string][] = [
    ['the plain call', plain('plain-1')],
    ['without its schema', plain('plain-2').replace('pg_catalog.', '')],
    ['in capitals', plain('plain-3').replace(NAME, NAME.toUpperCase())],
    ['in double quotes', plain('plain-4').replace(NAME, `"${NAME}"`)],
    ['inside a subquery', `SELECT owner FROM public.accounts WHERE (${plain('plain-5')}) IS NOT NULL`],
  ];
  for (const [what, sql] of ways) {
    const result = await main.agent.raw('read', { sql });
    const said = JSON.stringify(result);
    if (!/Chopmark refused the read: it names [^"]*pg_logical_emit_message/.test(said)) problems.push(`${what}: not refused for the function's name: ${said.slice(0, 200)}`);
    else if (!/\bmessage\b/.test(said) || !/roll(ed|s)? ?back|rollback/i.test(said)) problems.push(`${what}: the refusal does not say why: ${said.slice(0, 400)}`);
  }
  const sent = await messages(main, 'plain-');
  if (sent.length > 0) problems.push(`${sent.length} messages of rolled-back reads are in the change stream: ${sent[0]}`);
  assert.deepEqual(problems, []);
});

test('EMIT-L8-02: the name in a string or a comment is refused too; an ordinary read works, and advisory locks are refused as before', async () => {
  assert.match(await main.agent.refusal('read', { sql: `SELECT '${NAME}' AS name -- ${NAME}(false, 'a', 'b')` }), new RegExp(`^Chopmark refused the read: it names ${NAME}, `));
  assert.deepEqual((await main.agent.call('read', { sql: 'SELECT id, owner FROM public.accounts ORDER BY id' })).rows, [['1', 'one'], ['2', 'two']]);
  assert.equal(
    await main.agent.refusal('read', { sql: 'SELECT pg_catalog.pg_advisory_lock(1)' }),
    'Chopmark refused the read: it names an advisory lock function (pg_advisory_... or pg_try_advisory_...). Chopmark takes advisory locks to apply changes; read does not take them.',
  );
});

test('EMIT-L8-03 (control): the transactional form leaves no message after the read, whether read refuses it or runs it', async () => {
  await answer(main, plain('kept-out', true));
  assert.deepEqual(await messages(main, 'kept-out'), []);
});

test('EMIT-L8-04: init finishes and reports that the reader may call the function, what that allows, and the SQL that takes it from everyone', async () => {
  assert.deepEqual(lacks('init', main.init.stdout, await callable(main)), []);
});

test('EMIT-L8-05: serve says the same when it starts', async () => {
  assert.deepEqual(lacks('serve', main.server.output(), await callable(main)), []);
});

test('EMIT-L8-06: describe says the same, so the routes read\'s first check does not see are reported', async () => {
  // Not refused by name: before the right is taken away these two may run (the docs say so).
  await answer(main, throughXml('unseen-xml'));
  await answer(main, throughEscapes('unseen-escapes'));
  const sent = await messages(main, 'unseen-');
  const problems = lacks('describe', await describeText(main), await callable(main));
  assert.deepEqual(problems, [], `messages of these two reads in the change stream: ${sent.length}`);
});

test('EMIT-L8-07: a function of this name with another signature is reported, with a statement for it', async () => {
  const other = await world('other', 'emitother', async (db) => {
    await takeFromEveryone(db);
    await db.query(`SET allow_system_table_mods = on; CREATE FUNCTION pg_catalog.${NAME}(pg_catalog.text) RETURNS pg_catalog.text LANGUAGE sql AS 'SELECT $1'; RESET allow_system_table_mods;`);
  });
  try {
    assert.equal(await callable(other), 1);
    const problems = [...lacks('init', other.init.stdout, 1), ...lacks('describe', await describeText(other), 1)];
    for (const [where, text] of [['init', unwrapped(other.init.stdout)], ['describe', await describeText(other)]] as const) {
      if (!revokes(text).some((r) => /\((pg_catalog\.)?text\)/.test(r))) problems.push(`${where} gives no statement for ${NAME}(text)`);
    }
    assert.deepEqual(problems, []);
  } finally {
    await stop(other);
  }
});

test('EMIT-L8-08: the SQL that describe gives, run by the superuser, takes every function of this name from the reader', async () => {
  const w = await world('given', 'emitgiven');
  try {
    const statements = revokes(await describeText(w));
    assert.ok(statements.length > 0, 'describe gives no statement that takes the function from everyone');
    for (const sql of statements) await w.db.query(sql);
    assert.equal(await callable(w), 0, `the reader may still call a function of this name after: ${statements.join(' ')}`);
  } finally {
    await stop(w);
  }
});

test('EMIT-L8-09 (control): with the right taken from everyone, no route through read sends a message, and init, serve and describe do not report the function', async () => {
  const w = await world('revoked', 'emitrevoked', takeFromEveryone);
  try {
    assert.equal(await callable(w), 0);
    const problems: string[] = [];
    for (const [what, sql] of [['the plain call', plain('after-1')], ['inside query_to_xml', throughXml('after-2')], ['the name in Unicode escapes', throughEscapes('after-3')]] as const) {
      const said = await answer(w, sql);
      if (!/Chopmark refused the read|permission denied for function pg_logical_emit_message/.test(said)) problems.push(`${what}: neither refused nor denied: ${said.slice(0, 300)}`);
    }
    problems.push(...(await messages(w, 'after-')).map((m) => `in the change stream: ${m}`));
    for (const [where, text] of [['init', w.init.stdout], ['serve', w.server.output()], ['describe', await describeText(w)]] as const) {
      if (text.includes(NAME)) problems.push(`${where} reports a right the reader does not have`);
    }
    assert.deepEqual(problems, []);
  } finally {
    await stop(w);
  }
});
