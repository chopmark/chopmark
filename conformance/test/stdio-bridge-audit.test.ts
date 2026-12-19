// The stdio bridge after its audit (S1-audit.md; Addendum 2 of S1-rulings-stdio-bridge.md, H1 to H3;
// engines/T13/RULINGS-T13.md, "Addendum 2"). Written by the test author before the fix.
//
// AUDIT-H1-01 (S1A-1): with too few file descriptors to open a connection, a request is answered with
//   the sentence that the connection could not be opened and the request was not sent, with the
//   system's reason; never that serve may have carried it out, never that serve is not running.
// AUDIT-H2-01, -02 (S1A-2, S1A-10): no argument is ever printed: an argument that is not valid UTF-8
//   gets the generic refusal with no panic; a token option before `mcp`, or any usage error on a command
//   line that names `mcp`, is refused without repeating the command line.
// AUDIT-H3-01, -02 (S1A-3): a tool name or method too long to send as a header is refused by the bridge,
//   naming the part; serve's HTTP layer's own refusals get a true sentence with the status.
// AUDIT-H3-03 (Addendum 10 of the P2 rulings, J4): the same refusals, given while the bridge is still
//   sending and followed by the connection dropped, get the same sentence. The live case keeps only
//   what is deterministic: the bridge's own refusals, and a head of 4 MiB that serve never takes.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { chopmarkCommand } from './helpers/chopmark.ts';
import { TEMP_PREFIX } from './helpers/cluster.ts';
import {
  assertBridgeError,
  assertFiltered,
  assertProtocolOnly,
  assertSame,
  bridgeEnv,
  call,
  httpMcp,
  jsonAnswer,
  MODERN_META,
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

/** A text that looks like an agent token, never to be printed. */
const SECRET = 'SeCrEtToKeN0123456789-_abcdefghijklmnopqrs';

/** The sentences of Addendum 2, exactly. */
const NOCONNECT_HEAD = (url: string) => `chopmark mcp could not open a connection to ${url} (`;
const NOCONNECT_TAIL = '), so this request was not sent. Send it again in a moment.';
const G_HIDDEN = 'Chopmark does not understand this command line. It is not repeated here, in case it holds the agent token.';
const REFUSED = (url: string, code: number, reason: string) =>
  `chopmark serve at ${url} refused this request with HTTP status ${code} before its MCP endpoint saw it: ${reason}. Nothing was carried out. Send it again; if it is refused again, send a smaller request.`;
const LONG = (part: string) => `This request's ${part} is longer than chopmark mcp can send in a header (16 KiB), so it was not sent. Send it with a shorter ${part}.`;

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

// ---- H1 ------------------------------------------------------------------------------------------

test('AUDIT-H1-01: with too few file descriptors, a request is said not to have been sent, with the reason; never a cut, never "not running"', async () => {
  const peer = await watchPort({
    reply: (request, socket) => {
      const body = request.subarray(request.indexOf('\r\n\r\n') + 4).toString('utf8');
      jsonAnswer(socket, 200, JSON.stringify({ id: JSON.parse(body).id, jsonrpc: '2.0', result: {} }));
    },
  });
  const url = `http://127.0.0.1:${peer.port}/mcp`;
  let failedToOpen = 0;
  const seen: string[] = [];
  try {
    // The limit is lowered step by step: too low and the program cannot start at all (allowed); a
    // little higher and some or all of eight requests cannot open a connection (the case).
    for (let limit = 5; limit <= 16; limit++) {
      const before = peer.connections.length;
      const b = bridgeWith({ env: bridgeEnv(s.port, s.token, { CHOPMARK_MCP_URL: url }), cwd: work, prefix: ['/bin/sh', '-c', `ulimit -n ${limit}; exec "$0" "$@"`] });
      for (let id = 1; id <= 8; id++) b.send({ jsonrpc: '2.0', id, method: 'ping' });
      b.end();
      const ended = await b.exited(30_000);
      assert.ok(!b.stderr().includes(s.token), `limit ${limit}: the token is on standard error`);
      const lines = b.lines().map((l) => JSON.parse(l));
      if (lines.length === 0 && ended.code !== 0) {
        seen.push(`${limit}: did not start`);
        continue;
      }
      assertProtocolOnly(b, `limit ${limit}`);
      assert.deepEqual(ended, { code: 0, signal: null }, `limit ${limit}: ${b.stderr()}`);
      assert.equal(lines.length, 8, `limit ${limit}: every request is answered: ${b.stdout()}`);
      const passed = lines.filter((l) => l.result !== undefined).length;
      for (const l of lines.filter((m) => m.error !== undefined)) {
        const text: string = l.error.message;
        assert.equal(l.error.code, -32000, `limit ${limit}: ${JSON.stringify(l)}`);
        assert.ok(text.startsWith(NOCONNECT_HEAD(url)) && text.endsWith(NOCONNECT_TAIL), `limit ${limit}: a connection that could not be opened is not said to be so: ${text}`);
        const reason = text.slice(NOCONNECT_HEAD(url).length, text.length - NOCONNECT_TAIL.length);
        assert.match(reason, /too many open files/i, `limit ${limit}: the system's reason: ${reason}`);
        for (const falseWords of ['not running', 'carried', 'ended before']) assert.ok(!text.includes(falseWords), `limit ${limit}: says ${JSON.stringify(falseWords)}: ${text}`);
        failedToOpen++;
      }
      assert.equal(peer.connections.length - before, passed, `limit ${limit}: a request said not to have been sent reached the peer, or one that reached it was not answered`);
      seen.push(`${limit}: ${passed} passed, ${8 - passed} could not open`);
    }
  } finally {
    await peer.close();
  }
  assert.ok(failedToOpen > 0, `no limit made a connection fail to open, so the case was not reached: ${seen.join('; ')}`);
});

// ---- H2 ------------------------------------------------------------------------------------------

/** Runs Chopmark with the arguments a POSIX shell builds from `args` (so bytes can be written with printf). */
function runShell(args: string, env: Record<string, string>): Promise<{ code: number | null; stdout: Buffer; stderr: Buffer }> {
  return new Promise((resolveRun, reject) => {
    const child = spawn('/bin/sh', ['-c', `exec "$@" ${args}`, 'sh', ...chopmarkCommand()], { cwd: work, env: { PATH: process.env.PATH ?? '', HOME: work, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.stdin.on('error', () => {});
    // Standard input stays open: a refusal of the arguments comes before anything is read.
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`chopmark ${args} did not end`));
    }, 15_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveRun({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err) });
    });
  });
}

async function refusedWithout(args: string, message: string, env: Record<string, string>): Promise<void> {
  const what = args.replaceAll(SECRET, '<token>');
  const r = await runShell(args, env);
  const stderr = r.stderr.toString('utf8');
  assert.ok(!stderr.includes('panicked'), `${what}: a panic: ${stderr.replaceAll(SECRET, '<token>')}`);
  assert.equal(r.code, 2, `${what}: exit ${r.code}: ${stderr.replaceAll(SECRET, '<token>')}`);
  assert.equal(r.stdout.length, 0, `${what}: standard output`);
  assert.ok(!r.stderr.includes(SECRET) && !r.stderr.includes(SECRET.slice(0, 12)), `${what}: an argument is printed on standard error`);
  assert.ok(!r.stderr.includes(0xff), `${what}: the argument's bytes are on standard error`);
  assert.equal(unwrapped(stderr).trim(), `chopmark: ${message} Run "chopmark help" for usage.`, what);
  assertFiltered(stderr, what);
}

test('AUDIT-H2-01: an argument of mcp that is not valid UTF-8 gets the generic refusal, with no panic and nothing of it printed', async () => {
  const w = await watchPort();
  const env = { CHOPMARK_INVOKED_AS: 'chopmark', CHOPMARK_MCP_URL: `http://127.0.0.1:${w.port}/mcp`, CHOPMARK_AGENT_TOKEN: 'another-token' };
  try {
    for (const args of [
      `mcp "$(printf -- '--token=${SECRET}\\377')"`,
      `mcp "$(printf -- '--agent-token=${SECRET}\\377')"`,
      `mcp "$(printf -- '${SECRET}\\377')"`,
      `mcp --url "$(printf -- 'http://127.0.0.1:${w.port}/mcp\\377')"`,
      `mcp "$(printf -- '--url=\\377${SECRET}')"`,
      `mcp --token=${SECRET} "$(printf -- '\\377')"`,
    ]) {
      await refusedWithout(args, WORDS.usageOther, env);
    }
    assert.equal(w.connections.length, 0, 'a bridge refused for its arguments connected');
  } finally {
    await w.close();
  }
});

test('AUDIT-H2-02: the general parser never repeats a command line that holds a token option, names mcp, or is not valid UTF-8', async () => {
  const env = { CHOPMARK_INVOKED_AS: 'chopmark' };
  for (const [args, message] of [
    [`--agent-token ${SECRET} mcp`, WORDS.usageToken],
    [`--token=${SECRET}`, WORDS.usageToken],
    [`--token ${SECRET}`, WORDS.usageToken],
    [`serve --token ${SECRET}`, WORDS.usageToken],
    [`init --agent-token=${SECRET} --dir .chopmark`, WORDS.usageToken],
    [`${SECRET} mcp`, G_HIDDEN],
    [`serve ${SECRET} mcp`, G_HIDDEN],
    [`help mcp ${SECRET}`, G_HIDDEN],
    [`version --${SECRET} mcp`, G_HIDDEN],
    [`serve --dir "$(printf -- '\\377${SECRET}')"`, G_HIDDEN],
    [`"$(printf -- '${SECRET}\\377')"`, G_HIDDEN],
    [`"$(printf -- '\\377')" mcp`, G_HIDDEN],
  ] as const) {
    await refusedWithout(args, message, env);
  }
  // Elsewhere the general parser's messages are as they were.
  const r = await runShell('serve stray', env);
  assert.equal(r.code, 2);
  assert.equal(unwrapped(r.stderr.toString('utf8')).trim(), 'chopmark: Unexpected argument "stray". Run "chopmark help" for usage.');
});

// ---- H3 ------------------------------------------------------------------------------------------

test('AUDIT-H3-01: a tool name or method too long to send as a header is refused by the bridge, naming the part; 16 KiB is sent', async () => {
  const b = bridgeWith({ env: bridgeEnv(s.port, s.token), cwd: work });
  // Exactly 16 KiB: sent, and serve's answer passed on as over HTTP.
  await assertSame(b, s.port, s.token, call(1, 'x'.repeat(16_384), {}, true), 'a tool name of 16,384 bytes (2026-07-28)');
  for (const [id, message, part] of [
    [2, call(2, 'x'.repeat(16_385), {}, true), 'tool name'],
    [3, call(3, 'x'.repeat(500 * 1024), {}, true), 'tool name'],
    [4, { jsonrpc: '2.0', id: 4, method: 'm'.repeat(16_385), params: { _meta: MODERN_META } }, 'method'],
  ] as const) {
    b.send(message);
    assertBridgeError(await b.answer(id), id, LONG(part), `a ${part} too long (id ${id})`);
  }
  // Over HTTP, a head far over any limit is never taken (Addendum 10, J4). serve's HTTP layer (hyper)
  // does not refuse a head at one exact size: it refuses once its read buffer holds 417,792 bytes
  // without a whole head, but one read can take the buffer past that, so heads of 420 to 500 KiB were
  // taken about half the time (engines/T14/logs/probe-head-pg16.log), and this case, at 500 KiB, was
  // not deterministic. No read can take the buffer near 4 MiB, so a head of 4 MiB is refused every
  // time: with 431, or with the connection closed while the head is still going out (a broken pipe
  // or a reset on this side). Its exact answers are tested against a scripted peer (AUDIT-H3-02, -03).
  const far = await httpMcp(s.port, s.token, JSON.stringify(call(6, 'x'.repeat(4 * 1024 * 1024), {}, true))).catch((e: Error) => ({ status: -1, text: String(e) }));
  assert.ok(far.status === 431 || (far.status === -1 && /EPIPE|ECONNRESET/.test(far.text)), `serve's answer to a head of 4 MiB: ${far.status} ${far.text.slice(0, 200)}`);
  // The bridge goes on.
  await assertSame(b, s.port, s.token, call(5, 'describe'), 'a call after them');
  b.end();
  assert.deepEqual(await b.exited(), { code: 0, signal: null }, b.stderr());
  assertProtocolOnly(b, 'long header values');
});

/** serve's HTTP layer's own refusals, byte for byte, with the status and what the bridge says they mean. */
const LAYER_REFUSALS = [
  [
    'serve\'s 408',
    'HTTP/1.1 408 Request Timeout\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: 42\r\nconnection: close\r\n\r\nThe request body took too long to arrive.\n',
    408,
    'the request\'s body took too long to arrive',
  ],
  ['serve\'s 400', 'HTTP/1.1 400 Bad Request\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: 36\r\n\r\nThe request body could not be read.\n', 400, 'it could not read the request\'s body'],
  ['hyper\'s 431', 'HTTP/1.1 431 Request Header Fields Too Large\r\ncontent-length: 0\r\ndate: Sun, 20 Dec 2026 01:00:00 GMT\r\n\r\n', 431, 'the request\'s headers are larger than it takes'],
] as const;

test('AUDIT-H3-02: serve\'s HTTP layer\'s own refusals get a true sentence with the status, never "not serve\'s"', async () => {
  for (const [what, answer, code, reason] of LAYER_REFUSALS) {
    const w = await watchPort({ reply: (_r, socket) => socket.end(answer) });
    const url = `http://127.0.0.1:${w.port}/mcp`;
    try {
      const b = bridgeWith({ env: bridgeEnv(s.port, s.token, { CHOPMARK_MCP_URL: url }), cwd: work });
      b.send(call(1, 'describe'));
      assertBridgeError(await b.answer(1), 1, REFUSED(url, code, reason), what);
      assert.doesNotMatch(b.stdout(), /not one that chopmark serve/, `${what}: said not to be serve's`);
      b.end();
      await b.exited();
    } finally {
      await w.close();
    }
  }
});

/**
 * A peer that answers `answer` as soon as a request's head has arrived and then drops the
 * connection with the rest of the request unread, as serve's HTTP layer does when it refuses
 * early: "close" closes the socket (the unread rest makes the system reset the connection),
 * "reset" resets it at once. The bridge, still sending the body, meets a broken pipe or a reset.
 */
async function refusingPeer(answer: string, how: 'close' | 'reset'): Promise<{ port: number; received: () => number; close: () => Promise<void> }> {
  const sockets = new Set<Socket>();
  let received = 0;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let head = Buffer.alloc(0);
    let answered = false;
    socket.on('data', (d: Buffer) => {
      received += d.length;
      if (answered) return;
      head = Buffer.concat([head, d]);
      if (head.indexOf('\r\n\r\n') < 0) return;
      answered = true;
      socket.write(answer, () => (how === 'close' ? socket.destroy() : socket.resetAndDestroy()));
    });
  });
  const port = await new Promise<number>((resolvePort, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolvePort((server.address() as { port: number }).port));
  });
  return {
    port,
    received: () => received,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

// Fails when: the bridge, refused while it is still sending (a broken pipe or a reset on its side),
// says anything but the refusal it was given: that the request was not sent, that nothing answers,
// that the connection ended before an answer, or that serve may have carried it out (Addendum 10, J4).
test('AUDIT-H3-03: serve\'s HTTP layer refuses while the bridge is still sending a request of almost 4 MiB and drops the connection: the same true sentence with the status', async () => {
  const pad = 'p'.repeat(3_900_000);
  for (const [what, answer, code, reason] of LAYER_REFUSALS) {
    for (const how of ['close', 'reset'] as const) {
      const peer = await refusingPeer(answer, how);
      const url = `http://127.0.0.1:${peer.port}/mcp`;
      try {
        const b = bridgeWith({ env: bridgeEnv(s.port, s.token, { CHOPMARK_MCP_URL: url }), cwd: work });
        b.send(call(1, 'describe', { pad }, true));
        assertBridgeError(await b.answer(1), 1, REFUSED(url, code, reason), `${what}, then the connection ${how === 'close' ? 'closed' : 'reset'} under the bridge's writes`);
        assert.ok(peer.received() < pad.length, `${what} (${how}): the peer took the whole request (${peer.received()} bytes), so the bridge never met a broken pipe`);
        b.end();
        assert.deepEqual(await b.exited(), { code: 0, signal: null }, b.stderr());
        assertProtocolOnly(b, `${what} (${how})`);
      } finally {
        await peer.close();
      }
    }
  }
});
