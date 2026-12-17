// Design section 22.8, second correction: when init writes the client file, it
// asks git whether that file is tracked. If it is, init says so and warns that
// the token is now in a tracked file. It says git will ignore the file only when
// that is true.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runCli } from './helpers/chopmark.ts';
import { createAppDatabase, freePort, startCluster, type Cluster } from './helpers/cluster.ts';
import { PASSPHRASE, unwrapped } from './helpers/scenario.ts';

let cluster: Cluster;
let appUrl: string;

before(async () => {
  cluster = await startCluster();
  appUrl = await createAppDatabase(cluster, 'app', 'CREATE TABLE t (id integer PRIMARY KEY, v text);');
});

after(() => {
  cluster?.stop();
});

const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });

async function initIn(project: string, prefix: string) {
  const result = await runCli(
    ['init', '--dir', join(project, '.chopmark'), '--role-prefix', prefix, '--tables', 'public.t', '--port', String(await freePort()), '--client', 'claude', '--apply'],
    { cwd: project, env: { CHOPMARK_DATABASE_URL: appUrl, CHOPMARK_PASSPHRASE: PASSPHRASE } },
  );
  assert.equal(result.code, 0, result.stdout + result.stderr);
  return result.stdout;
}

test('client file: a .mcp.json git already tracks gets a warning, and no claim that git will ignore it', async () => {
  const project = join(cluster.dir, 'tracked');
  mkdirSync(project);
  git(project, 'init', '-q');
  writeFileSync(join(project, '.mcp.json'), JSON.stringify({ mcpServers: { other: { type: 'http', url: 'http://localhost:1/mcp' } } }));
  git(project, 'add', '.mcp.json');
  const said = await initIn(project, 'tracked');
  assert.match(said, /\n {2}\.gitignore +created; \.mcp\.json is tracked\n/);
  assert.match(unwrapped(said), /\nTo fix git tracks \.mcp\.json, so the next commit of it would record the agent token/);
  assert.match(said, /\n {4}git rm --cached \.mcp\.json\n/, 'the command stands alone on its line');
  assert.doesNotMatch(said, /\.mcp\.json ignored/, "no claim that git ignores it");
  assert.match(readFileSync(join(project, '.mcp.json'), 'utf8'), /Bearer /);
});

test('client file: an untracked .mcp.json that git ignores is said to be ignored', async () => {
  const project = join(cluster.dir, 'ignored');
  mkdirSync(project);
  git(project, 'init', '-q');
  const said = await initIn(project, 'ignored');
  assert.match(said, /\n {2}\.gitignore +created; \.mcp\.json ignored\n/);
  assert.doesNotMatch(said, /is tracked|not ignored|To fix/);
});

test('client file: a .gitignore whose later rule undoes the entry is not taken at its word', async () => {
  const project = join(cluster.dir, 'negated');
  mkdirSync(project);
  git(project, 'init', '-q');
  writeFileSync(join(project, '.gitignore'), '.mcp.json\n!.mcp.json\n');
  const said = await initIn(project, 'negated');
  assert.match(said, /\n {2}\.gitignore +unchanged; \.mcp\.json not ignored\n/);
  assert.match(unwrapped(said), /\nTo fix Another rule in \.gitignore undoes the entry, so \.mcp\.json could be committed\. Remove that rule, or do not commit \.mcp\.json\.\n/);
  assert.doesNotMatch(said, /\.mcp\.json ignored/, "no claim that git ignores it");
});
