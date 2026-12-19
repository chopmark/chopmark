// Design section 24.12: a client that asks for a page and then stops reading cannot hold a
// connection slot, a kept one included. A response whose writing makes no progress for 10
// seconds closes its connection.

import assert from 'node:assert/strict';
import { globalAgent } from 'node:http';
import { connect, type Socket } from 'node:net';
import { after, before, test } from 'node:test';
import { Browser, sleep, startServer } from './helpers/chopmark.ts';
import { PASSPHRASE, startScenario, type Scenario } from './helpers/scenario.ts';

// 50 rows that each hold 400 kB the change does not touch: the rows table shows them all
// (folded, each whole value in its disclosure), so the page is about 20 MB, more than the
// sockets on this machine buffer. (The cards view this asked for is gone, design section 26.1;
// the table holds the same values.)
const SCHEMA = `
CREATE TABLE big (id integer PRIMARY KEY, flag text, payload text);
INSERT INTO big SELECT g, 'x', repeat('y', 400000) FROM generate_series(1, 50) g;
`;

const LARGE = { CHOPMARK_LIMIT_MAX_IMAGE_BYTES: '134217728', CHOPMARK_LIMIT_MAX_PENDING_BYTES: '268435456' };

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.big'], serveEnv: LARGE });
});

after(async () => {
  await s?.stop();
});

/** A connection that sends one request for `path` with this browser's cookie, and does not read. */
function stall(path: string): Promise<Socket> {
  return new Promise((resolveSocket, reject) => {
    const socket = connect({ host: '127.0.0.1', port: s.port }, () => {
      socket.pause();
      socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost:${s.port}\r\nCookie: ${s.browser.cookie()}\r\n\r\n`);
      resolveSocket(socket);
    });
    socket.on('error', () => {});
    socket.once('error', reject);
  });
}

/** Reads what a stalled connection holds, until the server closes it or 5 seconds pass. */
function drain(socket: Socket): Promise<{ bytes: number; closed: boolean; length: number }> {
  return new Promise((resolveDrain) => {
    let bytes = 0;
    let head = '';
    const finish = (closed: boolean) => {
      clearTimeout(timer);
      const length = Number(/content-length: (\d+)/i.exec(head)?.[1] ?? -1);
      resolveDrain({ bytes, closed, length });
    };
    const timer = setTimeout(() => finish(false), 5000);
    socket.on('data', (d: Buffer) => {
      if (head.length < 4096) head += d.toString('latin1', 0, Math.min(d.length, 4096));
      bytes += d.length;
    });
    socket.once('close', () => finish(true));
    socket.resume();
  });
}

async function answered(): Promise<number | string> {
  try {
    return (await s.browser.get(s.browser.path('/'))).status;
  } catch (e) {
    return (e as Error).message;
  }
}

test('a response nobody reads closes its connection after 10 seconds without progress, a kept one too, and the slots come back', { timeout: 175_000 }, async () => {
  const operations = [];
  for (let id = 1; id <= 50; id++) operations.push({ key: { id: String(id) }, set: { flag: 'z' } });
  const proposal = await s.agent.call('propose', { table: 'public.big', reason: 'Flag every row.', operations });
  const whole = await s.browser.get(s.browser.path(`/changes/${proposal.change_id}`));
  assert.equal(whole.status, 200);
  assert.ok(whole.text.length > 10_000_000, `the page is large (${whole.text.length})`);
  // Two slots: one general, one kept for the person (design section 19).
  await s.agent.close();
  await s.server.stop();
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port, env: { ...LARGE, CHOPMARK_LIMIT_MAX_HTTP_CONNECTIONS: '2' } });
  s.browser = await Browser.unlocked(s.port, PASSPHRASE);
  // Close the connections the unlocking kept open, so that only the two below hold slots.
  for (const sockets of Object.values(globalAgent.freeSockets)) for (const socket of sockets ?? []) socket.destroy();
  await sleep(1000);
  const path = s.browser.path(`/changes/${proposal.change_id}`);
  const asked = Date.now();
  const general = await stall(path);
  await sleep(500);
  const kept = await stall(path);
  await sleep(2500);
  assert.notEqual(await answered(), 200, 'a third request was served while both slots were held');
  // The deadline is 10 seconds without progress. How long the socket keeps taking bytes
  // after the client stops reading depends on the system (a few seconds on macOS, almost
  // none on Linux), so the general slot comes back some 10 to 20 seconds after the
  // request, never sooner than 10; without a deadline it never does. The lower bound is
  // measured from the request, not from here: the response may have stopped making
  // progress before this line.
  const stalled = Date.now();
  let back: number | string = '';
  while (Date.now() - stalled < 60_000) {
    back = await answered();
    if (back === 200) break;
    await sleep(1000);
  }
  assert.equal(back, 200, 'the general slot never came back while its client did not read');
  assert.ok(Date.now() - asked >= 10_000, `the slot came back before the deadline (${Date.now() - asked} ms after the request)`);
  // The kept one asked half a second later; give it the same time, then read what is left.
  await sleep(15_000);
  const [g, k] = await Promise.all([drain(general), drain(kept)]);
  for (const [name, r] of [['general', g], ['kept', k]] as const) {
    assert.ok(r.length > 1_000_000, `the ${name} connection's page is large (${r.length})`);
    assert.ok(r.closed && r.bytes < r.length, `the ${name} connection was not closed early: ${r.bytes} of ${r.length} bytes, closed ${r.closed}`);
  }
  assert.equal(await answered(), 200, 'the slots came back');
});
