// `chopmark demo`: a trial on a throwaway database, in one command (rulings R-DEMO-1 to R-DEMO-14;
// the cases DEMO-01 to DEMO-68 are listed in mysql/TESTCASES.md, "The one-command trial").
//
// This file: what one demo is while it runs, from its screen to the undo. The cases up to DEMO-18
// share one demo and go in order. The other files: demo-environment (a hostile environment, the
// folders), demo-ports, demo-ending and demo-ending-early (signals), demo-leftovers and
// demo-leftovers-live, demo-refusals. Unit tests: src/demo.rs and src/demo_docs_tests.rs.
//
// Only demo-ports.test.ts lets the demo pick its port, since the ten ports it picks from are
// shared by the whole machine; every other file gives --port with a port of the tests' own range.

import assert from 'node:assert/strict';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { after, test } from 'node:test';
import { Browser, chopmarkCommand, connectAgent, runCli, startServer, waitFor, type Agent } from './helpers/chopmark.ts';
import { PG_MAJOR } from './helpers/cluster.ts';
import {
  changeAddresses,
  clusterOf,
  contents,
  customerOne,
  dataDirOf,
  endGround,
  flat,
  listeners,
  newGround,
  NO_TERMINAL,
  onlyFolder,
  postmaster,
  processesOf,
  readerSession,
  real,
  screenOf,
  serveOf,
  shellWords,
  startDemo,
  stillAlive,
  usual,
  walk,
  withGround,
  type DemoRun,
  type Ground,
  type Process,
  type Screen,
} from './helpers/demo.ts';
import { freePort } from './helpers/ports.ts';
import { changeFiles } from './helpers/scenario.ts';

const skip = NO_TERMINAL;
const REASON = 'Sample from chopmark demo: move customer 1 to the pro plan and clear the note.';
const CLIENT = 'chopmark demo sample';

interface Shared {
  g: Ground;
  run: DemoRun;
  screen: Screen;
  pid: number;
  /** Every process seen while the demo started, by command line, with its parent. */
  seen: Process[];
}

let ground: Ground | undefined;
let shared: Promise<Shared> | undefined;

/** The one demo of this file, started by the first case that needs it. */
function theDemo(): Promise<Shared> {
  shared ??= (async () => {
    const g = (ground = newGround());
    const run = g.start(await usual());
    const pid = await run.pid();
    const seen = new Map<string, Process>();
    let watching = true;
    const watch = (async () => {
      while (watching) {
        for (const p of processesOf(pid, g.root)) seen.set(`${p.pid} ${p.command}`, p);
        await new Promise((r) => setTimeout(r, 15));
      }
    })();
    try {
      const screen = await screenOf(run);
      return { g, run, screen, pid, seen: [...seen.values()] };
    } finally {
      watching = false;
      await watch;
    }
  })();
  return shared;
}

after(async () => {
  if (ground) await endGround(ground);
});

/** The sentences of the screen, each on one line. */
const sentences = (text: string): string[] =>
  text
    .split(/\n\s*\n|\n(?=\s*✓)|(?<=[.:])\s+/)
    .map(flat)
    .map((s) => s.trim())
    .filter(Boolean);

const says = (text: string, ...parts: RegExp[]) => assert.ok(sentences(text).some((s) => parts.every((p) => p.test(s))), `no sentence of the screen matches all of ${parts.join(' ')}:\n${text}`);

// ---- the screen (R-DEMO-8) -------------------------------------------------------------------------

test('DEMO-01: the screen says that this is a trial on a throwaway database, which uses none of the person\'s databases, projects or agent settings', { skip }, async () => {
  const { screen } = await theDemo();
  says(screen.text, /\btrial\b/i, /\bthrowaway database\b/i);
  says(screen.text, /\b(?:not|no|none|never)\b/i, /\bdatabases?\b/i, /\bprojects?\b/i, /\bagent/i, /\bsettings\b/i);
});

test('DEMO-02: the screen names the version of Postgres found, the Unix socket as the only way in, both tables, and that init ran', { skip }, async () => {
  const { screen } = await theDemo();
  says(screen.text, new RegExp(`\\bPostgres(?:QL)? ${PG_MAJOR}\\b`));
  says(screen.text, /\bUnix socket\b/i, /\bonly\b/i);
  says(screen.text, /\bpublic\.customers\b/, /\bpublic\.orders\b/);
  says(screen.text, /\binit\b/);
});

test('DEMO-03: the screen says that a sample change waits, that the demo sent it and not an agent, and that nothing is written until the person approves', { skip }, async () => {
  const { screen } = await theDemo();
  says(screen.text, /\bsample change\b/i, /\bwaiting\b/i);
  says(screen.text, /\bdemo\b/i, /\bsent\b/i, /\bnot (?:by )?(?:an|your) agent\b/i);
  says(screen.text, /\bnothing\b/i, /\b(?:written|changed)\b/i, /\buntil you approve\b/i);
});

test('DEMO-04: the address and the passphrase stand alone on their lines, and the screen says that the passphrase unlocks and approves', { skip }, async () => {
  const { screen } = await theDemo();
  const lines = screen.text.split('\n').map((l) => l.trim());
  assert.ok(lines.includes(`http://localhost:${screen.port}/changes/${screen.id}`), screen.text);
  assert.ok(screen.passphrase.length >= 12, `a passphrase init would refuse: ${JSON.stringify(screen.passphrase)}`);
  says(screen.text, /\bunlock\b/i, /\bapprove\b/i);
});

test('DEMO-05: the screen says how to stop, and that everything is then removed', { skip }, async () => {
  const { screen } = await theDemo();
  says(screen.text, /\bstop\b/i, /Ctrl\+C/);
  says(screen.text, /\bdatabase\b/i, /\bfiles?\b/i, /\bremoved\b/i);
});

test('DEMO-06: the line that connects an agent is one line, names the token file, uses the safe launch form with this version, and has --env before --transport', { skip }, async () => {
  const { g, screen } = await theDemo();
  const version = (await runCli(['version'], { cwd: g.cwd })).stdout.trim();
  // What a shell passes on: a line the terminal broke, or a path with no quotes, gives other words.
  assert.deepEqual(shellWords(screen.agentLine), [
    'mcp',
    'add',
    '--env',
    `CHOPMARK_AGENT_TOKEN_FILE=${screen.tokenFile}`,
    `CHOPMARK_MCP_URL=http://localhost:${screen.port}/mcp`,
    '--transport',
    'stdio',
    'chopmark-demo',
    '--',
    '/bin/sh',
    '-c',
    `cd / && exec npx -y chopmark@${version} mcp`,
  ]);
});

test('DEMO-07: what that line names works: chopmark mcp with that token file and address reaches the demo\'s Chopmark, whose agent sees both tables', { skip }, async () => {
  const { g, screen } = await theDemo();
  const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bridge test', version: '1' } } };
  const bridge = await runCli(['mcp'], { cwd: g.cwd, env: { CHOPMARK_AGENT_TOKEN_FILE: screen.tokenFile, CHOPMARK_MCP_URL: `http://localhost:${screen.port}/mcp` }, input: `${JSON.stringify(initialize)}\n` });
  assert.equal(JSON.parse(bridge.stdout.split('\n')[0]!).result?.serverInfo?.name !== undefined, true, bridge.stdout + bridge.stderr);
  const agent: Agent = await connectAgent(`http://localhost:${screen.port}`, readFileSync(screen.tokenFile, 'utf8').trim());
  try {
    const described = await agent.raw('describe', {});
    assert.ok(!described.isError && described.text.includes('customers') && described.text.includes('orders'), described.text);
  } finally {
    await agent.close();
  }
});

// ---- secrets (R-DEMO-8) ----------------------------------------------------------------------------

test('DEMO-08: the token is not on the screen; no file holds the passphrase, and no log the token; no command line held either', { skip }, async () => {
  const { screen, seen, run } = await theDemo();
  const token = readFileSync(screen.tokenFile, 'utf8').trim();
  assert.ok(token.length >= 32, 'the token file holds a token');
  assert.ok(!run.shown().includes(token), 'the token is on the screen');
  const withToken: string[] = [];
  for (const path of walk(screen.folder)) {
    const bytes = contents(path);
    if (!bytes) continue;
    assert.ok(!bytes.includes(screen.passphrase), `${path} holds the passphrase`);
    if (bytes.includes(token)) withToken.push(path);
  }
  // The token file, and the settings init --client writes: never a log.
  for (const path of withToken) assert.ok(path === screen.tokenFile || (path.endsWith('.json') && readFileSync(path, 'utf8').includes('"mcpServers"')), `${path} holds the token`);
  for (const p of seen) assert.ok(!p.command.includes(token) && !p.command.includes(screen.passphrase), `a command line held a secret: ${p.command}`);
});

// ---- the folder, the processes, the listeners (R-DEMO-3, -4, -5) -----------------------------------

test('DEMO-09: everything is in one folder of mode 0700 in the temporary folder: the cluster, its socket, the data directory, the token and the logs; the secrets are 0600', { skip }, async () => {
  const { g, screen } = await theDemo();
  const folder = onlyFolder(g);
  assert.equal(real(screen.folder), real(folder));
  const info = lstatSync(folder);
  assert.ok(info.isDirectory() && info.uid === process.getuid!(), 'a folder of this user');
  assert.equal(info.mode & 0o7777, 0o700);
  clusterOf(folder);
  dataDirOf(folder);
  const socketFolder = postmaster(folder).socketFolder;
  assert.ok(real(socketFolder).startsWith(real(folder)), `the socket is in ${socketFolder}`);
  assert.equal(lstatSync(screen.tokenFile).mode & 0o077, 0, 'the token file is readable by others');
  // Nothing was made in the current folder or in the home folder.
  assert.deepEqual(readdirSync(g.cwd), []);
  assert.deepEqual(walk(g.home), []);
});

test('DEMO-10: no process of the demo listens on a TCP port but serve, on its one port, on loopback; Postgres has no listen address', { skip }, async () => {
  const { g, screen, pid } = await theDemo();
  const folder = onlyFolder(g);
  const mine = processesOf(pid, g.root);
  const server = postmaster(folder);
  assert.ok(mine.some((p) => p.pid === server.pid), 'the demo\'s Postgres is among the processes looked at');
  const found = listeners(mine.map((p) => p.pid));
  assert.ok(found.includes(`127.0.0.1:${screen.port}`), `the review port is not among: ${found.join(', ')}`);
  for (const one of found) assert.ok([`127.0.0.1:${screen.port}`, `[::1]:${screen.port}`].includes(one), `a listener that should not be there: ${one}`);
  assert.equal(server.listenAddress, '', 'Postgres has a listen address');
});

test('DEMO-11: the demo ran init and runs serve, as child processes of the same program', { skip }, async () => {
  const { pid, seen } = await theDemo();
  // The program's last word: target/release/chopmark, or cli.js of another build.
  const program = basename(chopmarkCommand().at(-1)!);
  for (const command of ['init', 'serve']) {
    const found = seen.filter((p) => new RegExp(`${program.replace(/\W/g, '\\$&')} ${command}( |$)`).test(p.command));
    assert.ok(found.length > 0, `no ${command} among:\n${seen.map((p) => p.command).join('\n')}`);
    assert.ok(found.some((p) => p.parent === pid), `${command} is not a child of the demo: ${JSON.stringify(found)}`);
  }
});

test('DEMO-12: init\'s whole output is in a log in the folder', { skip }, async () => {
  const { screen } = await theDemo();
  const cluster = clusterOf(screen.folder);
  const logs = walk(screen.folder, (path) => path === cluster).filter((path) => lstatSync(path).isFile() && readFileSync(path, 'utf8').includes('Tables for the agent\n'));
  const whole = logs.map((path) => readFileSync(path, 'utf8')).filter((text) => text.includes('\nSQL\n') && text.includes('CREATE ROLE') && text.includes('\nNext\n'));
  assert.equal(whole.length, 1, `the logs with init's report: ${logs.join(', ') || 'none'}`);
});

test('DEMO-13: the role that owns the demo\'s database and tables is no superuser, and it is the one init connected as', { skip }, async () => {
  const { screen } = await theDemo();
  const db = await readerSession(screen.folder);
  try {
    const { rows } = await db.query(
      `SELECT r.rolname, r.rolsuper, r.rolcreaterole FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner WHERE c.oid IN ('public.customers'::regclass, 'public.orders'::regclass)
       UNION ALL SELECT r.rolname, r.rolsuper, r.rolcreaterole FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba WHERE d.datname = current_database()`,
    );
    const operator = JSON.parse(readFileSync(join(dataDirOf(screen.folder), 'config.json'), 'utf8')).operator;
    assert.equal(rows.length, 3);
    for (const row of rows) assert.deepEqual(row, { rolname: operator, rolsuper: 'f', rolcreaterole: 't' });
  } finally {
    await db.end();
  }
});

// ---- the sample change (R-DEMO-6) ------------------------------------------------------------------

test('DEMO-14: one change waits, proposed over MCP by "chopmark demo sample": customer 1 goes from free to pro and its note becomes null', { skip }, async () => {
  const { screen } = await theDemo();
  const changes = changeFiles(dataDirOf(screen.folder));
  assert.equal(changes.length, 1);
  const [change] = changes;
  assert.equal(change.id, screen.id);
  // agentName is the name an MCP client gives; only propose and propose_undo write it.
  assert.deepEqual(
    { kind: change.kind, status: change.status, action: change.action, agentName: change.agentName, table: change.table, reason: change.reason, operations: change.operations.map((o: any) => ({ key: { id: String(o.key.id) }, set: o.set })) },
    { kind: 'change', status: 'pending', action: 'update', agentName: CLIENT, table: { schema: 'public', name: 'customers' }, reason: REASON, operations: [{ key: { id: '1' }, set: { plan: 'pro', note: null } }] },
  );
  const cell = (cells: (string | null)[], name: string) => cells[change.columns.findIndex((c: { name: string }) => c.name === name)];
  const [row] = change.rows;
  assert.equal(cell(row.before, 'plan'), 'free');
  assert.ok(cell(row.before, 'note'), 'the note holds a text before');
  assert.equal(cell(row.after, 'plan'), 'pro');
  assert.equal(cell(row.after, 'note'), null);
  assert.equal((await customerOne(screen.folder)).plan, 'free', 'nothing is written before the approval');
});

// ---- the decision and the undo (R-DEMO-9) -----------------------------------------------------------

test('DEMO-15: u before the approval proposes nothing', { skip }, async () => {
  const { run, screen } = await theDemo();
  run.type('u\n');
  await new Promise((r) => setTimeout(r, 2500));
  assert.ok(!run.ended(), run.shown());
  assert.equal(changeFiles(dataDirOf(screen.folder)).length, 1);
});

let noteBefore: string | null = null;

test('DEMO-16: once the person approves on the page with the passphrase shown, the demo says that it was applied and how many rows, and offers the undo', { skip }, async () => {
  const { run, screen } = await theDemo();
  noteBefore = (await customerOne(screen.folder)).note;
  const from = run.shown().length;
  const browser = await Browser.unlocked(screen.port, screen.passphrase);
  const answer = await browser.decide(screen.id, 'approve', screen.passphrase);
  assert.ok(answer.status < 400, `${answer.status}: ${answer.text.slice(0, 500)}`);
  const said = await waitFor('the demo to say that the change was applied', async () => (/\bundo\b[^]*\n/i.test(run.shown().slice(from)) ? flat(run.shown().slice(from)) : undefined));
  assert.match(said, /\bapplied\b/i);
  assert.match(said, /\b1 row\b/);
  assert.match(said, /\bu\b.{0,40}\bEnter\b/);
  assert.deepEqual(await customerOne(screen.folder), { plan: 'pro', note: null });
});

test('DEMO-17: u and Enter propose the undo through propose_undo and print its address; nothing is written yet', { skip }, async () => {
  const { run, screen } = await theDemo();
  run.type('u\n');
  const [, undo] = await waitFor('the address of the undo', async () => {
    const all = [...new Map(changeAddresses(run.shown()).map((a) => [a.id, a])).values()];
    return all.length > 1 ? all : undefined;
  });
  assert.equal(undo!.port, screen.port);
  const record = changeFiles(dataDirOf(screen.folder)).find((c) => c.id === undo!.id);
  assert.deepEqual({ kind: record?.kind, undoOf: record?.undoOf, status: record?.status }, { kind: 'undo', undoOf: screen.id, status: 'pending' });
  // Only a change made over MCP has a client's name. serve keeps the name of the last client that
  // connected, which here was another case's, so the name itself is not looked at.
  assert.ok(record.agentName, 'the undo was not proposed over MCP');
  assert.equal((await customerOne(screen.folder)).plan, 'pro');
});

test('DEMO-18: that undo is approved like any change, and puts the row back', { skip }, async () => {
  const { run, screen } = await theDemo();
  const undo = changeAddresses(run.shown()).find((a) => a.id !== screen.id);
  assert.ok(undo, 'no undo was proposed');
  const browser = await Browser.unlocked(screen.port, screen.passphrase);
  const answer = await browser.decide(undo.id, 'approve', screen.passphrase);
  assert.ok(answer.status < 400, `${answer.status}: ${answer.text.slice(0, 500)}`);
  await waitFor('the undo to be applied', async () => changeFiles(dataDirOf(screen.folder)).find((c) => c.id === undo.id)?.status === 'applied');
  assert.deepEqual(await customerOne(screen.folder), { plan: 'free', note: noteBefore });
  assert.ok(!run.ended(), `the demo goes on until it is stopped: ${run.shown()}`);
});

// ---- a demo of the case's own -----------------------------------------------------------------------

test('DEMO-19: a sample change the person rejects: the demo says so, writes nothing, and goes on until it is stopped', { skip }, async () => {
  await withGround(async (g) => {
    const { run, screen } = await startDemo(g);
    const from = run.shown().length;
    const browser = await Browser.unlocked(screen.port, screen.passphrase);
    const answer = await browser.decide(screen.id, 'reject', screen.passphrase);
    assert.ok(answer.status < 400, `${answer.status}: ${answer.text.slice(0, 500)}`);
    const said = await waitFor('the demo to say that the change was rejected', async () => (/\breject/i.test(run.shown().slice(from)) ? run.shown().slice(from) : undefined));
    assert.doesNotMatch(said, /\bapplied\b/i);
    assert.equal((await customerOne(screen.folder)).plan, 'free');
    assert.ok(!run.ended(), run.shown());
  });
});

test('DEMO-20: the data directory in the folder is an ordinary one: serve started by hand with --dir accepts it and shows the change', { skip }, async () => {
  await withGround(async (g) => {
    const { run, screen } = await startDemo(g);
    // The demo is held still while its serve is stopped and another one is started by hand.
    await run.signal('SIGSTOP');
    const own = serveOf(screen.folder);
    process.kill(own.pid, 'SIGTERM');
    const dir = dataDirOf(screen.folder);
    await stillAlive([own.pid]);
    const server = await startServer({ cwd: g.cwd, dir, port: await freePort() });
    try {
      const page = await (await Browser.unlocked(server.port, screen.passphrase)).open(screen.id);
      assert.equal(page.status, 200);
      assert.ok(page.html.includes(CLIENT), 'the page names who proposed the change');
    } finally {
      await server.stop();
    }
    assert.ok(existsSync(dir));
  });
});
