// Design section 19, item 1 (fifth review): the person can be locked out before
// unlocking. When other connections fill the general slots, a browser without a
// session lands on a kept slot. The kept slots must also serve what a person
// needs before unlocking: the passphrase page (GET / and GET /changes/<id>) and
// POST /unlock, one request per connection, then close. Once unlocked, the
// person reads and approves through the kept slots too.
//
// The review's second case (beyond section 19): a browser that has unlocked must
// not be able to fill the kept slots with its own idle keep-alive connections,
// so that its next connection is closed unanswered. Every connection on a kept
// slot serves one request and is then closed.
//
// Design section 20, item 3 (sixth review): stalled POST /unlock requests, sent
// with no session and no body, must not hold the kept slots. A kept slot is
// committed to a request only once its whole body has arrived with a valid
// session cookie and form token; until then a newer connection can take it.

import assert from 'node:assert/strict';
import { connect, type Socket } from 'node:net';
import { after, before, test } from 'node:test';
import { connectAgent, decodeHtml, sleep, startServer } from './helpers/chopmark.ts';
import { PASSPHRASE, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE notes (id integer PRIMARY KEY, body text NOT NULL);
INSERT INTO notes VALUES (1, 'one'), (2, 'two');
`;

// 8 connections: 4 general, 4 kept for the person.
const LIMIT = { CHOPMARK_LIMIT_MAX_HTTP_CONNECTIONS: '8' };
const GENERAL = 4;

let s: Scenario;
let changeId = '';

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.notes'], serveEnv: LIMIT });
  const proposal = await s.agent.call('propose', { table: 'public.notes', reason: 'Edit note 1.', operations: [{ key: { id: '1' }, set: { body: 'edited' } }] });
  changeId = proposal.change_id;
  // Start again, so that no connection of the scenario's agent or browser holds a slot.
  await s.agent.close();
  await s.server.stop();
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port, env: LIMIT });
});

after(async () => {
  await s?.stop();
});

interface Answer {
  status: number;
  headers: Record<string, string>;
  body: string;
  /** The server closed the connection after answering (the test did not). */
  closedByServer: boolean;
  ms: number;
}

/**
 * One request on a new connection of its own, sent as a browser sends it
 * (keep-alive). Resolves with the answer, or with `error` when the connection
 * was closed or reset with no answer.
 */
function exchange(method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<Answer | { error: string; ms: number }> {
  const started = Date.now();
  return new Promise((resolveExchange) => {
    const socket = connect(s.port, '127.0.0.1');
    let data = Buffer.alloc(0);
    let done = false;
    let complete: Answer | null = null;
    const finish = (result: Answer | { error: string; ms: number }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolveExchange(result);
    };
    const parse = (): Answer | null => {
      const end = data.indexOf('\r\n\r\n');
      if (end < 0) return null;
      const head = data.subarray(0, end).toString('latin1').split('\r\n');
      const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(head[0] ?? '')?.[1] ?? '0');
      const hs: Record<string, string> = {};
      for (const line of head.slice(1)) {
        const i = line.indexOf(':');
        if (i > 0) hs[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
      }
      const length = Number(hs['content-length'] ?? '0');
      if (data.length < end + 4 + length) return null;
      return { status, headers: hs, body: data.subarray(end + 4, end + 4 + length).toString('utf8'), closedByServer: false, ms: Date.now() - started };
    };
    const timer = setTimeout(() => finish(complete ?? { error: 'no answer in 10 seconds', ms: Date.now() - started }), 10_000);
    socket.on('error', (e) => finish(complete ?? { error: e.message, ms: Date.now() - started }));
    socket.on('data', (d: Buffer) => {
      data = Buffer.concat([data, d]);
      if (!complete) {
        complete = parse();
        // The answer is complete: give the server a moment to close the connection, as it says it will.
        if (complete) setTimeout(() => finish(complete!), 1000);
      }
    });
    socket.on('close', () => finish(complete ? { ...complete, closedByServer: true } : { error: 'closed with no answer', ms: Date.now() - started }));
    socket.on('connect', () => {
      const lines = [`${method} ${path} HTTP/1.1`, `Host: localhost:${s.port}`, 'Connection: keep-alive'];
      for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
      if (body !== undefined) lines.push(`Content-Length: ${Buffer.byteLength(body)}`);
      socket.write(lines.join('\r\n') + '\r\n\r\n' + (body ?? ''));
    });
  });
}

function answered(result: Answer | { error: string; ms: number }, what: string): Answer {
  if ('error' in result) assert.fail(`${what}: no answer (${result.error}) after ${result.ms} ms`);
  return result;
}

/** A keep-alive connection that keeps asking for the passphrase page, so that it is never idle long enough to be closed. */
interface Filler {
  socket: Socket;
  closed: () => boolean;
}

async function openFiller(): Promise<Filler> {
  const socket = connect(s.port, '127.0.0.1');
  socket.on('error', () => {});
  let closed = false;
  socket.on('close', () => (closed = true));
  await new Promise<void>((resolveConnect) => socket.once('connect', () => resolveConnect()));
  let answer = '';
  const first = new Promise<void>((resolveAnswer) => {
    const onData = (d: Buffer) => {
      answer += d.toString();
      if (answer.includes('</html>') || (answer.includes('\r\n\r\n') && !answer.startsWith('HTTP/1.1 200'))) {
        socket.off('data', onData);
        resolveAnswer();
      }
    };
    socket.on('data', onData);
    socket.once('close', () => resolveAnswer());
  });
  socket.write(`GET / HTTP/1.1\r\nHost: localhost:${s.port}\r\nConnection: keep-alive\r\n\r\n`);
  await first;
  assert.ok(answer.startsWith('HTTP/1.1 200') && !closed, `a connection meant to fill a general slot got: ${answer.split('\r\n')[0] || '(closed with no answer)'}`);
  return { socket, closed: () => closed };
}

/** Fills the general slots with connections that stay open; returns a function that closes them. */
async function fillGeneralSlots(): Promise<{ fillers: Filler[]; stop: () => void }> {
  const fillers: Filler[] = [];
  for (let i = 0; i < GENERAL; i++) fillers.push(await openFiller());
  const ping = setInterval(() => {
    for (const f of fillers) if (!f.closed()) f.socket.write(`GET / HTTP/1.1\r\nHost: localhost:${s.port}\r\nConnection: keep-alive\r\n\r\n`);
  }, 2000);
  return {
    fillers,
    stop: () => {
      clearInterval(ping);
      for (const f of fillers) f.socket.destroy();
    },
  };
}

const cookieOf = (a: Answer) => (a.headers['set-cookie'] ?? '').split(';')[0]!;
const field = (html: string, name: string) => decodeHtml(new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? '');
const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
const formHeaders = (cookie: string) => ({ Origin: `http://localhost:${s.port}`, Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' });

test('web: with the general connection slots taken, a person with no session can load the passphrase page, unlock, read and approve', async () => {
  const general = await fillGeneralSlots();
  try {
    // The general slots are taken: a request that is not the person's is refused on a kept slot.
    const other = answered(await exchange('GET', '/nothing-here'), 'a request without a session');
    assert.equal(other.status, 503, `the general slots are not all taken: ${other.status}`);
    assert.match(other.body, /as many connections as it allows/);

    // The link the agent gives: the passphrase page, on a connection of its own.
    const page = answered(await exchange('GET', `/changes/${changeId}`), 'the passphrase page');
    assert.equal(page.status, 200, `the passphrase page: ${page.status} ${page.body.trim()}`);
    assert.match(page.body, /action="\/unlock"/);
    assert.ok(page.closedByServer, 'the connection was not closed after the passphrase page');
    const lockedCookie = cookieOf(page);
    assert.match(lockedCookie, /^chopmark_session_\d+=/);

    // Unlock.
    const unlock = answered(
      await exchange('POST', '/unlock', formHeaders(lockedCookie), form({ csrf: field(page.body, 'csrf'), next: field(page.body, 'next'), passphrase: PASSPHRASE })),
      'unlock',
    );
    assert.equal(unlock.status, 303, `unlock: ${unlock.status} ${unlock.body.trim()}`);
    assert.ok(unlock.closedByServer, 'the connection was not closed after unlocking');
    const location = unlock.headers.location ?? '';
    const prefix = /^(\/s\/[^/]+)\/changes\//.exec(location)?.[1];
    assert.ok(prefix, `unlock went to ${location}`);
    const cookie = cookieOf(unlock);

    // Read: the index and the change's page.
    const index = answered(await exchange('GET', `${prefix}/`, { Cookie: cookie }), 'the index');
    assert.equal(index.status, 200);
    // The Inbox (design section 26.4): only an unlocked session is shown it.
    assert.match(index.body, /<h1 id="listH" tabindex="-1">Inbox<\/h1><span class="sub" id="waitSub">\d+ waiting<\/span>/);
    // The change's page in the decision bar's approve mode, which holds the form and its digest (design section 26.7).
    const review = answered(await exchange('GET', `${prefix}/changes/${changeId}?decide=approve`, { Cookie: cookie }), "the change's page");
    assert.equal(review.status, 200);
    assert.ok(review.closedByServer, 'a connection on a kept slot was kept open after its request');

    // Approve.
    const approve = answered(
      await exchange('POST', `${prefix}/changes/${changeId}/approve`, formHeaders(cookie), form({ csrf: field(review.body, 'csrf'), digest: field(review.body, 'digest'), passphrase: PASSPHRASE })),
      'approve',
    );
    assert.equal(approve.status, 303, `approve: ${approve.status} ${approve.body.trim()}`);
    const view = answered(await exchange('GET', `${prefix}/changes/${changeId}.json`, { Cookie: cookie }), 'the change view');
    assert.equal(view.status, 200);
    assert.equal(JSON.parse(view.body).status, 'applied');

    // The general slots stayed taken the whole time.
    assert.ok(
      general.fillers.every((f) => !f.closed()),
      `${general.fillers.filter((f) => f.closed()).length} of the connections filling the general slots closed during the test`,
    );
    const still = answered(await exchange('GET', '/nothing-here'), 'a request without a session');
    assert.equal(still.status, 503);
  } finally {
    general.stop();
  }
  await sleep(300);
});

test('web: idle keep-alive connections of an unlocked browser cannot fill the kept slots and shut out its next connection', async () => {
  // Unlock while the general slots are free.
  const page = answered(await exchange('GET', '/'), 'the passphrase page');
  assert.equal(page.status, 200);
  const unlock = answered(
    await exchange('POST', '/unlock', formHeaders(cookieOf(page)), form({ csrf: field(page.body, 'csrf'), next: '/', passphrase: PASSPHRASE })),
    'unlock',
  );
  assert.equal(unlock.status, 303, `unlock: ${unlock.status} ${unlock.body.trim()}`);
  const prefix = /^(\/s\/[^/]+)\//.exec(unlock.headers.location ?? '')?.[1];
  assert.ok(prefix, `unlock went to ${unlock.headers.location}`);
  const cookie = cookieOf(unlock);
  await sleep(300);

  const general = await fillGeneralSlots();
  const kept: Socket[] = [];
  try {
    // The browser opens four connections, one request each, and leaves them idle.
    for (let i = 0; i < 4; i++) {
      const socket = connect(s.port, '127.0.0.1');
      socket.on('error', () => {});
      kept.push(socket);
      await new Promise<void>((resolveConnect) => socket.once('connect', () => resolveConnect()));
      let answer = '';
      await new Promise<void>((resolveAnswer) => {
        socket.on('data', (d: Buffer) => {
          answer += d.toString();
          if (answer.includes('</html>')) resolveAnswer();
        });
        socket.once('close', () => resolveAnswer());
        socket.write(`GET ${prefix}/ HTTP/1.1\r\nHost: localhost:${s.port}\r\nCookie: ${cookie}\r\nConnection: keep-alive\r\n\r\n`);
      });
      assert.match(answer, /^HTTP\/1\.1 200/, `the browser's connection ${i + 1} got: ${answer.split('\r\n')[0] || '(closed with no answer)'}`);
    }
    // Its next connection is still answered, at once.
    const next = answered(await exchange('GET', `${prefix}/`, { Cookie: cookie }), "the browser's fifth connection");
    assert.equal(next.status, 200);
    assert.match(next.body, /<h1 id="listH" tabindex="-1">Inbox<\/h1><span class="sub" id="waitSub">\d+ waiting<\/span>/);
    assert.ok(next.ms < 1500, `the browser waited ${next.ms} ms`);
    assert.ok(
      general.fillers.every((f) => !f.closed()),
      'a connection filling the general slots closed during the test',
    );
  } finally {
    general.stop();
    for (const socket of kept) socket.destroy();
  }
  await sleep(300);
  // Afterwards the agent is served as before.
  s.agent = await connectAgent(s.server.base, s.token);
  assert.deepEqual((await s.agent.call('read', { sql: 'SELECT 1' })).rows, [['1']]);
});

// Design section 20, item 3. The stated time: the person loads the passphrase
// page and unlocks within 10 seconds, retrying as a browser's reload would.
const PERSON_WITHIN_MS = 10_000;

test('web: stalled POST /unlock headers sent again and again on the kept slots do not keep a person from loading the passphrase page and unlocking', async () => {
  const general = await fillGeneralSlots();
  const stalled = new Set<Socket>();
  let stopped = false;
  // POST /unlock headers that promise a body which never comes, with no session.
  const stall = () => {
    if (stopped) return;
    const socket = connect(s.port, '127.0.0.1');
    stalled.add(socket);
    socket.on('error', () => {});
    socket.once('connect', () =>
      socket.write(
        `POST /unlock HTTP/1.1\r\nHost: localhost:${s.port}\r\nOrigin: http://localhost:${s.port}\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: 100\r\n\r\n`,
      ),
    );
    // A slot given back is taken again at once.
    socket.once('close', () => {
      stalled.delete(socket);
      stall();
    });
  };
  for (let i = 0; i < 8; i++) stall();
  const steady = setInterval(stall, 5);
  try {
    await sleep(300);
    const start = Date.now();
    let page: Answer | undefined;
    let last = '';
    while (!page && Date.now() - start < PERSON_WITHIN_MS) {
      const r = await exchange('GET', `/changes/${changeId}`);
      if (!('error' in r) && r.status === 200) page = r;
      else {
        last = 'error' in r ? r.error : `${r.status}`;
        await sleep(250);
      }
    }
    assert.ok(page, `the passphrase page did not load within ${PERSON_WITHIN_MS} ms (last: ${last})`);
    const lockedCookie = cookieOf(page);
    let unlock: Answer | undefined;
    while (!unlock && Date.now() - start < PERSON_WITHIN_MS) {
      const r = await exchange('POST', '/unlock', formHeaders(lockedCookie), form({ csrf: field(page.body, 'csrf'), next: field(page.body, 'next'), passphrase: PASSPHRASE }));
      if (!('error' in r)) unlock = r;
      else {
        last = r.error;
        await sleep(250);
      }
    }
    assert.ok(unlock, `the person could not unlock within ${PERSON_WITHIN_MS} ms (last: ${last})`);
    assert.equal(unlock.status, 303, `unlock: ${unlock.status} ${unlock.body.trim()}`);
  } finally {
    stopped = true;
    clearInterval(steady);
    for (const socket of stalled) socket.destroy();
    general.stop();
  }
  await sleep(300);
});
