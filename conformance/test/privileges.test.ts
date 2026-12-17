// Design section 15.1, finding 4: the reader (and writer) must not be able to
// reach more than the chosen tables. Postgres decides what a role can do, so
// Chopmark asks it, across the whole database, for both roles:
//   - a role membership (even with NOINHERIT a member can SET ROLE) is refused;
//   - a leftover column grant is refused;
//   - what is readable because it is granted to everyone cannot be revoked by
//     Chopmark: it is listed by init and serve and told to the agent by describe;
//   - functions everyone can run with their owner's rights are reachable from
//     read: they are listed too.
// init checks inside its transaction and rolls back on refusal; serve checks at
// every start.

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { connectAgent, runCli, startServer } from './helpers/chopmark.ts';
import { APP_OWNER, APP_OWNER_PASSWORD, createAppDatabase, freePort, startCluster, type Cluster } from './helpers/cluster.ts';
import { PASSPHRASE, unwrapped } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE chosen (id integer PRIMARY KEY, v text);
INSERT INTO chosen VALUES (1, 'x');
CREATE TABLE everyone_reads (id integer PRIMARY KEY, note text);
INSERT INTO everyone_reads VALUES (1, 'public-note');
GRANT SELECT ON everyone_reads TO PUBLIC;
CREATE TABLE members_only (id integer PRIMARY KEY, secret text);
INSERT INTO members_only VALUES (1, 'members-secret');
CREATE TABLE col_granted (id integer PRIMARY KEY, secret text, visible text);
INSERT INTO col_granted VALUES (1, 'column-secret', 'column-visible');
CREATE ROLE readers_club NOLOGIN;
GRANT SELECT ON members_only TO readers_club;
-- Its body names the table with its schema: since slice 4 read runs with search_path = pg_catalog, pg_temp.
CREATE FUNCTION peek_secret() RETURNS text LANGUAGE sql SECURITY DEFINER AS $$ SELECT secret FROM public.members_only LIMIT 1 $$;
-- Roles left over from an earlier setup, which init reuses: one is a member of a role, one has a column grant.
CREATE ROLE leftover_reader LOGIN;
CREATE ROLE leftover_writer LOGIN;
GRANT readers_club TO leftover_reader;
GRANT SELECT (visible) ON col_granted TO leftover_reader;
`;

let cluster: Cluster;
let appUrl: string;
let owner: pg.Client;
let project: string;

before(async () => {
  cluster = await startCluster();
  appUrl = await createAppDatabase(cluster, 'app', SCHEMA);
  owner = await cluster.connect('app', APP_OWNER, APP_OWNER_PASSWORD);
  project = join(cluster.dir, 'project');
  mkdirSync(project);
});

after(async () => {
  await owner?.end().catch(() => {});
  cluster?.stop();
});

function init(dir: string, prefix: string, port: number) {
  return runCli(
    ['init', '--dir', join(project, dir), '--role-prefix', prefix, '--tables', 'public.chosen', '--port', String(port), '--client', 'claude', '--client-config', join(project, `${dir}.mcp.json`), '--apply'],
    { cwd: project, env: { CHOPMARK_DATABASE_URL: appUrl, CHOPMARK_PASSPHRASE: PASSPHRASE } },
  );
}

test('finding 4: init refuses a reused role that is a member of another role or holds a column grant, names both with the SQL that removes them, and changes nothing', async () => {
  const result = await init('leftover', 'leftover', await freePort());
  if (result.code === 0) {
    // What the defect allowed: the agent's read role reaches what it was never given.
    const server = await startServer({ cwd: project, dir: join(project, 'leftover'), port: Number(/localhost:(\d+)\/mcp/.exec(readFileSync(join(project, 'leftover.mcp.json'), 'utf8'))![1]) });
    const agent = await connectAgent(server.base, JSON.parse(readFileSync(join(project, 'leftover.mcp.json'), 'utf8')).mcpServers.chopmark.headers.Authorization.replace('Bearer ', ''));
    try {
      const column = await agent.raw('read', { sql: 'SELECT visible FROM public.col_granted' });
      const member = await agent.raw('read', { sql: "SELECT set_config('role', 'readers_club', true), query_to_xml('SELECT secret FROM public.members_only', true, false, '')" });
      assert.fail(`init accepted the roles. Through the column grant read gave: ${column.text.slice(0, 200)}\nThrough the membership read gave: ${member.text.slice(0, 300)}`);
    } finally {
      await agent.close();
      await server.stop();
    }
  }
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const said = unwrapped(result.stdout + result.stderr);
  assert.match(said, /leftover_reader is a member of readers_club/);
  assert.match(said, /REVOKE "readers_club" FROM "leftover_reader"/);
  assert.match(said, /column grant/);
  assert.match(said, /public\.col_granted/);
  assert.match(said, /REVOKE ALL \("visible"\) ON TABLE "public"\."col_granted" FROM "leftover_reader"/);
  assert.match(said, /Nothing was changed/);
  // The transaction was rolled back: no chopmark schema, the roles as they were.
  assert.equal((await owner.query("SELECT count(*)::text AS n FROM pg_namespace WHERE nspname = 'chopmark'")).rows[0].n, '0');
  assert.equal((await owner.query("SELECT has_table_privilege('leftover_reader', 'chosen', 'SELECT')::text AS p")).rows[0].p, 'false');
});

test('finding 4: with clean roles, init lists what everyone can read and the functions anyone can run with their owner\'s rights; describe tells the agent the same', async () => {
  const port = await freePort();
  const result = await init('clean', 'clean', port);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /granted to everyone/);
  assert.match(result.stdout, /public\.everyone_reads/);
  assert.match(result.stdout, /public\.peek_secret\(\)/);
  assert.doesNotMatch(result.stdout, /members_only|col_granted/);
  const server = await startServer({ cwd: project, dir: join(project, 'clean'), port });
  const agent = await connectAgent(server.base, JSON.parse(readFileSync(join(project, 'clean.mcp.json'), 'utf8')).mcpServers.chopmark.headers.Authorization.replace('Bearer ', ''));
  try {
    assert.match(server.output(), /public\.everyone_reads/);
    const described = await agent.call('describe', {});
    assert.ok(described.granted_to_everyone, `describe says nothing about it: ${Object.keys(described).join(', ')}`);
    assert.deepEqual(described.granted_to_everyone.tables, [{ table: 'public.everyone_reads', privileges: ['SELECT'] }]);
    assert.deepEqual(described.granted_to_everyone.functions_with_owner_rights, ['public.peek_secret()']);
    assert.match(described.granted_to_everyone.note, /cannot revoke/);
    // What is reported is what read can reach; what is not granted stays out of reach.
    assert.deepEqual((await agent.call('read', { sql: 'SELECT note FROM public.everyone_reads' })).rows, [['public-note']]);
    assert.deepEqual((await agent.call('read', { sql: 'SELECT public.peek_secret()' })).rows, [['members-secret']]);
    assert.match(await agent.refusal('read', { sql: 'SELECT secret FROM public.members_only' }), /permission denied/);
    assert.match(await agent.refusal('read', { sql: 'SELECT visible FROM public.col_granted' }), /permission denied/);
  } finally {
    await agent.close();
    await server.stop();
  }
});

test('finding 4: serve refuses to start when a membership or a column grant was added after init', async () => {
  const port = await freePort();
  const result = await init('later', 'later', port);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const dir = join(project, 'later');
  for (const [grant, undo, said] of [
    ['GRANT readers_club TO later_reader', 'REVOKE readers_club FROM later_reader', /later_reader is a member of readers_club/],
    ['GRANT SELECT (visible) ON col_granted TO later_writer', 'REVOKE SELECT (visible) ON col_granted FROM later_writer', /later_writer .*column grant.*public\.col_granted/],
  ] as const) {
    await owner.query(grant);
    try {
      const refused = await runCli(['serve', '--dir', dir, '--port', String(port)], { cwd: project, timeoutMs: 8_000 }).catch((error: Error) => ({ code: -1, stdout: '', stderr: String(error) }));
      if (refused.code === -1) assert.fail(`serve started and kept running after "${grant}": ${refused.stderr.slice(0, 300)}`);
      assert.equal(refused.code, 1, refused.stdout + refused.stderr);
      assert.match(unwrapped(refused.stderr), said);
      assert.doesNotMatch(refused.stdout, /Review page:/);
    } finally {
      await owner.query(undo);
    }
  }
  // With both removed, it starts.
  const server = await startServer({ cwd: project, dir, port });
  await server.stop();
});
