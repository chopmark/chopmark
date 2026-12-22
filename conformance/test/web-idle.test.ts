// Design section 17 (third review), "idle connections must not lock the
// person out". serve serves at most maxHttpConnections connections at a time.
// A client that keeps that many keep-alive connections open and idle must not
// stop a person who has unlocked the review page from using it: a few
// connections are kept for requests that carry an unlocked session's cookie,
// and idle connections are closed after a short time.
//
// Stated times: a browser that has unlocked the review page is answered within
// one second; so is a request for the passphrase page (design section 19, item
// 1), on a connection that is then closed; any other request is answered at
// once (a refusal saying to try again) and is served once the idle connections
// are closed, within 12 seconds of their last request.

import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { connect, type Socket } from 'node:net';
import { after, before, test } from 'node:test';
import { sleep } from './helpers/chopmark.ts';
import { startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE notes (id integer PRIMARY KEY, body text NOT NULL);
INSERT INTO notes VALUES (1, 'one');
`;

const MAX_HTTP_CONNECTIONS = 64;

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.notes'] });
});

after(async () => {
  await s?.stop();
});

/** One request on a connection of its own (no pooled connection is reused). */
function fresh(path: string, headers: Record<string, string> = {}): Promise<{ status: number; text: string; ms: number } | { error: string; ms: number }> {
  const started = Date.now();
  return new Promise((resolveRequest) => {
    const req = httpRequest({ host: '127.0.0.1', port: s.port, method: 'GET', path, agent: false, setHost: false, headers: { Host: `localhost:${s.port}`, ...headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d: string) => (text += d));
      res.on('end', () => resolveRequest({ status: res.statusCode ?? 0, text, ms: Date.now() - started }));
    });
    req.setTimeout(20_000, () => req.destroy(new Error('no answer in 20 seconds')));
    req.on('error', (error) => resolveRequest({ error: error.message, ms: Date.now() - started }));
    req.end();
  });
}

/** A keep-alive connection that made one request, got its answer, and now sits idle. */
async function idleConnection(): Promise<{ socket: Socket; closed: () => number; firstLine: string }> {
  const socket = connect(s.port, '127.0.0.1');
  socket.on('error', () => {});
  let closedAt = 0;
  socket.on('close', () => (closedAt = Date.now()));
  await new Promise<void>((resolveConnect) => socket.once('connect', () => resolveConnect()));
  let answer = '';
  const answered = new Promise<void>((resolveAnswer) => {
    socket.on('data', (d: Buffer) => {
      answer += d.toString();
      if (answer.includes('</html>') || answer.includes('\r\n\r\n') && !answer.startsWith('HTTP/1.1 200')) resolveAnswer();
    });
    socket.once('close', () => resolveAnswer());
  });
  socket.write(`GET / HTTP/1.1\r\nHost: localhost:${s.port}\r\nConnection: keep-alive\r\n\r\n`);
  await answered;
  return { socket, closed: () => closedAt, firstLine: answer.split('\r\n')[0] ?? '(closed with no answer)' };
}

test('web: with maxHttpConnections idle keep-alive connections open, the person who unlocked the review page is still answered', async () => {
  const idle: Awaited<ReturnType<typeof idleConnection>>[] = [];
  try {
    for (let i = 0; i < MAX_HTTP_CONNECTIONS; i++) idle.push(await idleConnection());
    const flooded = Date.now();

    // The person's browser, unlocked before the flood, opens its index page.
    const person = await fresh(s.browser.path('/'), { Cookie: s.browser.cookie() });
    assert.ok('status' in person, `the review page did not answer the person (${'error' in person ? person.error : ''}) after ${person.ms} ms`);
    assert.equal(person.status, 200);
    // The Inbox (design section 26.4): only an unlocked session is shown it.
    assert.match(person.text, /<h1 id="listH" tabindex="-1">Inbox<\/h1><span class="sub" id="waitSub">\d+ waiting<\/span>/);
    assert.ok(person.ms < 1000, `the person waited ${person.ms} ms`);

    // Every slot is taken: the connections that found none free were answered, never dropped
    // unanswered. They asked for the passphrase page, which a kept slot serves on a connection
    // it then closes (design section 19, item 1); any other request would be answered 503.
    const open = idle.filter((c) => !c.closed()).length;
    const answeredThenClosed = idle.filter((c) => c.closed() && /^HTTP\/1\.1 (200|503) /.test(c.firstLine)).length;
    assert.ok(open >= MAX_HTTP_CONNECTIONS / 2, `only ${open} of ${MAX_HTTP_CONNECTIONS} idle connections stayed open: ${[...new Set(idle.map((c) => c.firstLine))].join('; ')}`);
    assert.equal(open + answeredThenClosed, MAX_HTTP_CONNECTIONS, `some connections were closed without an answer: ${idle.map((c) => c.firstLine).join('; ')}`);

    // A request without an unlocked session is answered at once: the passphrase page is
    // served (design section 19, item 1); anything else is refused with a sentence.
    const stranger = await fresh('/');
    assert.ok('status' in stranger, `a request without a session got no answer: ${'error' in stranger ? stranger.error : ''}`);
    assert.equal(stranger.status, 200);
    assert.match(stranger.text, /action="\/unlock"/);
    assert.ok(stranger.ms < 1000, `the passphrase page took ${stranger.ms} ms`);
    // (404 when a connection of the scenario's own agent or browser has closed meanwhile and freed a slot.)
    const other = await fresh('/nothing-here');
    assert.ok('status' in other, `a request without a session got no answer: ${'error' in other ? other.error : ''}`);
    if (other.status !== 404) {
      assert.equal(other.status, 503);
      assert.match(other.text, /as many connections as it allows/);
    }

    // The idle connections are closed after a short time, and then anyone is served.
    while (idle.some((c) => !c.closed()) && Date.now() - flooded < 15_000) await sleep(250);
    const stillOpen = idle.filter((c) => !c.closed()).length;
    assert.equal(stillOpen, 0, `${stillOpen} idle connections were still open ${Date.now() - flooded} ms after their last request`);
    const latest = Math.max(...idle.map((c) => c.closed())) - flooded;
    assert.ok(latest <= 12_000, `the last idle connection was closed ${latest} ms after the flood`);
    const later = await fresh('/');
    assert.ok('status' in later && later.status === 200, JSON.stringify(later));
  } finally {
    for (const c of idle) c.socket.destroy();
  }
});

test('web: connections that send nothing cannot keep the person out either', async () => {
  const sockets: Socket[] = [];
  try {
    // Twice the limit, sending nothing: the general connections and the kept ones fill up.
    for (let i = 0; i < 2 * MAX_HTTP_CONNECTIONS; i++) {
      const socket = connect(s.port, '127.0.0.1');
      socket.on('error', () => {});
      sockets.push(socket);
      await new Promise<void>((resolveConnect) => {
        socket.once('connect', () => resolveConnect());
        socket.once('close', () => resolveConnect());
      });
    }
    const person = await fresh(s.browser.path('/'), { Cookie: s.browser.cookie() });
    assert.ok('status' in person && person.status === 200, `the person got ${JSON.stringify(person).slice(0, 200)}`);
    assert.ok(person.ms < 1000, `the person waited ${person.ms} ms`);
  } finally {
    for (const socket of sockets) socket.destroy();
  }
  await sleep(300);
});
