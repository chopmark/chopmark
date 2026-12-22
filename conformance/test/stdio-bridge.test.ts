// The stdio bridge, `chopmark mcp`: what an agent is told through it is what it would be told over
// HTTP (rulings S1-4 and S1-6; engines/T13/RULINGS-T13.md). Written by the test author before the
// command exists.
//
// A real serve runs against a throwaway Postgres. Each case sends the same bytes twice: over HTTP to
// serve's /mcp, with the headers the bridge must send (helpers/bridge.ts, `httpMcp`), and as one line
// on the bridge's standard input. The bridge's line on standard output must be serve's body, byte for
// byte: no field added, dropped or moved. Calls whose answers name a new change (propose,
// propose_undo) are compared with each answer's ids and digests written as placeholders.
//
// STDIO-01: a notification reaches serve (the Agent page hears from the agent) and nothing is written.
// STDIO-02: the connect words: initialize in three 2025 revisions and an unknown one; server/discover;
//   ping in both eras.
// STDIO-03: tools/list in both eras.
// STDIO-04: one call of each of the five tools (2025 era), and describe and status in the 2026 era.
// STDIO-05: error answers: a refused read, an unknown tool (a name that is not ASCII, in the 2026 era,
//   through the encoded Mcp-Name header), a malformed request, a batch, an id of the wrong type, params
//   that are not an object, an unknown method in both eras, an unsupported version, an answer sent as
//   a request.
// STDIO-06: standard output held protocol messages and nothing else, one per line; standard error is
//   filtered and never holds the token; when standard input ends the bridge exits 0.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { sleep } from './helpers/chopmark.ts';
import { TEMP_PREFIX } from './helpers/cluster.ts';
import {
  assertFiltered,
  assertProtocolOnly,
  assertSame,
  assertTokenNowhere,
  both,
  bridgeEnv,
  call,
  httpMcp,
  initialize,
  MODERN_META,
  startBridge,
  type Bridge,
} from './helpers/bridge.ts';
import { PASSPHRASE, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE customers (id integer PRIMARY KEY, name text NOT NULL, plan text NOT NULL);
INSERT INTO customers VALUES (41, 'Ada', 'free'), (42, 'Grace', 'free'), (43, 'Edsger', 'free');
`;

let s: Scenario;
let work: string;
let bridge: Bridge;

before(async () => {
  // No agent connects over HTTP: the first thing serve hears from an agent is the bridge's
  // notification (STDIO-01).
  s = await startScenario({ schema: SCHEMA, tables: ['public.customers'], noAgent: true });
  work = mkdtempSync(join(tmpdir(), TEMP_PREFIX));
  // A folder of its own, outside the project: the bridge needs nothing from it.
  bridge = startBridge({ env: bridgeEnv(s.port, s.token), cwd: work });
});

after(async () => {
  await bridge?.stop();
  await s?.stop();
  rmSync(work, { recursive: true, force: true });
});

/** The answer with every change id (a UUID) and every 64-digit hex value written as a placeholder. */
function placeholders(text: string): string {
  return text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>').replace(/\b[0-9a-f]{64}\b/g, '<hex64>');
}

/** The tool's text in a tools/call answer, parsed. */
function toolJson(line: string): any {
  const message = JSON.parse(line);
  assert.equal(message.result?.isError, undefined, `the call was refused: ${line.slice(0, 500)}`);
  return JSON.parse(message.result.content[0].text);
}

/** A call whose answer names a new change: equal to HTTP's with ids and digests as placeholders. */
async function sameButNew(message: any, what: string): Promise<{ bridge: any; http: any }> {
  const got = await both(bridge, s.port, s.token, message);
  assert.equal(got.http.status, 200, `${what}: ${got.http.text}`);
  assert.equal(placeholders(got.bridge.line), placeholders(got.http.text), `${what}: the answer through the bridge is not serve's answer over HTTP`);
  const ours = toolJson(got.bridge.line);
  const theirs = toolJson(got.http.text);
  assert.notEqual(ours.change_id, theirs.change_id, `${what}: two proposals, two changes`);
  return { bridge: ours, http: theirs };
}

test('STDIO-01: a notification passes through to serve and produces no output', async () => {
  const agentPage = async () => (await s.browser.get(s.browser.path('/agent'))).text;
  assert.match(await agentPage(), /Not connected/, 'serve has heard from no agent before the test');
  const notification = { jsonrpc: '2.0', method: 'notifications/initialized' };
  bridge.send(notification);
  // serve hears from the agent through the bridge: the Agent page says Connected.
  const deadline = Date.now() + 10_000;
  let page = '';
  while (Date.now() < deadline) {
    page = await agentPage();
    if (/class="chip ok"[\s\S]*?Connected/.test(page)) break;
    await sleep(100);
  }
  assert.match(page, /class="chip ok"[\s\S]*?Connected/, 'the notification did not reach serve: the Agent page has not heard from the agent');
  await sleep(300);
  assert.equal(bridge.stdout(), '', 'a notification produced output on standard output');
  // The next request is answered, and is the only line.
  await assertSame(bridge, s.port, s.token, { jsonrpc: '2.0', id: 1, method: 'ping' }, 'ping after the notification');
  assert.equal(bridge.lines().length, 1, `only the ping was answered: ${bridge.stdout()}`);
  // Over HTTP the same notification is 202 with no body.
  const accepted = await httpMcp(s.port, s.token, JSON.stringify(notification));
  assert.deepEqual([accepted.status, accepted.text], [202, '']);
});

test('STDIO-02: the connect words are serve\'s, in every revision', async () => {
  for (const [id, version] of [
    [2, '2025-06-18'],
    [3, '2025-11-25'],
    [4, '2024-11-05'],
    [5, '1999-01-01'],
  ] as const) {
    const answer = await assertSame(bridge, s.port, s.token, initialize(id, version), `initialize ${version}`);
    assert.match(answer.message.result.instructions, /^You have no tool that writes to the database\./);
  }
  await assertSame(bridge, s.port, s.token, { jsonrpc: '2.0', id: 'discover', method: 'server/discover', params: { _meta: MODERN_META } }, 'server/discover (2026-07-28)');
  await assertSame(bridge, s.port, s.token, { jsonrpc: '2.0', id: 'ping-2026', method: 'ping', params: { _meta: MODERN_META } }, 'ping (2026-07-28)');
  await assertSame(bridge, s.port, s.token, { jsonrpc: '2.0', id: 6, method: 'notifications/initialized' }, 'a "notification" with an id is a request');
});

test('STDIO-03: tools/list is serve\'s, in both eras', async () => {
  const legacy = await assertSame(bridge, s.port, s.token, { jsonrpc: '2.0', id: 7, method: 'tools/list' }, 'tools/list (2025)');
  assert.deepEqual(
    legacy.message.result.tools.map((t: { name: string }) => t.name),
    ['describe', 'read', 'propose', 'status', 'propose_undo'],
    'the bridge has no tools of its own',
  );
  await assertSame(bridge, s.port, s.token, { jsonrpc: '2.0', id: 8, method: 'tools/list', params: { _meta: MODERN_META } }, 'tools/list (2026-07-28)');
});

test('STDIO-04: one call of each of the five tools is answered as over HTTP', async () => {
  await assertSame(bridge, s.port, s.token, call(10, 'describe'), 'describe');
  await assertSame(bridge, s.port, s.token, call(11, 'read', { sql: 'SELECT id, name, plan FROM public.customers ORDER BY id' }), 'read');
  const proposed = await sameButNew(
    call(12, 'propose', { table: 'public.customers', reason: 'Customer 42 moved to the pro plan.', operations: [{ key: { id: '42' }, set: { plan: 'pro' } }] }),
    'propose',
  );
  // status of one change, the same through both.
  await assertSame(bridge, s.port, s.token, call(13, 'status', { change_id: proposed.bridge.change_id }), 'status of the change the bridge proposed');
  await assertSame(bridge, s.port, s.token, call(14, 'status', { change_id: proposed.http.change_id }), 'status of the change HTTP proposed');
  // A person approves the bridge's change; then an undo of it, proposed both ways.
  const decided = await s.browser.decide(proposed.bridge.change_id, 'approve', PASSPHRASE);
  assert.equal(decided.status, 303, decided.text.slice(0, 500));
  await assertSame(bridge, s.port, s.token, call(15, 'status', { change_id: proposed.bridge.change_id }), 'status of the applied change');
  await sameButNew(call(16, 'propose_undo', { change_id: proposed.bridge.change_id, reason: 'Take it back.' }), 'propose_undo');
  // The 2026 era, with the headers the bridge mirrors from the body.
  await assertSame(bridge, s.port, s.token, call('d-2026', 'describe', {}, true), 'describe (2026-07-28)');
  await assertSame(bridge, s.port, s.token, call('s-2026', 'status', { change_id: proposed.bridge.change_id }, true), 'status (2026-07-28)');
});

test('STDIO-05: error answers are serve\'s, field for field', async () => {
  const refused = await assertSame(bridge, s.port, s.token, call(20, 'read', { sql: 'DELETE FROM public.customers' }), 'a refused read');
  assert.equal(refused.message.result.isError, true);
  await assertSame(bridge, s.port, s.token, call(21, 'propose', { table: 'public.nope', reason: 'x', operations: [] }), 'a refused propose');
  await assertSame(bridge, s.port, s.token, call(22, 'status', { change_id: '00000000-0000-4000-8000-000000000000' }), 'status of no such change');
  await assertSame(bridge, s.port, s.token, call(23, 'propose_undo', { change_id: '00000000-0000-4000-8000-000000000000', reason: 'x' }), 'an undo of no such change');
  const unknown = await assertSame(bridge, s.port, s.token, call(24, 'nope'), 'an unknown tool');
  assert.equal(unknown.message.error.code, -32602);
  await assertSame(bridge, s.port, s.token, call(25, 'dëscribe ✓', {}, true), 'an unknown tool whose name is not ASCII (2026-07-28: Mcp-Name in its base64 form)');
  // Malformed requests: serve's answer has the id null.
  await assertSame(bridge, s.port, s.token, '{"jsonrpc": "2.0", "id": 26, "method": "tools/list"', 'a request cut short (invalid JSON)', null);
  await assertSame(bridge, s.port, s.token, 'not json at all', 'a line that is not JSON', null);
  await assertSame(bridge, s.port, s.token, JSON.stringify([{ jsonrpc: '2.0', id: 27, method: 'ping' }]), 'a batch', null);
  await assertSame(bridge, s.port, s.token, '{"jsonrpc":"2.0","id":1.5,"method":"ping"}', 'an id that is not a string or an integer', null);
  await assertSame(bridge, s.port, s.token, '{"jsonrpc":"2.0","id":28,"result":{}}', 'an answer sent as a request', null);
  await assertSame(bridge, s.port, s.token, '{"jsonrpc":"1.0","id":29,"method":"ping"}', 'another JSON-RPC version', null);
  await assertSame(bridge, s.port, s.token, { jsonrpc: '2.0', id: 30, method: 'tools/call', params: ['describe'] }, 'params that are not an object');
  await assertSame(bridge, s.port, s.token, { jsonrpc: '2.0', id: 31, method: 'resources/list' }, 'an unknown method (2025)');
  await assertSame(bridge, s.port, s.token, { jsonrpc: '2.0', id: 32, method: 'resources/list', params: { _meta: MODERN_META } }, 'an unknown method (2026-07-28, 404 over HTTP)');
  await assertSame(
    bridge,
    s.port,
    s.token,
    { jsonrpc: '2.0', id: 33, method: 'tools/list', params: { _meta: { ...MODERN_META, 'io.modelcontextprotocol/protocolVersion': '2027-01-01' } } },
    'an unsupported protocol version (2026 rules)',
  );
  await assertSame(bridge, s.port, s.token, call(34, 'read', { sql: 'SELECT 1' }, false), 'and a good call after them');
});

test('STDIO-06: standard output held only protocol messages, one per line; standard input ending ends the bridge with 0', async () => {
  assert.ok(bridge.running(), 'the bridge is still running after every case above');
  assertProtocolOnly(bridge, 'the whole run');
  assertTokenNowhere(bridge, s.token, 'the whole run');
  assertFiltered(bridge.stderr(), 'the whole run');
  bridge.end();
  const ended = await bridge.exited();
  assert.deepEqual(ended, { code: 0, signal: null }, bridge.stderr());
  assertProtocolOnly(bridge, 'after the end');
});
