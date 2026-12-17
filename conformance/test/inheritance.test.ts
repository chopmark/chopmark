// Design section 18, finding 3: a query on a parent table returns its
// inheritance children's rows, and Postgres checks only the parent's
// privileges ("Inherited queries perform access permission checks on the
// parent table only", PostgreSQL 16, section 5.10). So a chosen parent with a
// child Chopmark was not given lets read see the child's rows.
//
// Decided: the reach is part of what the roles can reach. A chosen table with
// an inheritance child that was not chosen is refused like any other grant
// Chopmark did not mean (init rolls back; serve does not start; propose, apply
// and read refuse), naming the child. A table readable by everyone that has
// children is listed with them.
//
// Design section 21.1: a table with an inheritance parent or an inheritance
// child cannot be changed, even when every table of its tree was chosen. The
// agent can still read the tree.

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { connectAgent, runCli, startServer, type RunningServer } from './helpers/chopmark.ts';
import { APP_OWNER, APP_OWNER_PASSWORD, createAppDatabase, freePort, startCluster, type Cluster } from './helpers/cluster.ts';
import { reportOf, unwrapped } from './helpers/scenario.ts';

const PASSPHRASE = 'a passphrase long enough';
const SCHEMA = `
CREATE TABLE parent (id integer PRIMARY KEY, secret text);
CREATE TABLE child (note text) INHERITS (parent);
INSERT INTO parent VALUES (1, 'parent row');
INSERT INTO child VALUES (2, 'only the child should know this', 'n');
REVOKE ALL ON child FROM PUBLIC;

CREATE TABLE fam (id integer PRIMARY KEY, label text);
CREATE TABLE fam_kid (extra text) INHERITS (fam);
ALTER TABLE fam_kid ADD PRIMARY KEY (id);
INSERT INTO fam VALUES (1, 'parent');
INSERT INTO fam_kid VALUES (2, 'kid', 'x');

CREATE TABLE lone (id integer PRIMARY KEY, label text);
INSERT INTO lone VALUES (1, 'a');

CREATE TABLE open_parent (id integer PRIMARY KEY, v text);
CREATE TABLE open_kid () INHERITS (open_parent);
INSERT INTO open_kid VALUES (5, 'kid row');
GRANT SELECT ON open_parent TO PUBLIC;
`;

let cluster: Cluster;
let appUrl: string;
let owner: pg.Client;
let project: string;
const servers: RunningServer[] = [];

before(async () => {
  cluster = await startCluster();
  appUrl = await createAppDatabase(cluster, 'app', SCHEMA);
  owner = await cluster.connect('app', APP_OWNER, APP_OWNER_PASSWORD);
  project = join(cluster.dir, 'project');
  mkdirSync(project);
});

after(async () => {
  for (const server of servers) await server.stop();
  await owner?.end().catch(() => {});
  cluster?.stop();
});

function init(dir: string, prefix: string, tables: string, port: number, extra: string[] = []) {
  return runCli(
    ['init', '--dir', dir, '--role-prefix', prefix, '--tables', tables, '--port', String(port), '--client', 'claude', '--client-config', join(dir, '..', `${prefix}.mcp.json`), '--apply', ...extra],
    { cwd: project, env: { CHOPMARK_DATABASE_URL: appUrl, CHOPMARK_PASSPHRASE: PASSPHRASE } },
  );
}

async function roleExists(name: string): Promise<boolean> {
  return ((await owner.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [name])).rowCount ?? 0) > 0;
}

async function serve(dir: string, port: number, env: Record<string, string> = {}) {
  const server = await startServer({ cwd: project, dir, port, env });
  servers.push(server);
  return server;
}

test('inheritance: a chosen parent whose child was not chosen is refused at init, naming the child; nothing is changed (the review\'s reproduction)', async () => {
  const dir = join(project, 'only-parent');
  const port = await freePort();
  const result = await init(dir, 'parentonly', 'public.parent', port);
  if (result.code === 0) {
    // What the defect allowed: the agent reads the child's rows through the parent.
    const server = await serve(dir, port);
    const agent = await connectAgent(server.base, token('parentonly'));
    const read = await agent.call('read', { sql: 'SELECT * FROM public.parent ORDER BY id' });
    await agent.close();
    assert.fail(`init accepted public.parent alone, and read of it returned ${JSON.stringify(read.rows)}`);
  }
  assert.equal(result.code, 1);
  assert.match(unwrapped(result.stderr), /public\.parent has the inheritance child public\.child, which Chopmark was not given/);
  assert.match(unwrapped(result.stderr), /Nothing was changed: the SQL was rolled back/);
  assert.equal(await roleExists('parentonly_reader'), false);
});

function token(prefix: string): string {
  const config = JSON.parse(readFileSync(join(project, `${prefix}.mcp.json`), 'utf8'));
  return String(config.mcpServers.chopmark.headers.Authorization).replace(/^Bearer /, '');
}

test('inheritance: with every relation of the tree chosen, the agent reads the tree, but neither table can be changed, with the reason; nothing is written', async () => {
  const dir = join(project, 'family');
  const port = await freePort();
  const result = await init(dir, 'family', 'public.fam,public.fam_kid', port);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const server = await serve(dir, port);
  const agent = await connectAgent(server.base, token('family'));
  try {
    const described = await agent.call('describe', {});
    for (const [name, other] of [['public.fam', 'public.fam_kid'], ['public.fam_kid', 'public.fam']]) {
      const t = described.tables.find((x: { table: string }) => x.table === name);
      assert.equal(t.supported, false, `${name} is supported`);
      assert.deepEqual(t.reasons, [`it is part of an inheritance tree (${other}); changing a table with an inheritance parent or child is not supported in this release`]);
    }
    assert.deepEqual(reportOf(result.stdout, 'public.fam'), {
      status: 'nothing (it can read the table)',
      text: 'Not supported: it is part of an inheritance tree (public.fam_kid); changing a table with an inheritance parent or child is not supported in this release',
    });
    const read = await agent.call('read', { sql: 'SELECT id, label FROM public.fam ORDER BY id' });
    assert.deepEqual(read.rows, [['1', 'parent'], ['2', 'kid']]);
    for (const [name, id] of [['public.fam', '1'], ['public.fam_kid', '2']]) {
      const refusal = await agent.refusal('propose', { table: name, reason: 'Relabel.', operations: [{ key: { id }, set: { label: 'changed' } }] });
      assert.match(refusal, /changing a table with an inheritance parent or child is not supported in this release/);
    }
    const rows = (await owner.query('SELECT id::text, label FROM fam ORDER BY id')).rows;
    assert.deepEqual(rows, [{ id: '1', label: 'parent' }, { id: '2', label: 'kid' }]);
  } finally {
    await agent.close();
  }
});

test('inheritance: a chosen child whose parent was not chosen is unsupported for changes, with the reason', async () => {
  const dir = join(project, 'kid-only');
  const port = await freePort();
  const result = await init(dir, 'kidonly', 'public.fam_kid', port);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.equal(reportOf(result.stdout, 'public.fam_kid').status, 'nothing (it can read the table)');
  assert.match(reportOf(result.stdout, 'public.fam_kid').text, /it is part of an inheritance tree \(public\.fam\); changing a table with an inheritance parent or child is not supported in this release/);
  const server = await serve(dir, port);
  const agent = await connectAgent(server.base, token('kidonly'));
  try {
    const refusal = await agent.refusal('propose', { table: 'public.fam_kid', reason: 'Relabel.', operations: [{ key: { id: '2' }, set: { label: 'x' } }] });
    assert.match(refusal, /inheritance tree \(public\.fam\); changing a table with an inheritance parent or child is not supported in this release/);
  } finally {
    await agent.close();
  }
});

test('inheritance: a child added while serve runs is caught: read and propose refuse, naming it, and serve will not start again', async () => {
  const dir = join(project, 'lone');
  const port = await freePort();
  const result = await init(dir, 'lone', 'public.lone', port);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const server = await serve(dir, port, { CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '1' });
  const agent = await connectAgent(server.base, token('lone'));
  try {
    assert.deepEqual((await agent.call('read', { sql: 'SELECT id FROM public.lone' })).rows, [['1']]);
    await owner.query("CREATE TABLE lone_kid (hidden text) INHERITS (lone); INSERT INTO lone_kid VALUES (9, 'b', 'hidden from the agent')");
    const read = await agent.raw('read', { sql: 'SELECT * FROM public.lone ORDER BY id' });
    assert.ok(read.isError, `read returned the child's rows: ${read.text}`);
    assert.match(read.text, /public\.lone has the inheritance child public\.lone_kid, which Chopmark was not given/);
    const refusal = await agent.refusal('propose', { table: 'public.lone', reason: 'Relabel.', operations: [{ key: { id: '1' }, set: { label: 'x' } }] });
    assert.match(refusal, /public\.lone_kid/);
  } finally {
    await agent.close();
    await server.stop();
  }
  await assert.rejects(startServer({ cwd: project, dir, port }), /public\.lone has the inheritance child public\.lone_kid/);
  await owner.query('DROP TABLE lone_kid');
});

test('inheritance: a table everyone can read that has children is listed with them, since its children\'s rows are readable through it', async () => {
  const dir = join(project, 'open');
  const port = await freePort();
  const result = await init(dir, 'openp', 'public.lone', port);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /public\.open_parent: SELECT \(and through it the rows of its inheritance children: public\.open_kid\)/);
  const server = await serve(dir, port);
  const agent = await connectAgent(server.base, token('openp'));
  try {
    const described = await agent.call('describe', {});
    const entry = described.granted_to_everyone.tables.find((t: { table: string }) => t.table === 'public.open_parent');
    assert.deepEqual(entry?.inheritance_children, ['public.open_kid'], JSON.stringify(described.granted_to_everyone.tables));
  } finally {
    await agent.close();
  }
});
