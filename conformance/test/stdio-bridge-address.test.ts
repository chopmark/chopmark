// The stdio bridge talks only to serve on this machine, and says what is true about what it found
// there (rulings S1-3, S1-5 and S1-11; engines/T13/RULINGS-T13.md, sections 3 and 5). Written by the
// test author before the command exists.
//
// ADDRESS-01 (S1-3): an address that is not http on 127.0.0.1, [::1] or localhost, with the path /mcp,
//   is refused at start with a sentence, exit 1, before standard input is read; a listener on the port
//   (on 127.0.0.1 and ::1) sees no connection, so the token is never sent.
// ADDRESS-02: the three accepted hosts reach serve (Host as serve allows it); --url wins over
//   CHOPMARK_MCP_URL.
// ADDRESS-03 (S1-5): serve not running: each request gets the ruled sentence with the command that
//   starts it; the bridge starts nothing; once serve runs, the next request is answered without a new
//   bridge; serve stopped and started again, the same.
// ADDRESS-04 (S1-11): something else at the address: an HTTP server of another kind, a 401 that is not
//   serve's, a peer that does not speak HTTP. Each gets the sentence for an answer that is not serve's,
//   never "not running" and never the token's sentence.
// ADDRESS-05: serve serving as many connections as it allows: the ruled sentence; then served.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { sleep, startServer } from './helpers/chopmark.ts';
import { TEMP_PREFIX } from './helpers/cluster.ts';
import {
  assertBridgeError,
  assertFiltered,
  assertProtocolOnly,
  assertSame,
  assertTokenNowhere,
  bridgeEnv,
  call,
  initialize,
  startBridge,
  watchPort,
  WORDS,
  type Bridge,
} from './helpers/bridge.ts';
import { startScenario, unwrapped, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE customers (id integer PRIMARY KEY, plan text NOT NULL);
INSERT INTO customers VALUES (41, 'free');
`;

/** A text that looks like an agent token. */
const FAKE = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCd';

let s: Scenario;
let work: string;
const started: Bridge[] = [];

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.customers'], noAgent: true });
  work = mkdtempSync(join(tmpdir(), TEMP_PREFIX));
});

after(async () => {
  for (const b of started) await b.stop();
  await s?.stop();
  rmSync(work, { recursive: true, force: true });
});

function bridgeWith(options: Parameters<typeof startBridge>[0]): Bridge {
  const b = startBridge(options);
  started.push(b);
  return b;
}

async function finish(b: Bridge, what: string, token = s.token): Promise<void> {
  b.end();
  assert.deepEqual(await b.exited(), { code: 0, signal: null }, `${what}: ${b.stderr()}`);
  assertProtocolOnly(b, what);
  assertTokenNowhere(b, token, what);
  assertFiltered(b.stderr(), what);
}

/** Whether something accepts connections on 127.0.0.1:port. */
function listening(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolveCheck) => {
    const socket = connect({ host, port });
    socket.once('connect', () => {
      socket.destroy();
      resolveCheck(true);
    });
    socket.once('error', () => resolveCheck(false));
  });
}

// ---- S1-3 --------------------------------------------------------------------------------------

test('ADDRESS-01: an address that is not serve on this machine is refused at start, and nothing is sent', async () => {
  const w = await watchPort({ host: '127.0.0.1', alsoHost: '::1' });
  const p = w.port;
  const HTTP = 'it is not an http:// address';
  const USER = 'it names a user or a password';
  const HOST = 'its host is not localhost, 127.0.0.1 or [::1]';
  const PORT = 'its port is not a number from 1 to 65535';
  const PATH = 'its path is not /mcp, with nothing after it';
  const cases: [string, string][] = [
    [`https://localhost:${p}/mcp`, HTTP],
    [`ftp://localhost:${p}/mcp`, HTTP],
    [`localhost:${p}/mcp`, HTTP],
    [`//localhost:${p}/mcp`, HTTP],
    ['not an address', HTTP],
    [`http://user:secret@localhost:${p}/mcp`, USER],
    [`http://${FAKE}@127.0.0.1:${p}/mcp`, USER],
    [`http://0.0.0.0:${p}/mcp`, HOST],
    [`http://127.0.0.2:${p}/mcp`, HOST],
    [`http://127.1:${p}/mcp`, HOST],
    [`http://2130706433:${p}/mcp`, HOST],
    [`http://[::ffff:127.0.0.1]:${p}/mcp`, HOST],
    [`http://[::]:${p}/mcp`, HOST],
    [`http://localhost.:${p}/mcp`, HOST],
    [`http://localhost.localdomain:${p}/mcp`, HOST],
    [`http://sub.localhost:${p}/mcp`, HOST],
    // This machine's own name (worked out here, never written down), unless it is localhost itself.
    ...(['localhost', 'localhost.'].includes(hostname().toLowerCase()) ? [] : [[`http://${hostname()}:${p}/mcp`, HOST] as [string, string]]),
    [`http://example.invalid:${p}/mcp`, HOST],
    [`http://localhost:0/mcp`, PORT],
    [`http://localhost:65536/mcp`, PORT],
    [`http://localhost:${p}`, PATH],
    [`http://localhost:${p}/`, PATH],
    [`http://localhost:${p}/mcp/`, PATH],
    [`http://localhost:${p}/MCP`, PATH],
    [`http://localhost:${p}/mcp?token=${FAKE}`, PATH],
    [`http://localhost:${p}/mcp#x`, PATH],
  ];
  try {
    for (const [url, reason] of cases) {
      for (const via of ['CHOPMARK_MCP_URL', '--url'] as const) {
        if (via === '--url' && !url.startsWith('https') && !url.includes('0.0.0.0') && !url.includes('/mcp?')) continue;
        const b =
          via === '--url'
            ? bridgeWith({ env: bridgeEnv(s.port, FAKE), args: ['--url', url], cwd: work })
            : bridgeWith({ env: bridgeEnv(s.port, FAKE, { CHOPMARK_MCP_URL: url }), cwd: work });
        const what = `${via} ${url.replace(FAKE, '<token>')}`;
        // Standard input stays open: the refusal comes before anything is read.
        const ended = await b.exited(10_000);
        assert.deepEqual(ended, { code: 1, signal: null }, `${what}: ${b.stderr()}`);
        assert.equal(b.stdout(), '', `${what}: standard output`);
        const which = via === '--url' ? 'the address given with --url' : 'the address in CHOPMARK_MCP_URL';
        assert.equal(unwrapped(b.stderr()).trim(), WORDS.refused(which, reason), what);
        assert.ok(!b.stderr().includes(FAKE), `${what}: the address (or the token in it) is repeated`);
        assertFiltered(b.stderr(), what);
      }
    }
    // --url wins over CHOPMARK_MCP_URL, also when it is refused.
    const b = bridgeWith({ env: bridgeEnv(s.port, FAKE), args: [`--url=https://localhost:${s.port}/mcp`], cwd: work });
    assert.deepEqual(await b.exited(10_000), { code: 1, signal: null }, b.stderr());
    assert.equal(unwrapped(b.stderr()).trim(), WORDS.refused('the address given with --url', HTTP));
    await sleep(300);
    assert.deepEqual(
      w.connections.map((c) => c.from),
      [],
      `a refused address was connected to, so the token could have been sent: ${w.connections.map((c) => c.bytes.toString('latin1').slice(0, 200)).join(' | ')}`,
    );
  } finally {
    await w.close();
  }
});

test('ADDRESS-02: localhost, 127.0.0.1 and [::1] reach serve; --url wins over CHOPMARK_MCP_URL', async () => {
  const hosts = ['localhost', '127.0.0.1', 'LOCALHOST'];
  if (await listening(s.port, '::1')) hosts.push('[::1]');
  for (const host of hosts) {
    const b = bridgeWith({ env: bridgeEnv(s.port, s.token, { CHOPMARK_MCP_URL: `http://${host}:${s.port}/mcp` }), cwd: work });
    await assertSame(b, s.port, s.token, initialize(1), `host ${host}`);
    await finish(b, `host ${host}`);
  }
  const w = await watchPort();
  try {
    const b = bridgeWith({ env: bridgeEnv(s.port, s.token, { CHOPMARK_MCP_URL: `http://127.0.0.1:${w.port}/mcp` }), args: ['--url', `http://localhost:${s.port}/mcp`], cwd: work });
    await assertSame(b, s.port, s.token, initialize(1), '--url over the variable');
    await finish(b, '--url over the variable');
    assert.equal(w.connections.length, 0, 'the bridge used CHOPMARK_MCP_URL although --url was given');
  } finally {
    await w.close();
  }
});

// ---- S1-5 --------------------------------------------------------------------------------------

test('ADDRESS-03: serve not running: the ruled sentence and the command; the bridge starts nothing; later requests reach serve once it runs', async () => {
  const url = `http://localhost:${s.port}/mcp`;
  await s.server.stop();
  assert.equal(await listening(s.port), false, 'serve stopped');
  const b = bridgeWith({ env: bridgeEnv(s.port, s.token), cwd: work });
  const npx = bridgeWith({ env: bridgeEnv(s.port, s.token, { CHOPMARK_INVOKED_AS: 'npx chopmark' }), cwd: work });
  try {
    b.send(initialize(1));
    assertBridgeError(await b.answer(1), 1, WORDS.down(url, `chopmark serve --port ${s.port}`), 'initialize, serve not running');
    b.send(call('two', 'describe'));
    assertBridgeError(await b.answer('two'), 'two', WORDS.down(url, `chopmark serve --port ${s.port}`), 'a call, serve not running');
    npx.send(initialize(1));
    assertBridgeError(await npx.answer(1), 1, WORDS.down(url, `npx chopmark serve --port ${s.port}`), 'started by npx');
    // The bridge never starts serve: it started no process, and nothing listens on the port.
    await sleep(500);
    const children = spawnSync('pgrep', ['-P', String(b.pid)], { encoding: 'utf8' }).stdout.trim();
    assert.equal(children, '', 'the bridge started a process');
    assert.equal(await listening(s.port), false, 'something listens on serve\'s port, though only the person starts serve');
  } finally {
    s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port });
  }
  // The next request reaches serve, through the same bridge.
  const pid = b.pid;
  await assertSame(b, s.port, s.token, initialize(3), 'initialize once serve runs');
  await assertSame(b, s.port, s.token, call(4, 'describe'), 'a call once serve runs');
  assert.equal(b.pid, pid);
  // serve stops and starts again: the same.
  await s.server.stop();
  b.send(call(5, 'describe'));
  assertBridgeError(await b.answer(5), 5, WORDS.down(url, `chopmark serve --port ${s.port}`), 'after serve stopped');
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port });
  await assertSame(b, s.port, s.token, call(6, 'describe'), 'after serve started again');
  assert.doesNotMatch(b.stdout(), /refused the agent token|not one that chopmark serve/, 'a stopped serve is said to be something else');
  await finish(b, 'serve not running, then running');
  await finish(npx, 'started by npx');
});

// ---- S1-11 -------------------------------------------------------------------------------------

test('ADDRESS-04: something other than serve at the address: its own sentence, never "not running" or the token\'s', async () => {
  const peers: [string, (request: Buffer, socket: import('node:net').Socket) => void][] = [
    ['an HTTP server of another kind (404, HTML)', (_r, socket) => socket.end('HTTP/1.1 404 Not Found\r\ncontent-type: text/html\r\ncontent-length: 9\r\n\r\nNot Found')],
    ['a 401 that is not serve\'s', (_r, socket) => socket.end('HTTP/1.1 401 Unauthorized\r\nwww-authenticate: Basic\r\ncontent-type: text/plain\r\ncontent-length: 13\r\n\r\nUnauthorized\n')],
    ['a 401 with serve\'s header and other words', (_r, socket) => socket.end('HTTP/1.1 401 Unauthorized\r\nwww-authenticate: Bearer\r\ncontent-type: text/plain\r\ncontent-length: 8\r\n\r\nGo away\n')],
    ['a 200 that is not JSON', (_r, socket) => socket.end('HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: 3\r\n\r\nok\n')],
    ['a 503 that is not serve\'s', (_r, socket) => socket.end('HTTP/1.1 503 Service Unavailable\r\ncontent-type: text/plain\r\ncontent-length: 5\r\n\r\nbusy\n')],
    ['a peer that does not speak HTTP', (_r, socket) => socket.end('SSH-2.0-OpenSSH_9.9\r\nProtocol mismatch.\r\n')],
  ];
  for (const [what, reply] of peers) {
    const w = await watchPort({ reply });
    const url = `http://127.0.0.1:${w.port}/mcp`;
    try {
      const b = bridgeWith({ env: bridgeEnv(s.port, FAKE, { CHOPMARK_MCP_URL: url }), cwd: work });
      b.send(initialize(1));
      assertBridgeError(await b.answer(1), 1, WORDS.notServe(url), what);
      assert.doesNotMatch(b.stdout(), /not running|refused the agent token/, `${what}: a false sentence`);
      // It was a request to that address, with the token (the person chose the address).
      assert.equal(w.connections.length, 1, `${what}: one connection`);
      assert.match(w.connections[0]!.bytes.toString('latin1'), /^POST \/mcp HTTP\/1\.1\r\n/);
      await finish(b, what, FAKE);
    } finally {
      await w.close();
    }
  }
});

// ---- serve's own limit on connections -----------------------------------------------------------

test('ADDRESS-05: serve serving as many connections as it allows: the ruled sentence, then served', async () => {
  const url = `http://localhost:${s.port}/mcp`;
  const b = bridgeWith({ env: bridgeEnv(s.port, s.token), cwd: work });
  await assertSame(b, s.port, s.token, initialize(1), 'before');
  // maxHttpConnections is 64: 60 general connections and 4 kept for the person. Idle connections
  // hold all of them (serve closes an idle one after 10 seconds).
  const idle = await Promise.all(
    Array.from(
      { length: 64 },
      () =>
        new Promise<import('node:net').Socket>((resolveSocket, reject) => {
          const socket = connect({ host: '127.0.0.1', port: s.port });
          socket.once('connect', () => resolveSocket(socket));
          socket.once('error', reject);
        }),
    ),
  );
  try {
    await sleep(300);
    b.send(call(2, 'describe'));
    assertBridgeError(await b.answer(2), 2, WORDS.busy(url), 'serve at its limit');
  } finally {
    for (const socket of idle) socket.destroy();
  }
  await sleep(500);
  await assertSame(b, s.port, s.token, call(3, 'describe'), 'after the idle connections closed');
  await finish(b, 'serve at its limit');
});
