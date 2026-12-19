// The stdio bridge holds the agent's token and nothing else (rulings S1-1, S1-2 and S1-11;
// engines/T13/RULINGS-T13.md, sections 1 and 2). Written by the test author before the command
// exists.
//
// TOKEN-01 to -04 (S1-1): the bridge works without Chopmark's data directory. The places it could
//   look by default (./.chopmark and CHOPMARK_DIR) are unreadable (01), or hold named pipes in place
//   of config.json and serve.lock, which show any open (02); on macOS, sandbox-exec denies it every
//   read of the real data directory and project folder while both are its defaults (03); lsof on the
//   running bridge shows no file there and no connection but to serve's port (04).
// TOKEN-05 to -10 (S1-2): the token from CHOPMARK_AGENT_TOKEN and from the file CHOPMARK_AGENT_TOKEN_FILE
//   names; a token given as an argument is refused and never used; no token, both, a file that cannot
//   be read, and a value that is not a token: the bridge starts and answers every request with the
//   ruled sentence, sends nothing, and writes nothing for a notification. The token is never on
//   standard output or standard error, nor in the process's arguments.
// TOKEN-11 (S1-11): a wrong token gets its own sentence, never "not running".

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { sleep } from './helpers/chopmark.ts';
import { TEMP_PREFIX } from './helpers/cluster.ts';
import {
  argumentsOf,
  assertBridgeError,
  assertFiltered,
  assertProtocolOnly,
  assertSame,
  assertTokenNowhere,
  bridgeEnv,
  call,
  fifoOpenedForReading,
  initialize,
  lsof,
  makeFifo,
  startBridge,
  watchPort,
  WORDS,
  type Bridge,
  type Watched,
} from './helpers/bridge.ts';
import { startScenario, unwrapped, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE customers (id integer PRIMARY KEY, plan text NOT NULL);
INSERT INTO customers VALUES (41, 'free'), (42, 'free');
`;

/** A text that looks like an agent token and is not this installation's. */
const FAKE = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCd';

let s: Scenario;
let work: string;
let watched: Watched;
const started: Bridge[] = [];

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.customers'], noAgent: true });
  work = mkdtempSync(join(tmpdir(), TEMP_PREFIX));
  // Where a bridge that must not connect would connect: it records every connection.
  watched = await watchPort();
});

after(async () => {
  for (const b of started) await b.stop();
  await watched?.close();
  await s?.stop();
  if (work) {
    unlock(work);
    rmSync(work, { recursive: true, force: true });
  }
});

/** Gives every folder and file under `dir` back to its owner, so it can be removed. */
function unlock(dir: string): void {
  try {
    chmodSync(dir, 0o700);
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const st = statSync(path, { throwIfNoEntry: false });
      if (st?.isDirectory()) unlock(path);
      else if (st?.isFile()) chmodSync(path, 0o600);
    }
  } catch {
    // Removed already.
  }
}

function folder(...parts: string[]): string {
  const dir = join(work, ...parts);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function bridgeWith(options: Parameters<typeof startBridge>[0]): Bridge {
  const b = startBridge(options);
  started.push(b);
  return b;
}

const watchedUrl = () => `http://127.0.0.1:${watched.port}/mcp`;

/** Initialize, tools/list, describe and read, each as serve answers it over HTTP. */
async function session(b: Bridge, what: string): Promise<void> {
  await assertSame(b, s.port, s.token, initialize(1), `${what}: initialize`);
  await assertSame(b, s.port, s.token, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, `${what}: tools/list`);
  await assertSame(b, s.port, s.token, call(3, 'describe'), `${what}: describe`);
  await assertSame(b, s.port, s.token, call(4, 'read', { sql: 'SELECT id, plan FROM public.customers ORDER BY id' }), `${what}: read`);
  await assertSame(b, s.port, s.token, call(5, 'status', { change_id: '00000000-0000-4000-8000-000000000000' }), `${what}: status`);
}

/** Ends the bridge's input; it must exit 0 having written only protocol messages, and never the token. */
async function finish(b: Bridge, what: string, token = s.token): Promise<void> {
  b.end();
  assert.deepEqual(await b.exited(), { code: 0, signal: null }, `${what}: ${b.stderr()}`);
  assertProtocolOnly(b, what);
  assertTokenNowhere(b, token, what);
  assertFiltered(b.stderr(), what);
}

// ---- S1-1: no data directory -------------------------------------------------------------------

test('TOKEN-01: the bridge works with the data directories it could find by default unreadable', async () => {
  const cwd = folder('t01', 'cwd');
  const decoy = folder('t01', 'decoy');
  const local = folder('t01', 'cwd', '.chopmark');
  for (const dir of [decoy, local]) {
    writeFileSync(join(dir, 'config.json'), '{"version": 1, "port": 1, "tokenSha256": "0"}\n');
    chmodSync(dir, 0o000);
  }
  try {
    // CHOPMARK_PORT names a port where nothing listens: a bridge that took the port from anywhere but
    // its address would fail.
    const b = bridgeWith({ env: bridgeEnv(s.port, s.token, { CHOPMARK_DIR: decoy, CHOPMARK_PORT: '1' }), cwd });
    await session(b, 'unreadable data directories');
    await finish(b, 'unreadable data directories');
  } finally {
    chmodSync(decoy, 0o700);
    chmodSync(local, 0o700);
  }
});

test('TOKEN-02: the bridge never opens config.json or serve.lock where it could find them', async () => {
  const cwd = folder('t02', 'cwd');
  const local = folder('t02', 'cwd', '.chopmark');
  const decoy = folder('t02', 'decoy');
  const home = folder('t02', 'home');
  const fifos = [join(local, 'config.json'), join(local, 'serve.lock'), join(decoy, 'config.json'), join(decoy, 'serve.lock')];
  for (const f of fifos) makeFifo(f);
  const opened = new Set<string>();
  const poll = setInterval(() => {
    for (const f of fifos) if (fifoOpenedForReading(f)) opened.add(f);
  }, 5);
  try {
    const b = bridgeWith({ env: bridgeEnv(s.port, s.token, { CHOPMARK_DIR: decoy, HOME: home }), cwd });
    await sleep(500);
    await session(b, 'named pipes in place of config.json');
    await finish(b, 'named pipes in place of config.json');
  } finally {
    clearInterval(poll);
  }
  assert.deepEqual([...opened], [], `the bridge opened ${[...opened].join(', ')} (S1-1: it never opens Chopmark's data directory or config.json)`);
});

test('TOKEN-03: on macOS, with every read of the real data directory and project folder denied, the bridge works there', { skip: platform() !== 'darwin' && 'sandbox-exec is macOS only' }, async () => {
  const project = realpathSync(s.projectDir);
  const profile = `(version 1)(allow default)(deny file-read* file-write* (subpath ${JSON.stringify(project)}))`;
  // The sandbox does deny: the same profile cannot read the configuration.
  const probe = spawnSync('sandbox-exec', ['-p', profile, '/bin/cat', join(project, '.chopmark', 'config.json')], { encoding: 'utf8' });
  assert.notEqual(probe.status, 0, `the sandbox did not deny the read: ${probe.stdout.slice(0, 80)}`);
  // The bridge is given every default path to the real data directory: the project folder as its
  // working directory, and CHOPMARK_DIR. It may read neither, and works.
  const b = bridgeWith({ env: bridgeEnv(s.port, s.token, { CHOPMARK_DIR: s.dataDir }), cwd: s.projectDir, prefix: ['sandbox-exec', '-p', profile] });
  await session(b, 'the data directory denied by the sandbox');
  await finish(b, 'the data directory denied by the sandbox');
});

test('TOKEN-04: while a call is in flight the bridge holds no file of Chopmark and no connection but to serve', async (t) => {
  const cwd = folder('t04', 'cwd');
  const b = bridgeWith({ env: bridgeEnv(s.port, s.token), cwd });
  await assertSame(b, s.port, s.token, initialize(1), 'initialize');
  if (lsof(b.pid) === null) {
    t.skip('lsof is not available');
    await finish(b, 'lsof');
    return;
  }
  b.send(call('slow', 'read', { sql: 'SELECT pg_catalog.pg_sleep(2)' }));
  await sleep(700);
  const seen = lsof(b.pid)!;
  await b.answer('slow');
  const places = [s.projectDir, s.dataDir, s.cluster.dir, realpathSync(s.cluster.dir)];
  for (const f of seen.files) {
    if (f.fd === 'cwd' || f.fd === 'txt') continue;
    assert.ok(!places.some((p) => f.name.startsWith(p)), `the bridge holds ${f.name} (fd ${f.fd})`);
  }
  assert.ok(seen.tcp.length >= 1, `no connection to serve while a call was in flight: ${JSON.stringify(seen)}`);
  for (const c of seen.tcp) {
    assert.match(c, /->(?:127\.0\.0\.1|\[::1\]):(\d+)$/, `a connection that is not to this machine: ${c}`);
    assert.ok(c.endsWith(`:${s.port}`), `a connection to another port than serve's (${s.port}): ${c}; the database is on ${s.cluster.port}`);
  }
  await finish(b, 'lsof');
});

// ---- S1-2: where the token comes from ----------------------------------------------------------

test('TOKEN-05: the token comes from the file CHOPMARK_AGENT_TOKEN_FILE names, white space at both ends removed', async () => {
  for (const [name, text] of [
    ['token-line', `${s.token}\n`],
    ['token-padded', `\n  ${s.token}\t \r\n`],
  ] as const) {
    const file = join(folder('t05'), name);
    writeFileSync(file, text, { mode: 0o600 });
    const b = bridgeWith({ env: { CHOPMARK_AGENT_TOKEN_FILE: file, CHOPMARK_MCP_URL: `http://localhost:${s.port}/mcp`, CHOPMARK_INVOKED_AS: 'chopmark' }, cwd: folder('t05') });
    await assertSame(b, s.port, s.token, initialize(1), `${name}: initialize`);
    await assertSame(b, s.port, s.token, call(2, 'describe'), `${name}: describe`);
    await finish(b, name);
  }
  // The variable, with white space at both ends.
  const b = bridgeWith({ env: bridgeEnv(s.port, ` ${s.token}\n`), cwd: folder('t05') });
  await assertSame(b, s.port, s.token, initialize(1), 'the variable with white space');
  await finish(b, 'the variable with white space');
});

test('TOKEN-06: a token given as an argument is refused, never repeated and never used', async () => {
  const url = watchedUrl();
  for (const [args, message] of [
    [['--token', FAKE], WORDS.usageToken],
    [[`--token=${FAKE}`], WORDS.usageToken],
    [['--agent-token', FAKE], WORDS.usageToken],
    [[`--agent-token=${FAKE}`], WORDS.usageToken],
    [[FAKE], WORDS.usageOther],
    [['--url', url, FAKE], WORDS.usageOther],
    [[`--${FAKE}`], WORDS.usageOther],
    [['--url'], WORDS.usageOther],
    [['--url', url, '--url', url], WORDS.usageOther],
    [['--dir', folder('t06')], WORDS.usageOther],
  ] as const) {
    // With the real token in the environment too: the argument still stops it, and nothing is sent.
    for (const env of [{ CHOPMARK_MCP_URL: url, CHOPMARK_INVOKED_AS: 'chopmark' }, { CHOPMARK_MCP_URL: url, CHOPMARK_INVOKED_AS: 'chopmark', CHOPMARK_AGENT_TOKEN: s.token }]) {
      const b = bridgeWith({ env, cwd: folder('t06'), args: [...args] });
      // Standard input stays open: a usage error ends the bridge before it reads anything.
      const ended = await b.exited(10_000);
      const what = `chopmark mcp ${args.map((a) => a.replace(FAKE, '<token>')).join(' ')}`;
      assert.deepEqual(ended, { code: 2, signal: null }, `${what}: ${b.stderr()}`);
      assert.equal(b.stdout(), '', `${what}: standard output`);
      assert.equal(unwrapped(b.stderr()).trim(), `chopmark: ${message} Run "chopmark help" for usage.`, what);
      assert.ok(!b.stderr().includes(FAKE) && !b.stderr().includes(FAKE.slice(0, 16)), `${what}: the argument is repeated on standard error`);
      assertTokenNowhere(b, s.token, what);
    }
  }
  await sleep(200);
  assert.equal(watched.connections.length, 0, 'a bridge given its token as an argument connected');
});

test('TOKEN-07: with no token the bridge starts, answers every request with the ruled sentence, and sends nothing', async () => {
  const b = bridgeWith({ env: { CHOPMARK_MCP_URL: watchedUrl(), CHOPMARK_INVOKED_AS: 'chopmark' }, cwd: folder('t07') });
  b.send(initialize(1));
  assertBridgeError(await b.answer(1), 1, WORDS.noToken, 'initialize');
  b.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  b.send({ jsonrpc: '2.0', id: 'two', method: 'tools/list' });
  assertBridgeError(await b.answer('two'), 'two', WORDS.noToken, 'tools/list');
  b.send(call(3, 'describe'));
  assertBridgeError(await b.answer(3), 3, WORDS.noToken, 'tools/call');
  b.send('{"jsonrpc": "2.0", "id": 4, "method"');
  assertBridgeError(await b.answer(null), null, WORDS.noToken, 'a malformed line');
  b.send('');
  b.send({ jsonrpc: '2.0', id: 5, method: 'ping' });
  assertBridgeError(await b.answer(5), 5, WORDS.noToken, 'ping');
  await sleep(300);
  assert.equal(b.lines().length, 5, `one answer for each request, none for the notification or the blank line: ${b.stdout()}`);
  assert.ok(b.running(), 'the bridge keeps running');
  assert.equal(watched.connections.length, 0, 'the bridge connected with no token');
  await finish(b, 'no token');
});

test('TOKEN-08: both variables, a file that cannot be read: their own sentences', async () => {
  const dir = folder('t08');
  const file = join(dir, 'token');
  writeFileSync(file, `${s.token}\n`, { mode: 0o600 });
  const locked = join(dir, 'locked');
  writeFileSync(locked, `${s.token}\n`, { mode: 0o000 });
  const missing = join(dir, 'missing');
  const strange = join(dir, 'tok\u001b[31mred');
  for (const [what, env, sentence] of [
    ['both', { CHOPMARK_AGENT_TOKEN: s.token, CHOPMARK_AGENT_TOKEN_FILE: file }, WORDS.twice],
    ['a missing file', { CHOPMARK_AGENT_TOKEN_FILE: missing }, WORDS.noFile(missing)],
    ['a file this user may not read', { CHOPMARK_AGENT_TOKEN_FILE: locked }, WORDS.noFile(locked)],
    ['a path with an escape character', { CHOPMARK_AGENT_TOKEN_FILE: strange }, WORDS.noFile(join(dir, 'tok<U+001B>[31mred'))],
  ] as const) {
    const b = bridgeWith({ env: { CHOPMARK_MCP_URL: watchedUrl(), CHOPMARK_INVOKED_AS: 'chopmark', ...env }, cwd: dir });
    b.send(initialize(1));
    assertBridgeError(await b.answer(1), 1, sentence, what);
    b.send(call(2, 'describe'));
    assertBridgeError(await b.answer(2), 2, sentence, `${what}, a second request`);
    await finish(b, what);
  }
  chmodSync(locked, 0o600);
  assert.equal(watched.connections.length, 0, 'a bridge without a usable token connected');
});

test('TOKEN-09: a value that is not a token is never sent: it could add headers to the request', async () => {
  const dir = folder('t09');
  const twoLines = join(dir, 'two-lines');
  writeFileSync(twoLines, `${s.token}\n${s.token}\n`, { mode: 0o600 });
  const empty = join(dir, 'empty');
  writeFileSync(empty, '', { mode: 0o600 });
  const long = join(dir, 'long');
  writeFileSync(long, 'a'.repeat(5000), { mode: 0o600 });
  for (const [what, env, sentence] of [
    ['a header in the variable', { CHOPMARK_AGENT_TOKEN: `${FAKE}\r\nX-Injected: yes` }, WORDS.badEnv],
    ['a space inside', { CHOPMARK_AGENT_TOKEN: 'two words' }, WORDS.badEnv],
    ['a character serve does not take', { CHOPMARK_AGENT_TOKEN: `${FAKE}"` }, WORDS.badEnv],
    ['513 characters', { CHOPMARK_AGENT_TOKEN: 'a'.repeat(513) }, WORDS.badEnv],
    ['two lines in the file', { CHOPMARK_AGENT_TOKEN_FILE: twoLines }, WORDS.badFile(twoLines)],
    ['an empty file', { CHOPMARK_AGENT_TOKEN_FILE: empty }, WORDS.badFile(empty)],
    ['a file of 5000 bytes', { CHOPMARK_AGENT_TOKEN_FILE: long }, WORDS.badFile(long)],
  ] as const) {
    const b = bridgeWith({ env: { CHOPMARK_MCP_URL: watchedUrl(), CHOPMARK_INVOKED_AS: 'chopmark', ...env }, cwd: dir });
    b.send(initialize(1));
    assertBridgeError(await b.answer(1), 1, sentence, what);
    await finish(b, what, 'X-Injected');
  }
  await sleep(200);
  assert.equal(watched.connections.length, 0, `a value that is not a token was sent: ${watched.connections.map((c) => c.bytes.toString('latin1').slice(0, 300)).join(' | ')}`);
  // 512 characters is a token: it is sent, and serve refuses it.
  const b = bridgeWith({ env: bridgeEnv(s.port, 'a'.repeat(512)), cwd: dir });
  b.send(initialize(1));
  assertBridgeError(await b.answer(1), 1, WORDS.token(`http://localhost:${s.port}/mcp`), '512 characters');
  await finish(b, '512 characters', 'a'.repeat(512));
});

test('TOKEN-10: the token is in no argument of the bridge or of any process it starts', async () => {
  const b = bridgeWith({ env: bridgeEnv(s.port, s.token), cwd: folder('t10') });
  await assertSame(b, s.port, s.token, initialize(1), 'initialize');
  b.send(call('slow', 'read', { sql: 'SELECT pg_catalog.pg_sleep(1)' }));
  await sleep(300);
  const seen = argumentsOf(b.pid);
  await b.answer('slow');
  assert.ok(seen.own.length > 0, 'ps shows the bridge');
  assert.ok(!seen.own.includes(s.token), `the token is in the bridge's arguments: ${seen.own}`);
  assert.deepEqual(seen.children, [], 'the bridge started a process');
  await finish(b, 'arguments');
});

// ---- S1-11: a wrong token ------------------------------------------------------------------------

test('TOKEN-11: a wrong token gets its own sentence, never that serve is not running', async () => {
  const url = `http://localhost:${s.port}/mcp`;
  const b = bridgeWith({ env: bridgeEnv(s.port, FAKE), cwd: folder('t11') });
  b.send(initialize(1));
  const first = await b.answer(1);
  assertBridgeError(first, 1, WORDS.token(url), 'initialize with a wrong token');
  b.send(call(2, 'read', { sql: 'SELECT 1' }));
  assertBridgeError(await b.answer(2), 2, WORDS.token(url), 'a call with a wrong token');
  assert.doesNotMatch(b.stdout() + b.stderr(), /not running/, 'a wrong token is said to be serve not running');
  // serve is running, and answers the right token.
  const right = await assertSame(startBridgeOnce(), s.port, s.token, initialize(1), 'the right token');
  assert.ok(right.message.result);
  await finish(b, 'a wrong token', FAKE);
});

function startBridgeOnce(): Bridge {
  return bridgeWith({ env: bridgeEnv(s.port, s.token), cwd: folder('t11') });
}
