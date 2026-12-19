// Design section 16.1, "Limits" (second review, new defect 9 and finding 13):
//   - requests without a session cannot push out a session that was unlocked;
//   - the web server caps concurrent connections (maxHttpConnections);
//   - a request body that arrives too slowly is cut off;
//   - the pending-bytes limit is checked before a preview runs, so a full
//     queue costs the database nothing.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { after, before, test } from 'node:test';
import { connectAgent, rawRequest, sleep, startServer } from './helpers/chopmark.ts';
import { startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE notes (id integer PRIMARY KEY, body text NOT NULL);
INSERT INTO notes SELECT g, 'note ' || g FROM generate_series(1, 10) g;
`;

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.notes'], logStatements: true });
});

after(async () => {
  await s?.stop();
});

/** Stops the server and starts it again with these limits (and the agent with it). */
async function restart(env: Record<string, string>): Promise<void> {
  await s.agent.close();
  await s.server.stop();
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port, env });
  s.agent = await connectAgent(s.server.base, s.token);
}

test('web: a thousand requests without a session do not push out a session that was unlocked', async () => {
  const index = await s.browser.get(s.browser.path('/'));
  // The Inbox (design section 26.4): only an unlocked session is shown it.
  assert.match(index.text, /<h1 id="listH" tabindex="-1">Inbox<\/h1><span class="sub" id="waitSub">\d+ waiting<\/span>/);
  for (let batch = 0; batch < 44; batch++) {
    await Promise.all(Array.from({ length: 25 }, () => rawRequest(s.port, 'GET', '/', { Host: `localhost:${s.port}` })));
  }
  const again = await s.browser.get(s.browser.path('/'));
  assert.equal(again.status, 200);
  assert.match(again.text, /<h1 id="listH" tabindex="-1">Inbox<\/h1><span class="sub" id="waitSub">\d+ waiting<\/span>/, 'the unlocked session was pushed out by requests that had none');
});

test('web: a request body that arrives too slowly is cut off', async () => {
  const socket = connect(s.port, '127.0.0.1');
  socket.on('error', () => {});
  let closedAt = 0;
  let answer = '';
  socket.on('data', (d: Buffer) => (answer += d.toString()));
  socket.on('close', () => (closedAt = Date.now()));
  await new Promise<void>((resolveConnect) => socket.once('connect', () => resolveConnect()));
  const started = Date.now();
  socket.write(
    ['POST /unlock HTTP/1.1', `Host: localhost:${s.port}`, `Origin: http://localhost:${s.port}`, 'Content-Type: application/x-www-form-urlencoded', 'Content-Length: 100', '', ''].join('\r\n'),
  );
  const drip = setInterval(() => {
    if (!socket.destroyed) socket.write('a');
  }, 1000);
  try {
    while (!closedAt && Date.now() - started < 16_000) await sleep(200);
  } finally {
    clearInterval(drip);
    socket.destroy();
  }
  assert.ok(closedAt > 0, `a body sent one byte a second was still being read after ${Math.round((Date.now() - started) / 1000)} seconds`);
  assert.ok(closedAt - started < 15_000);
  assert.match(answer, /^HTTP\/1\.1 408/);
});

test('web: with the pending changes already over the byte limit, propose is refused before any preview runs', async () => {
  const first = await s.agent.call('propose', { table: 'public.notes', reason: 'A waiting change.', operations: [{ key: { id: '1' }, set: { body: 'edited' } }] });
  assert.equal(first.status, 'pending');
  // Start again with a limit below what is already waiting.
  await restart({ CHOPMARK_LIMIT_MAX_PENDING_BYTES: '1000' });
  const previews = () => (readFileSync(s.cluster.logFile, 'utf8').match(/statement: BEGIN ISOLATION LEVEL REPEATABLE READ\n/g) ?? []).length;
  const before = previews();
  const refused = await s.agent.raw('propose', { table: 'public.notes', reason: 'One more.', operations: [{ key: { id: '2' }, set: { body: 'edited' } }] });
  assert.equal(refused.isError, true, refused.text.slice(0, 200));
  assert.match(refused.text, /waiting for review/);
  await sleep(300);
  assert.equal(previews(), before, 'a preview ran in the database although the pending changes were already over the limit');
});

test('web: connections past maxHttpConnections are closed at once; the ones within it are served', async () => {
  // Start the server without an agent: an agent's idle connections would hold some of
  // the eight slots after it closes, and the count below would depend on timing.
  await s.agent.close();
  await s.server.stop();
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port, env: { CHOPMARK_LIMIT_MAX_HTTP_CONNECTIONS: '8' } });
  const sockets: Socket[] = [];
  const closed = new Set<number>();
  try {
    for (let i = 0; i < 20; i++) {
      const socket = connect(s.port, '127.0.0.1');
      socket.on('error', () => {});
      socket.on('close', () => closed.add(i));
      sockets.push(socket);
      await new Promise<void>((resolveConnect) => socket.once('connect', () => resolveConnect()));
    }
    await sleep(1000);
    assert.ok(closed.size >= 12, `only ${closed.size} of 20 idle connections were closed with a cap of 8`);
    assert.ok(closed.size <= 13, `${closed.size} of 20 were closed: the cap of 8 was not served`);
  } finally {
    for (const socket of sockets) socket.destroy();
  }
  await sleep(300);
  // With the idle ones gone, requests are served again.
  assert.equal((await rawRequest(s.port, 'GET', '/', { Host: `localhost:${s.port}` })).status, 200);
  s.agent = await connectAgent(s.server.base, s.token);
});
