// Design section 17, finding 1 (third review): a table that everyone may read
// is reported in full, even when one of its columns also has a column grant.
// Two variants, as the review describes them:
//   - a column grant to another role on a table readable by everyone;
//   - a column grant to everyone beside a table grant to everyone.
// Both are checked in init's output, serve's start-up output and describe's
// granted_to_everyone, and read shows that the whole table is reachable.

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { connectAgent, runCli, startServer, type CliResult } from './helpers/chopmark.ts';
import { createAppDatabase, freePort, startCluster, type Cluster } from './helpers/cluster.ts';
import { PASSPHRASE, tokenFrom } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE chosen (id integer PRIMARY KEY, v text);
INSERT INTO chosen VALUES (1, 'x');
CREATE ROLE other_role;
CREATE TABLE secrets (id integer PRIMARY KEY, api_key text);
INSERT INTO secrets VALUES (1, 'top-secret');
GRANT SELECT ON secrets TO PUBLIC;
GRANT UPDATE (id) ON secrets TO other_role;
CREATE TABLE tokens (id integer PRIMARY KEY, token text);
INSERT INTO tokens VALUES (1, 'token-secret');
GRANT SELECT ON tokens TO PUBLIC;
GRANT SELECT (id) ON tokens TO PUBLIC;
`;

let cluster: Cluster;
let project: string;
let dir: string;
let port: number;
let init: CliResult;

before(async () => {
  cluster = await startCluster();
  const appUrl = await createAppDatabase(cluster, 'app', SCHEMA);
  project = join(cluster.dir, 'project');
  mkdirSync(project);
  dir = join(project, '.chopmark');
  port = await freePort();
  init = await runCli(['init', '--dir', dir, '--tables', 'public.chosen', '--port', String(port), '--client', 'claude', '--client-config', join(project, '.mcp.json'), '--apply'], {
    cwd: project,
    env: { CHOPMARK_DATABASE_URL: appUrl, CHOPMARK_PASSPHRASE: PASSPHRASE },
  });
  assert.equal(init.code, 0, init.stdout + init.stderr);
});

after(() => {
  cluster?.stop();
});

/** The lines listing the tables everyone may reach, one per relation or column list (section "Grants to everyone", group "Tables"). */
function reachLines(output: string): string[] {
  const lines = output.split('\n');
  const section = lines.indexOf('Grants to everyone');
  const start = lines.indexOf('  Tables', section);
  if (section < 0 || start < 0) return [];
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith('    ')) break;
    out.push(line.trim());
  }
  return out;
}

const variants = [
  { table: 'public.secrets', what: 'a column grant to another role on a table readable by everyone', column: 'api_key', value: 'top-secret' },
  { table: 'public.tokens', what: 'a column grant to everyone beside a table grant to everyone', column: 'token', value: 'token-secret' },
];

for (const v of variants) {
  test(`privileges: ${v.what} is reported as the whole table by init, serve and describe`, async () => {
    const missing: string[] = [];
    const atInit = reachLines(init.stdout);
    if (!atInit.includes(`${v.table}: SELECT`)) missing.push(`init does not report the whole of ${v.table}; it reports: ${JSON.stringify(atInit)}`);

    const server = await startServer({ cwd: project, dir, port });
    const agent = await connectAgent(server.base, tokenFrom(project));
    try {
      const atServe = reachLines(server.output());
      if (!atServe.includes(`${v.table}: SELECT`)) missing.push(`serve does not report the whole of ${v.table}; it reports: ${JSON.stringify(atServe)}`);
      const described: { table: string; columns?: string[]; privileges: string[] }[] = (await agent.call('describe', {})).granted_to_everyone.tables;
      if (!described.some((t) => t.table === v.table && t.columns === undefined && t.privileges.includes('SELECT'))) {
        missing.push(`describe does not report the whole of ${v.table}; granted_to_everyone.tables is ${JSON.stringify(described)}`);
      }
      // What the report must cover: read reaches every column of the table.
      const read = await agent.call('read', { sql: `SELECT ${v.column} FROM ${v.table}` });
      assert.deepEqual(read.rows, [[v.value]]);
      assert.deepEqual(missing, [], `read returned ${v.table}.${v.column} = ${JSON.stringify(v.value)}, yet:\n${missing.join('\n')}`);
    } finally {
      await agent.close();
      await server.stop();
    }
  });
}

test('privileges: the column grant to everyone is still reported beside the whole table', async () => {
  const atInit = reachLines(init.stdout);
  assert.ok(atInit.includes('public.tokens (id): SELECT'), atInit.join('\n'));
  // A column grant to another role is not a grant to everyone, and is not listed.
  assert.ok(!atInit.some((l) => l.startsWith('public.secrets (')), atInit.join('\n'));
  assert.equal(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).tables.length, 1);
});
