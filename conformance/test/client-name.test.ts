// Whose name a change carries when several clients share serve and its one token (rulings R-CN-1 to
// R-CN-4). Written by the test author before the fix. The cases are listed at the end of
// mysql/TESTCASES.md. serve is started again before each case, so no case hears another's clients.
//
// "Own name or none": where a client gave its name only when it connected, a case takes its name or
// no name, and never another client's. When serve gives the client a session, it must be its name.

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { bridgeEnv, startBridge, type Bridge } from './helpers/bridge.ts';
import { Browser, connectAgent, startServer, waitFor } from './helpers/chopmark.ts';
import { NO_TERMINAL, screenOf, usual, withGround } from './helpers/demo.ts';
import { NamedClient, answered, assertNamed, assertOwnOrNone, assertUnnamed, introduction, modernMeta, recordOf, request, type Place } from './helpers/named-client.ts';
import { PASSPHRASE, startScenario, type Scenario } from './helpers/scenario.ts';

const A = 'first-client';
const B = 'second-client';

let s: Scenario;

before(async () => {
  s = await startScenario({
    schema: "CREATE TABLE things (id integer PRIMARY KEY, v text); INSERT INTO things SELECT g, 'v' || g FROM generate_series(1, 200) g;",
    tables: ['public.things'],
    noAgent: true,
  });
});

after(async () => {
  await s?.stop();
});

/** serve ends and starts again: it has heard from nobody. */
async function restart(): Promise<void> {
  await s.server.stop();
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port });
  s.browser = await Browser.unlocked(s.port, PASSPHRASE);
}

beforeEach(restart);

let row = 0;
/** A change of a row that no other case touches. */
const change = (reason: string) => ({ table: 'public.things', reason, operations: [{ key: { id: String(++row) }, set: { v: `new ${row}` } }] });

const idOf = (text: string): string => JSON.parse(text).change_id;

/** The name on the Agent page and the one in the sidebar: the client heard last. */
async function heardLast(): Promise<{ page: string | undefined; sidebar: string | undefined }> {
  const { text } = await s.browser.get(s.browser.path('/agent'));
  return { page: /<div class="p-title"><h2[^>]*>([^<]*)<\/h2><\/div>/.exec(text)?.[1], sidebar: /<span class="sa-n">([^<]*)<\/span>/.exec(text)?.[1] };
}

// ---- two clients that give their names when they connect (R-CN-1) ------------------------------------

test('NAME-CN-01: A connects, B connects, A proposes without saying its name again: the change is not B\'s', async () => {
  const a = await NamedClient.connect(s, A);
  await NamedClient.connect(s, B);
  await assertOwnOrNone(s, await a.propose(change('From A.')), a, [B], 'A\'s change');
});

test('NAME-CN-02 (control): the same, and B proposes: the change is not A\'s', async () => {
  await NamedClient.connect(s, A);
  const b = await NamedClient.connect(s, B);
  await assertOwnOrNone(s, await b.propose(change('From B.')), b, [A], 'B\'s change');
});

test('NAME-CN-03: A and B propose in turn, and B connects again between them: each change is its own client\'s', async () => {
  const a = await NamedClient.connect(s, A);
  const b = await NamedClient.connect(s, B);
  const made: [string, NamedClient, string][] = [];
  for (const turn of [1, 2]) {
    made.push([await a.propose(change(`From A, ${turn}.`)), a, B]);
    made.push([await b.propose(change(`From B, ${turn}.`)), b, A]);
    await b.initialize();
  }
  for (const [i, [id, client, other]] of made.entries()) await assertOwnOrNone(s, id, client, [other], `change ${i + 1}`);
});

test('NAME-CN-04: four clients connect at the same moment, then propose at the same moment: no change is another client\'s', async () => {
  // Four: the most calls serve carries out at once for the agent.
  const names = Array.from({ length: 4 }, (_, i) => `client-number-${i + 1}`);
  const clients = await Promise.all(names.map((name) => NamedClient.connect(s, name)));
  const ids = await Promise.all(clients.map((client) => client.propose(change(`From ${client.name}.`))));
  for (const [i, client] of clients.entries()) await assertOwnOrNone(s, ids[i]!, client, names.filter((n) => n !== client.name), `the change of ${client.name}`);
});

// ---- a client that names itself in each request, beside one that does not (R-CN-1) ---------------------

test('NAME-CN-05 (control): A names itself in each request (2026-07-28), B connected last: A\'s change is A\'s', async () => {
  await NamedClient.connect(s, B);
  const id = idOf(answered(await request(s, 'tools/call', { name: 'propose', arguments: change('From A.'), _meta: modernMeta(A) })));
  await assertNamed(s, id, A, 'A\'s change');
});

test('NAME-CN-06: B connected, then A names itself in a request (2026-07-28), and B proposes: the change is not A\'s', async () => {
  const b = await NamedClient.connect(s, B);
  answered(await request(s, 'tools/call', { name: 'describe', arguments: {}, _meta: modernMeta(A) }));
  await assertOwnOrNone(s, await b.propose(change('From B.')), b, [A], 'B\'s change');
});

test('NAME-CN-07 (control): the name in the request itself comes before the one given on connecting', async () => {
  const client = await NamedClient.connect(s, B);
  const id = idOf(answered(await client.tool('propose', change('Named in the request.'), { 'io.modelcontextprotocol/clientInfo': { name: A, version: '1' } })));
  await assertNamed(s, id, A, 'the change');
});

// ---- clients that give no name (R-CN-2) ----------------------------------------------------------------

test('NAME-CN-08: a client that connects without a name, between A and B: its change has no name, and the page says "the agent"', async () => {
  await NamedClient.connect(s, A);
  const nameless = await NamedClient.connect(s, undefined);
  await NamedClient.connect(s, B);
  await assertUnnamed(s, await nameless.propose(change('From a client with no name.')), [A, B], 'its change');
});

test('NAME-CN-09: a request with no session and no name, after A connected: its change has no name', async () => {
  await NamedClient.connect(s, A);
  const id = idOf(answered(await request(s, 'tools/call', { name: 'propose', arguments: change('No session, no name.') })));
  await assertUnnamed(s, id, [A], 'its change');
});

test('NAME-CN-10: a request of the 2026-07-28 revision without a name, after A named itself in one: its change has no name', async () => {
  answered(await request(s, 'tools/call', { name: 'describe', arguments: {}, _meta: modernMeta(A) }));
  const id = idOf(answered(await request(s, 'tools/call', { name: 'propose', arguments: change('No name in _meta.'), _meta: modernMeta() })));
  await assertUnnamed(s, id, [A], 'its change');
});

test('NAME-CN-11: a request with a session id that serve never gave is answered as today, and its change has no name', async () => {
  await NamedClient.connect(s, A);
  for (const made of ['made-up', '00000000-0000-4000-8000-000000000000']) {
    const id = idOf(answered(await request(s, 'tools/call', { name: 'propose', arguments: change('A made-up session.') }, { 'Mcp-Session-Id': made })));
    await assertUnnamed(s, id, [A], `the change with the session id ${made}`);
  }
});

test('NAME-CN-12: A connected before serve was started again, B after: A is still answered, and its change is not B\'s', async () => {
  const a = await NamedClient.connect(s, A);
  await restart();
  await NamedClient.connect(s, B);
  const id = await a.propose(change('From A, after serve started again.'));
  // A serve that forgot A's session records no name; one that can still tell records A's.
  await assertOwnOrNone(s, id, { name: A }, [B], 'A\'s change');
});

// ---- the stdio bridge ----------------------------------------------------------------------------------

async function withBridges(count: number, run: (bridges: Bridge[]) => Promise<void>): Promise<void> {
  const cwd = join(s.projectDir, 'bridge');
  mkdirSync(cwd, { recursive: true });
  const bridges = Array.from({ length: count }, () => startBridge({ env: bridgeEnv(s.port, s.token), cwd }));
  try {
    await run(bridges);
  } finally {
    for (const bridge of bridges) await bridge.stop();
  }
}

async function connectThrough(bridge: Bridge, name: string): Promise<void> {
  bridge.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: introduction(name) });
  assert.equal((await bridge.answer(1)).message.result.serverInfo.name, 'chopmark');
  bridge.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
}

async function proposeThrough(bridge: Bridge, id: number, reason: string): Promise<string> {
  bridge.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'propose', arguments: change(reason) } });
  const { message, line } = await bridge.answer(id);
  assert.ok(message.result && !message.result.isError, line);
  return idOf(message.result.content[0].text);
}

test('NAME-CN-13: two bridges (chopmark mcp), A\'s and B\'s, propose in turn: neither change is the other client\'s', async () => {
  await withBridges(2, async ([a, b]) => {
    await connectThrough(a!, A);
    await connectThrough(b!, B);
    const first = await proposeThrough(a!, 2, 'From A, through a bridge.');
    const second = await proposeThrough(b!, 2, 'From B, through a bridge.');
    const third = await proposeThrough(a!, 3, 'From A again.');
    await assertOwnOrNone(s, first, { name: A }, [B], 'A\'s first change');
    await assertOwnOrNone(s, second, { name: B }, [A], 'B\'s change');
    await assertOwnOrNone(s, third, { name: A }, [B], 'A\'s second change');
  });
});

test('NAME-CN-14 (control): one bridge, one client: its name is recorded', async () => {
  await withBridges(1, async ([bridge]) => {
    await connectThrough(bridge!, A);
    await assertNamed(s, await proposeThrough(bridge!, 2, 'Through a bridge.'), A, 'the change');
  });
});

// ---- an undo -------------------------------------------------------------------------------------------

test('NAME-CN-15: A proposes the undo of B\'s change, B connected last: the undo is not B\'s, and B\'s change is not A\'s', async () => {
  const a = await NamedClient.connect(s, A);
  const b = await NamedClient.connect(s, B);
  const id = await b.propose(change('From B.'));
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  await waitFor('B\'s change to be applied', async () => recordOf(s, id).status === 'applied');
  const undo = await a.propose({ change_id: id, reason: 'A takes it back.' }, 'propose_undo');
  assert.equal(recordOf(s, undo).undoOf, id);
  await assertOwnOrNone(s, undo, a, [B], 'A\'s undo');
  await assertOwnOrNone(s, id, b, [A], 'B\'s change');
});

// ---- the Agent page (R-CN-3) ---------------------------------------------------------------------------

test('NAME-CN-16 (control): the Agent page and the sidebar show the client heard last, as before', async () => {
  const a = await NamedClient.connect(s, A);
  assert.deepEqual(await heardLast(), { page: A, sidebar: A });
  await NamedClient.connect(s, B);
  assert.deepEqual(await heardLast(), { page: B, sidebar: B });
  answered(await a.tool('describe', {}));
  assert.deepEqual(await heardLast(), { page: B, sidebar: B }, 'a request without a name keeps the last name given');
  answered(await request(s, 'tools/call', { name: 'describe', arguments: {}, _meta: modernMeta('third-client') }));
  assert.deepEqual(await heardLast(), { page: 'third-client', sidebar: 'third-client' });
  await NamedClient.connect(s, undefined);
  assert.deepEqual(await heardLast(), { page: 'The agent', sidebar: 'The agent' }, 'a client that connects without a name');
});

test('NAME-CN-17: the Agent page shows B, heard last, while the change A proposed after that is not B\'s', async () => {
  const a = await NamedClient.connect(s, A);
  await NamedClient.connect(s, B);
  const id = await a.propose(change('From A.'));
  assert.deepEqual(await heardLast(), { page: B, sidebar: B });
  await assertOwnOrNone(s, id, a, [B], 'A\'s change');
});

// ---- controls: one client, and what a request may do (R-CN-4) ------------------------------------------

test('NAME-CN-18 (control): one client: the name it gave on connecting is recorded and shown (the MCP SDK\'s client)', async () => {
  for (const era of ['legacy', 'auto'] as const) {
    const agent = await connectAgent(s.server.base, s.token, era);
    try {
      const { change_id } = await agent.call('propose', change(`From the only client, ${era}.`));
      await assertNamed(s, change_id, 'chopmark-tests', era);
    } finally {
      await agent.close();
    }
  }
});

test('NAME-CN-19 (control): one client whose name is long, or holds line ends and letters outside ASCII: its first 100 characters are recorded as given', async () => {
  for (const name of ['x'.repeat(300), 'na\u00efve \u5ba2\u6237 \ud83e\udd16', 'one\r\nMcp-Session-Id: two\r\n\r\n', '"quoted"; <i>a</i>=\u0007']) {
    await restart();
    const client = await NamedClient.connect(s, name);
    const id = await client.propose(change('A name that is hard to carry.'));
    assert.equal(recordOf(s, id).agentName, [...name].slice(0, 100).join(''), JSON.stringify(name));
  }
});

test('NAME-CN-20 (control): the only client gives no name: its change has none, and the page says "the agent"', async () => {
  const nameless = await NamedClient.connect(s, undefined);
  await assertUnnamed(s, await nameless.propose(change('From the only client, with no name.')), [A, B], 'its change');
});

test('NAME-CN-21 (control): a client with no session and no name gets the answers a named one gets; without the token, no name or session helps', async () => {
  const a = await NamedClient.connect(s, A);
  const bare = (name: string, args: unknown) => request(s, 'tools/call', { name, arguments: args });
  const id = await a.propose(change('From A.'));
  const calls: [string, unknown][] = [
    ['describe', {}],
    ['read', { sql: 'SELECT id, v FROM public.things WHERE id = 200' }],
    ['status', { change_id: id }],
    ['propose_undo', { change_id: id, reason: 'Not applied yet.' }],
    ['read', { sql: 'DELETE FROM public.things' }],
  ];
  for (const [name, args] of calls) {
    const [named, unnamed] = [await a.tool(name, args), await bare(name, args)];
    assert.equal(unnamed.status, 200, name);
    assert.deepEqual(unnamed.json.result, named.json.result, name);
  }
  assert.equal(recordOf(s, idOf(answered(await bare('propose', change('With no session and no name.'))))).status, 'pending');
  for (const token of ['wrong', '']) {
    const refused = await request({ port: s.port, token }, 'tools/call', { name: 'describe', arguments: {}, _meta: modernMeta(A) }, a.headers()['Mcp-Session-Id'] ? { 'Mcp-Session-Id': a.session! } : {});
    assert.equal(refused.status, 401);
  }
});

// ---- the demo ------------------------------------------------------------------------------------------

test('NAME-CN-22: after `chopmark demo` proposed its sample, the change of a client that gives no name is not the demo\'s', { skip: NO_TERMINAL }, async () => {
  await withGround(async (g) => {
    const screen = await screenOf(g.start(await usual()));
    const at: Place = { port: screen.port, token: readFileSync(screen.tokenFile, 'utf8').trim(), dataDir: join(screen.folder, 'data'), browser: await Browser.unlocked(screen.port, screen.passphrase) };
    const id = idOf(answered(await request(at, 'tools/call', { name: 'propose', arguments: { table: 'public.customers', reason: 'From an agent.', operations: [{ key: { id: '2' }, set: { note: 'From an agent.' } }] } })));
    await assertNamed(at, screen.id, 'chopmark demo sample', 'the sample');
    await assertUnnamed(at, id, ['chopmark demo sample'], 'the agent\'s change');
  });
});
