// The stdio bridge's bounds (ruling S1-7; engines/T13/RULINGS-T13.md, sections 4 and 6). Written by
// the test author before the command exists.
//
// BOUNDS-01: a line of exactly serve's request limit (4 MiB) is sent whole; one byte more is refused
//   for that request, with its id, and is never sent; the bridge goes on.
// BOUNDS-02: a line of 256 MiB passes while the bridge stays under 64 MiB resident; an id after the
//   cut is not read (null); the bridge goes on.
// BOUNDS-03: malformed lines get serve's protocol errors and the bridge goes on; blank lines get
//   nothing; a line ending in CR LF is the line without the CR.
// BOUNDS-04: requests overlap: a fast answer is not held behind a slow one; each answer carries its
//   own id, once.
// BOUNDS-05: when standard input ends, the requests in flight are answered and the exit status is 0;
//   a last line without a line end is a line.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { TEMP_PREFIX } from './helpers/cluster.ts';
import {
  assertBridgeError,
  assertFiltered,
  assertProtocolOnly,
  assertSame,
  assertTokenNowhere,
  bridgeEnv,
  call,
  httpMcp,
  initialize,
  jsonAnswer,
  MAX_REQUEST,
  rssKiB,
  startBridge,
  watchPort,
  WORDS,
  type Bridge,
  type Watched,
} from './helpers/bridge.ts';
import { startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE customers (id integer PRIMARY KEY, plan text NOT NULL);
INSERT INTO customers VALUES (41, 'free');
`;

/** Resident size the bridge may reach while a 256 MiB line passes (RULINGS-T13.md, section 6). */
const RSS_BOUND_KIB = 64 * 1024;

let s: Scenario;
let work: string;
let peer: Watched;
const started: Bridge[] = [];

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.customers'], noAgent: true });
  work = mkdtempSync(join(tmpdir(), TEMP_PREFIX));
  // A peer that answers as serve answers a ping: the request's own id, an empty result.
  peer = await watchPort({
    reply: (request, socket) => {
      const body = request.subarray(request.indexOf('\r\n\r\n') + 4).toString('utf8');
      let id: unknown = null;
      try {
        id = JSON.parse(body).id ?? null;
      } catch {
        // Answered with id null.
      }
      jsonAnswer(socket, 200, JSON.stringify({ id, jsonrpc: '2.0', result: {} }));
    },
  });
});

after(async () => {
  for (const b of started) await b.stop();
  await peer?.close();
  await s?.stop();
  rmSync(work, { recursive: true, force: true });
});

function bridgeWith(env: Record<string, string>): Bridge {
  const b = startBridge({ env, cwd: work });
  started.push(b);
  return b;
}

const toPeer = () => bridgeWith(bridgeEnv(s.port, s.token, { CHOPMARK_MCP_URL: `http://127.0.0.1:${peer.port}/mcp` }));
const toServe = () => bridgeWith(bridgeEnv(s.port, s.token));

async function finish(b: Bridge, what: string): Promise<void> {
  b.end();
  assert.deepEqual(await b.exited(), { code: 0, signal: null }, `${what}: ${b.stderr()}`);
  assertProtocolOnly(b, what);
  assertTokenNowhere(b, s.token, what);
  assertFiltered(b.stderr(), what);
}

/** A ping of exactly `bytes` bytes (UTF-8, no line end), with `id`. */
function pingOf(bytes: number, id: unknown): string {
  const head = `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"method":"ping","params":{"pad":"`;
  const tail = '"}}';
  const line = head + 'x'.repeat(bytes - head.length - tail.length) + tail;
  assert.equal(Buffer.byteLength(line), bytes);
  return line;
}

/** The body of the request the peer received on connection `i`. */
function bodyAt(i: number): Buffer {
  const bytes = peer.connections[i]!.bytes;
  return bytes.subarray(bytes.indexOf('\r\n\r\n') + 4);
}

/** Writes the parts in order, waiting while the pipe is full. */
async function stream(b: Bridge, parts: Buffer[]): Promise<void> {
  for (const part of parts) {
    if (!b.write(part)) await new Promise<void>((r) => b.child.stdin!.once('drain', () => r()));
  }
}

test('BOUNDS-01: exactly 4 MiB is sent whole; one byte more is refused for that request and never sent', async () => {
  const b = toPeer();
  const exact = pingOf(MAX_REQUEST, 41);
  b.send(exact);
  assert.equal((await b.answer(41, 60_000)).line, '{"id":41,"jsonrpc":"2.0","result":{}}');
  assert.equal(peer.connections.length, 1);
  assert.ok(bodyAt(0).equals(Buffer.from(exact)), `the peer received ${bodyAt(0).length} bytes, not the line`);
  b.send(pingOf(MAX_REQUEST + 1, 42));
  assertBridgeError(await b.answer(42, 60_000), 42, WORDS.bigRequest, 'one byte over the limit');
  b.send({ jsonrpc: '2.0', id: 43, method: 'ping' });
  assert.equal((await b.answer(43)).line, '{"id":43,"jsonrpc":"2.0","result":{}}', 'the bridge goes on');
  assert.equal(peer.connections.length, 2, 'the line over the limit was sent');
  await finish(b, 'the limit');
  // The limit is serve's own: 4 MiB is taken over HTTP, one byte more is 413.
  const toServeBridge = toServe();
  await assertSame(toServeBridge, s.port, s.token, pingOf(MAX_REQUEST, 'exact'), 'exactly 4 MiB, to serve', 'exact');
  const over = await httpMcp(s.port, s.token, pingOf(MAX_REQUEST + 1, 'over'));
  assert.equal(over.status, 413, `serve's limit is not 4 MiB: ${over.status}`);
  await finish(toServeBridge, 'exactly 4 MiB, to serve');
});

test('BOUNDS-02: a 256 MiB line passes while the bridge stays under 64 MiB resident, and the bridge goes on', async () => {
  const b = toPeer();
  const before = peer.connections.length;
  b.send({ jsonrpc: '2.0', id: 'warm', method: 'ping' });
  await b.answer('warm');
  let peak = rssKiB(b.pid);
  const sampler = setInterval(() => {
    peak = Math.max(peak, rssKiB(b.pid));
  }, 20);
  try {
    const mib = Buffer.alloc(1024 * 1024, 'x');
    const head = Buffer.from('{"jsonrpc":"2.0","id":44,"method":"tools/call","params":{"name":"read","arguments":{"sql":"SELECT \'');
    const tail = Buffer.from('\'"}}}\n');
    const started = Date.now();
    await stream(b, [head, ...Array.from({ length: 256 }, () => mib), tail]);
    assertBridgeError(await b.answer(44, 120_000), 44, WORDS.bigRequest, '256 MiB');
    assert.ok(Date.now() - started < 90_000, `256 MiB took ${Date.now() - started} ms`);
    // The id after the cut is not read.
    await stream(b, [Buffer.from('{"jsonrpc":"2.0","params":{"pad":"'), ...Array.from({ length: 5 }, () => mib), Buffer.from('"},"id":45,"method":"ping"}\n')]);
    assertBridgeError(await b.answer(null, 60_000), null, WORDS.bigRequest, 'an id after the cut');
  } finally {
    clearInterval(sampler);
  }
  assert.ok(peak > 0, 'the bridge\'s resident size was read');
  assert.ok(peak < RSS_BOUND_KIB, `the bridge reached ${Math.round(peak / 1024)} MiB resident while a 256 MiB line passed (bound ${RSS_BOUND_KIB / 1024} MiB)`);
  b.send({ jsonrpc: '2.0', id: 46, method: 'ping' });
  assert.equal((await b.answer(46)).line, '{"id":46,"jsonrpc":"2.0","result":{}}', 'the bridge goes on');
  assert.equal(peer.connections.length - before, 2, 'only the two pings reached the peer');
  await finish(b, '256 MiB');
});

test('BOUNDS-03: malformed lines get serve\'s protocol errors and the bridge goes on; blank lines get nothing; CR LF ends a line', async () => {
  const b = toServe();
  for (const [line, what] of [
    ['{bad', 'invalid JSON'],
    ['[]', 'an empty batch'],
    ['"text"', 'a JSON string'],
    ['{"jsonrpc":"2.0"}', 'no method'],
    ['{}', 'an empty object'],
  ] as const) {
    await assertSame(b, s.port, s.token, line, what, null);
  }
  await assertSame(b, s.port, s.token, Buffer.from([0xff, 0xfe, 0x7b, 0x7d]), 'bytes that are not UTF-8', null);
  const count = b.lines().length;
  b.send('');
  b.send('   \t ');
  b.write('\r\n');
  await assertSame(b, s.port, s.token, { jsonrpc: '2.0', id: 50, method: 'ping' }, 'a ping after blank lines');
  assert.equal(b.lines().length, count + 1, `blank lines were answered: ${b.stdout().split('\n').slice(count).join('\n')}`);
  // CR LF: the line without the CR.
  const line = JSON.stringify(initialize(51));
  const http = await httpMcp(s.port, s.token, line);
  b.write(`${line}\r\n`);
  assert.equal((await b.answer(51)).line, http.text, 'a line ending in CR LF');
  await finish(b, 'malformed lines');
});

test('BOUNDS-04: requests overlap; a fast answer is not held behind a slow one; each answer carries its own id, once', async () => {
  const b = toServe();
  await assertSame(b, s.port, s.token, initialize(0), 'initialize');
  const slow = call('slow', 'read', { sql: 'SELECT pg_catalog.pg_sleep(2) AS slept' });
  b.send(slow);
  const quick: unknown[] = [];
  for (let i = 1; i <= 10; i++) {
    b.send({ jsonrpc: '2.0', id: i, method: 'ping' });
    quick.push(i);
  }
  for (const id of 'abcdefghij') {
    b.send({ jsonrpc: '2.0', id, method: 'tools/list' });
    quick.push(id);
  }
  const answers = new Map<string, string>();
  for (const id of quick) answers.set(JSON.stringify(id), (await b.answer(id, 10_000)).line);
  const slowLine = (await b.answer('slow', 30_000)).line;
  const order = b.lines().slice(1).map((l) => JSON.stringify(JSON.parse(l).id));
  assert.equal(order.length, 21, `${order.length} answers for 21 requests`);
  assert.equal(new Set(order).size, 21, `an id was answered twice: ${order.join(' ')}`);
  assert.equal(order.at(-1), '"slow"', `a fast answer was held behind the slow read: ${order.join(' ')}`);
  // Each answer is serve's for that request.
  for (const id of quick) {
    const message = typeof id === 'number' ? { jsonrpc: '2.0', id, method: 'ping' } : { jsonrpc: '2.0', id, method: 'tools/list' };
    const http = await httpMcp(s.port, s.token, JSON.stringify(message));
    assert.equal(answers.get(JSON.stringify(id)), http.text, `the answer to ${JSON.stringify(id)}`);
  }
  const http = await httpMcp(s.port, s.token, JSON.stringify(slow));
  assert.equal(slowLine, http.text, 'the slow read');
  await finish(b, 'overlapping requests');
});

test('BOUNDS-05: when standard input ends, requests in flight are answered and the exit status is 0', async () => {
  const b = toServe();
  b.send(call('last', 'read', { sql: 'SELECT pg_catalog.pg_sleep(1.5) AS slept' }));
  b.send({ jsonrpc: '2.0', id: 'p', method: 'ping' });
  // A last line with no line end is a line.
  b.write(JSON.stringify({ jsonrpc: '2.0', id: 'eof', method: 'ping' }));
  const started = Date.now();
  b.end();
  const ended = await b.exited(20_000);
  assert.deepEqual(ended, { code: 0, signal: null }, b.stderr());
  assert.ok(Date.now() - started >= 1000, 'the bridge ended before the read in flight could have been answered');
  const ids = b.lines().map((l) => JSON.parse(l).id);
  assert.deepEqual(ids.slice().sort(), ['eof', 'last', 'p'], `answers: ${b.stdout()}`);
  const last = JSON.parse(b.lines().find((l) => JSON.parse(l).id === 'last')!);
  assert.equal(last.result?.isError, undefined, `the read in flight: ${JSON.stringify(last)}`);
  assertProtocolOnly(b, 'the end of input');
  assertTokenNowhere(b, s.token, 'the end of input');
});
