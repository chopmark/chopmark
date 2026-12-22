// Design section 17, finding 2 (third review): init --replace onto another
// database must never leave this database's change records moved aside while
// the configuration still names this database. The folder move and the new
// configuration are the last steps; a failure at any earlier point leaves the
// data directory exactly as it was; a move left half-finished (the process
// killed between the move and the save) is marked, and serve refuses to start
// on it, saying how to finish or undo it.
//
// Database A holds a change waiting for review. Each test copies that data
// directory and runs init --replace onto database B, where something fails
// after the SQL has committed (B's pg_hba.conf refuses a role's login), or the
// process is killed while its COMMIT waits (B waits for a synchronous standby
// that does not exist). Then serve, started on the copy, must still be serving
// A with the change waiting.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { chopmarkCommand, connectAgent, runCli, startServer, waitFor } from './helpers/chopmark.ts';
import { APP_OWNER, APP_OWNER_PASSWORD, createAppDatabase, freePort, startCluster, type Cluster } from './helpers/cluster.ts';
import { PASSPHRASE, tokenFrom, unwrapped } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE customers (id integer PRIMARY KEY, plan text NOT NULL);
INSERT INTO customers VALUES (1, 'free');
`;

let a: Cluster;
let b: Cluster;
let template: string;
let waiting: string;
let copies = 0;

before(async () => {
  a = await startCluster();
  const urlA = await createAppDatabase(a, 'app', SCHEMA);
  b = await startCluster({ hba: ['host noreader chopmark_reader 127.0.0.1/32 reject', 'host nowriter chopmark_writer 127.0.0.1/32 reject'] });
  for (const name of ['noreader', 'nowriter', 'slowcommit', 'ok']) await createAppDatabase(b, name, SCHEMA);
  template = join(a.dir, 'template');
  mkdirSync(template);
  const port = await freePort();
  const first = await runCli(['init', '--dir', join(template, '.chopmark'), '--tables', 'public.customers', '--port', String(port), '--client', 'claude', '--client-config', join(template, '.mcp.json'), '--apply'], {
    cwd: template,
    env: { CHOPMARK_DATABASE_URL: urlA, CHOPMARK_PASSPHRASE: PASSPHRASE },
  });
  assert.equal(first.code, 0, first.stdout + first.stderr);
  const server = await startServer({ cwd: template, dir: join(template, '.chopmark'), port });
  const agent = await connectAgent(server.base, tokenFrom(template));
  try {
    waiting = (await agent.call('propose', { table: 'public.customers', reason: 'Customer 1 moves to pro.', operations: [{ key: { id: '1' }, set: { plan: 'pro' } }] })).change_id;
  } finally {
    await agent.close();
    await server.stop();
  }
});

after(() => {
  a?.stop();
  b?.stop();
});

/** A fresh copy of the project set up for A, with the change waiting. */
function copyProject(): { project: string; dir: string } {
  const project = join(a.dir, `copy${++copies}`);
  cpSync(template, project, { recursive: true });
  return { project, dir: join(project, '.chopmark') };
}

/** Every file and folder of the project with its content's digest (serve.lock only by name: it holds a process id). */
function snapshot(project: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (path: string) => {
    for (const name of readdirSync(path)) {
      const full = join(path, name);
      const rel = relative(project, full);
      if (statSync(full).isDirectory()) {
        out[rel + '/'] = 'folder';
        walk(full);
      } else {
        out[rel] = name === 'serve.lock' ? 'lock' : createHash('sha256').update(readFileSync(full)).digest('hex').slice(0, 16);
      }
    }
  };
  walk(project);
  return out;
}

/** What changed between two snapshots, one line each. */
function differences(before: Record<string, string>, now: Record<string, string>): string[] {
  const out: string[] = [];
  for (const k of Object.keys(before)) if (!(k in now)) out.push(`gone: ${k}`);
  for (const k of Object.keys(now)) if (!(k in before)) out.push(`new: ${k}`);
  for (const k of Object.keys(before)) if (k in now && now[k] !== before[k]) out.push(`changed: ${k}`);
  return out;
}

/** The data directory must be as it was, and serve on it must still serve A with the change waiting. */
async function asItWas(project: string, before: Record<string, string>, output: string): Promise<void> {
  const problems = differences(before, snapshot(project)).map((d) => `data directory: ${d}`);
  try {
    await serveStillOnA(project);
  } catch (error) {
    problems.push(`serve: ${(error as Error).message.split('\n').slice(0, 3).join(' | ')}`);
  }
  assert.deepEqual(problems, [], `init --replace said:\n${output}\n`);
}

function replaceArgs(project: string, database: string): { args: string[]; env: Record<string, string> } {
  return {
    args: ['init', '--replace', '--dir', join(project, '.chopmark'), '--tables', 'public.customers', '--client', 'claude', '--client-config', join(project, '.mcp.json'), '--apply'],
    env: { CHOPMARK_DATABASE_URL: b.url(APP_OWNER, APP_OWNER_PASSWORD, database), CHOPMARK_PASSPHRASE: PASSPHRASE },
  };
}

/** serve on the project: it must start on A and still show the change waiting. Returns its first lines. */
async function serveStillOnA(project: string): Promise<string> {
  const server = await startServer({ cwd: project, dir: join(project, '.chopmark') });
  try {
    // The agent's token for A, as every copy had it before init --replace.
    const agent = await connectAgent(server.base, tokenFrom(template));
    try {
      const status = await agent.raw('status', { change_id: waiting });
      assert.equal(status.isError, false, `serve started, but the change waiting on A is gone: ${status.text}\nserve said:\n${server.output()}`);
      assert.equal(JSON.parse(status.text).status, 'pending');
    } finally {
      await agent.close();
    }
    assert.match(server.output(), new RegExp(`\\nDatabase\\n {2}app on 127\\.0\\.0\\.1:${a.port}, Postgres `));
    return server.output();
  } finally {
    await server.stop();
  }
}

for (const c of [
  { name: 'the reader cannot log in to the new database', database: 'noreader', said: /^chopmark: The role chopmark_reader cannot log in\.$/m },
  { name: 'the writer cannot log in to the new database', database: 'nowriter', said: /^chopmark: The role chopmark_writer cannot log in\.$/m },
]) {
  test(`init --replace onto another database: when ${c.name}, after the SQL committed, the data directory is exactly as it was`, async () => {
    const { project } = copyProject();
    const before = snapshot(project);
    const { args, env } = replaceArgs(project, c.database);
    const result = await runCli(args, { cwd: project, env });
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.match(result.stderr, c.said);
    // Design section 23.16, S8: not "Done" first; what is in place, what to change in
    // pg_hba.conf, and the command to run next, which here keeps --replace.
    assert.doesNotMatch(result.stdout, /are in place|can log in/);
    assert.match(result.stderr, /\nAlready done\n {2}The roles chopmark_reader and chopmark_writer with their grants/);
    assert.match(unwrapped(result.stderr), /The data directory \S+ was left as it was\./);
    assert.match(unwrapped(result.stderr), /scram-sha-256/);
    assert.match(result.stderr, /\n {7}SELECT pg_reload_conf\(\);\n/);
    assert.match(result.stderr, /\n {2}3\. Run init again\. It gives the roles new passwords:\n {7}\S+ init --tables public\.customers --client claude --client-config \.mcp\.json --replace\n/);
    assert.doesNotMatch(unwrapped(result.stderr), /\.\./);
    await asItWas(project, before, result.stdout + result.stderr);
  });
}

test('init --replace onto another database, killed while its COMMIT waits: the data directory is exactly as it was', async () => {
  const { project } = copyProject();
  const before = snapshot(project);
  const admin: pg.Client = await b.connect('postgres');
  await admin.query("ALTER SYSTEM SET synchronous_standby_names = 'nobody'");
  await admin.query('SELECT pg_reload_conf()');
  const { args, env } = replaceArgs(project, 'slowcommit');
  const [command, ...prefix] = chopmarkCommand();
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CHOPMARK_')));
  const child = spawn(command!, [...prefix, ...args], { cwd: project, env: { ...inherited, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (d: Buffer) => (output += d.toString()));
  child.stderr.on('data', (d: Buffer) => (output += d.toString()));
  const exited = new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
  try {
    await waitFor(
      'init to wait in its COMMIT',
      async () => {
        // An init that ended has nothing left to wait in: the case did not run, and what init said is why.
        if (child.exitCode !== null || child.signalCode !== null) assert.fail(`init ended (exit ${child.exitCode ?? child.signalCode}) before it waited in its COMMIT:\n${output}`);
        return Number((await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = 'chopmark init' AND wait_event = 'SyncRep'")).rows[0].n) > 0;
      },
      30_000,
    );
    child.kill('SIGKILL');
    await exited;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await admin.query('ALTER SYSTEM RESET synchronous_standby_names');
    await admin.query('SELECT pg_reload_conf()');
    await admin.end();
  }
  await asItWas(project, before, output);
});

/**
 * The state a kill between moving the records and saving the new configuration
 * leaves (interface section 4): the records in the moved-aside folder, the new
 * configuration staged beside the old one, and the marker naming both databases.
 * Made from a real, finished init --replace onto B by putting its last step back.
 */
async function halfFinished(): Promise<{ project: string; dir: string; folder: string }> {
  const { project, dir } = copyProject();
  const { args, env } = replaceArgs(project, 'ok');
  const done = await runCli(args, { cwd: project, env });
  assert.equal(done.code, 0, done.stdout + done.stderr);
  const folders = readdirSync(dir).filter((n) => n.startsWith('moved-aside-'));
  assert.equal(folders.length, 1, folders.join(', '));
  const folder = join(dir, folders[0]!);
  const configB = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
  const configA = JSON.parse(readFileSync(join(folder, 'config.json'), 'utf8'));
  renameSync(join(dir, 'config.json'), join(dir, 'config.json.next'));
  cpSync(join(folder, 'config.json'), join(dir, 'config.json'));
  rmSync(join(dir, 'changes'), { recursive: true, force: true });
  writeFileSync(
    join(dir, 'moving-aside.json'),
    JSON.stringify({ format: 1, startedAt: new Date().toISOString(), folder, from: configA.database.label, to: configB.database.label }, null, 2) + '\n',
    { mode: 0o600 },
  );
  return { project, dir, folder };
}

async function serveRefusesOn(project: string): Promise<string> {
  const refused = await runCli(['serve', '--dir', join(project, '.chopmark'), '--port', String(await freePort())], { cwd: project, timeoutMs: 8_000 }).catch(
    (error: Error) => ({ code: -1, stdout: '', stderr: String(error) }),
  );
  assert.notEqual(refused.code, -1, `serve started on a data directory whose records were half moved aside:\n${refused.stderr}`);
  assert.equal(refused.code, 1, refused.stdout + refused.stderr);
  assert.doesNotMatch(refused.stdout, /Review page:/);
  return refused.stderr;
}

/** The shell commands serve printed after "<label> ... run:", on a line of their own, indented four. */
function commandAfter(said: string, label: RegExp): string {
  const lines = said.split('\n');
  const i = lines.findIndex((l) => label.test(l));
  const j = lines.findIndex((l, k) => k > i && l.startsWith('    '));
  assert.ok(i >= 0 && j > i, `no command after ${label} in:\n${said}`);
  return lines[j]!.trim();
}

test('a move left half-finished: serve refuses and says how to undo it; undoing it gives back A with its change waiting', async () => {
  const { project, dir, folder } = await halfFinished();
  const said = await serveRefusesOn(project);
  assert.match(said, /init --replace stopped/);
  assert.ok(said.includes(folder), said);
  const undo = commandAfter(said, /^ {2}To go back to app on 127\.0\.0\.1:\d+/);
  const ran = spawnSync('sh', ['-c', undo], { encoding: 'utf8' });
  assert.equal(ran.status, 0, `${undo}\n${ran.stderr}`);
  assert.ok(!existsSync(join(dir, 'moving-aside.json')));
  await serveStillOnA(project);
});

test('a move left half-finished: following serve\'s instructions to finish it gives a data directory set up for B', async () => {
  const { project } = await halfFinished();
  const said = await serveRefusesOn(project);
  const finish = commandAfter(said, /^ {2}To finish setting up for ok on 127\.0\.0\.1:\d+/);
  const ran = spawnSync('sh', ['-c', finish], { encoding: 'utf8' });
  assert.equal(ran.status, 0, `${finish}\n${ran.stderr}`);
  const server = await startServer({ cwd: project, dir: join(project, '.chopmark') });
  try {
    assert.match(server.output(), new RegExp(`\\nDatabase\\n {2}ok on 127\\.0\\.0\\.1:${b.port}, Postgres `));
  } finally {
    await server.stop();
  }
});
