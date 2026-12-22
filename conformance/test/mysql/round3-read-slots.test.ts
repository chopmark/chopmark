// Ruling R3-1, "around the statement" (M5-rulings.md; audit M5-41, M5-42, M5-43):
//   - a read slot is counted as in use until the server thread is gone, not for a fixed time;
//     Chopmark looks for its own thread (the reader sees its own) and frees the slot when it is gone;
//   - the reader's connection limit is the read permits plus 2, so the KILL and the health ping
//     always have a connection;
//   - if the KILL could not be sent, the reply does not say that Chopmark ended the connection;
//   - the review page's health check does not report the database as unreachable only because
//     the reader's connections are in use.
//
// A read is kept on the server past its deadline by the fault proxy: `pause` holds the read's
// statement before the server sees it, so the read's server thread stays (idle) until Chopmark's
// KILL ends it (or Chopmark closes the connection); `keep` (added to the proxy in this round) also
// keeps the server side when Chopmark closes its side, as a thread busy with a long statement does,
// so only a KILL ends it.
// (A metadata lock does not do: on 26.10 MAX_EXECUTION_TIME ends a read waiting on one.)
//
//   MY-R3-SLOT-01  init gives the reader MAX_USER_CONNECTIONS = maxConcurrentDatabaseWork + 2 (4 + 2);
//   MY-R3-SLOT-02  a read past its deadline whose server thread lives on (the proxy keeps it, and
//                  holds the KILL) keeps its slot until the thread is gone, then frees it within seconds;
//   MY-R3-SLOT-03  with every permit in use (four reads past their deadline), the health check says
//                  reachable, and the four KILLs are sent and end the four threads;
//   MY-R3-SLOT-04  with the reader's connections used up by others, the KILL cannot be sent: the
//                  reply does not claim it was (M5-42);
//   MY-R3-SLOT-05  with every reader connection in use, the health check does not say unreachable (M5-43).
//
// Assumptions: A-A7, A-E3, A-R3-8 (ASSUMPTIONS.md, "Fifth round").

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { sleep, waitFor } from '../helpers/chopmark.ts';
import { generalLogOf, sessionsOf } from './helpers/inspect.ts';
import type { TextConnection } from './helpers/mysql-server.ts';
import { READER, readConfig, restartServe, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO t VALUES (1, 'one'), (2, 'two');
`;
const READ_MS = 1000;
const PERMITS = 4;
const SERVE_ENV = {
  CHOPMARK_LIMIT_READ_TIMEOUT_MS: String(READ_MS),
  CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '30000',
  CHOPMARK_LIMIT_MAX_CONCURRENT_DATABASE_WORK: String(PERMITS),
  CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '3600000',
};

let s: MysqlScenario;
let readerPassword = '';

before(async () => {
  s = await startMysqlScenario({
    schema: SCHEMA,
    tables: ['app.t'],
    viaProxy: true,
    serveEnv: SERVE_ENV,
  });
  readerPassword = decodeURIComponent(new URL(readConfig(s.dataDir).readerUrl).password);
});

after(async () => {
  if (s?.proxy?.holding()) s.proxy.release('drop');
  await s?.stop();
});

/** A promise that must settle within `ms`, or the test fails naming what it waited for. */
async function within<T>(ms: number, what: string, p: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`no ${what} within ${ms} ms`)), ms)));
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** KILL statements the reader account sent, from `mark` on. */
async function killsSince(mark: number): Promise<string[]> {
  return (await generalLogOf(s.db, READER)).slice(mark).filter((e) => e.command === 'Query' && /^\s*KILL\b/i.test(e.argument)).map((e) => e.argument.trim());
}

async function health(): Promise<{ reachable: boolean }> {
  const r = await s.browser.get(s.browser.path('/health'));
  assert.equal(r.status, 200, r.text.slice(0, 200));
  return JSON.parse(r.text);
}

/** Opens `n` connections as the reader account (as another program with its password could). */
async function holdReaderConnections(n: number): Promise<TextConnection[]> {
  const held: TextConnection[] = [];
  for (let i = 0; i < n; i++) held.push(await s.mysql.connect({ user: READER, password: readerPassword, database: 'app' }));
  return held;
}

// Fails when: init leaves the reader at 16 connections (fix2), so killed statements can pile up past the permits, or gives it fewer than permits + 2.
test('MY-R3-SLOT-01: init gives the reader a connection limit of the read permits plus 2 (4 + 2 = 6)', async () => {
  const limit = await s.db.value(`SELECT CAST(max_user_connections AS CHAR) FROM mysql.user WHERE user = '${READER}' AND host = 'localhost'`);
  assert.equal(limit, String(PERMITS + 2));
});

interface HeldRead {
  reply: Promise<{ isError: boolean; text: string }>;
  /** The reader's server thread of this read (idle: its statement is held at the proxy). */
  thread: string;
  /** The proxy's hold on the statement (its `release()` reaches only the latest hold). */
  held: { server: { destroy(): void } };
}

/**
 * Sends a read whose statement the proxy holds before the server sees it: the read's connection,
 * and so its server thread, stays (idle) until Chopmark's KILL ends it or the test drops it.
 */
async function heldRead(marker: string, mode: 'pause' | 'keep' = 'pause', then?: () => void): Promise<HeldRead> {
  const before = new Set((await sessionsOf(s.db, READER)).map((x) => x.id));
  const hex = Buffer.from(marker, 'utf8').toString('hex');
  const fired = s.proxy!.arm(new RegExp(`${marker}|${hex}`, 'i'), mode).then((info) => {
    const held = (s.proxy as unknown as { held: HeldRead['held'] }).held;
    then?.();
    return { info, held };
  });
  const reply = s.agent.raw('read', { sql: `SELECT id FROM t WHERE v <> '${marker}'` });
  const { held } = await within(10_000, `the proxy to hold the read ${marker}`, fired);
  await sleep(300);
  const fresh = (await sessionsOf(s.db, READER)).filter((x) => !before.has(x.id));
  assert.equal(fresh.length, 1, `one new reader connection for the read: ${JSON.stringify(fresh)}`);
  return { reply, thread: fresh[0]!.id, held };
}

async function threadAlive(id: string): Promise<boolean> {
  return (await sessionsOf(s.db, READER)).some((x) => x.id === id);
}

// Fails when: the slot is given back while MySQL still lists the read's thread (at the reply, when the connection is closed, or after a fixed time).
test('MY-R3-SLOT-02: a read past its deadline whose server thread lives on (its KILL held) keeps its slot until the thread is gone; then the slot is free within seconds', async () => {
  // One permit for this case: the agent's next read must find none while the thread is there.
  await restartServe(s, { ...SERVE_ENV, CHOPMARK_LIMIT_MAX_CONCURRENT_DATABASE_WORK: '1' });
  let read: HeldRead | null = null;
  let holdKills = true;
  let killsHeld = 0;
  try {
    // The proxy holds the read's statement; the server side, and so the read's thread, stays even
    // when Chopmark closes its side (as a thread busy with a long statement would). Every KILL
    // Chopmark sends for it is held too. Eighth round (dispute R-10, M6-rulings Addendum 4): a
    // KILL that got no OK is sent again while the thread is listed (ruling B2), so one hold is
    // not enough; the hold is armed again each time it fires.
    read = await heldRead('slot_probe_31', 'keep', () => {
      void (async () => {
        while (holdKills) {
          await s.proxy!.arm(/^\s*KILL\b/i, 'pause');
          if (holdKills) killsHeld++;
        }
      })();
    });
    const first = await within(READ_MS + 15_000, 'reply to the read', read.reply.catch((e: Error) => assert.fail(`the read failed in the client: ${e.message}; serve printed: ${s.server.output().slice(-1500)}`)));
    assert.ok(first.isError, first.text.slice(0, 200));
    await sleep(1500);
    assert.ok(await threadAlive(read.thread), 'the read\'s thread is still on the server');
    const refused = await s.agent.raw('read', { sql: 'SELECT id FROM t WHERE id = 1' });
    assert.ok(refused.isError, `a second read got the one slot while the first read's thread was still on the server: ${refused.text.slice(0, 200)}`);
    assert.match(refused.text, /already doing 1 things/, refused.text);
    await sleep(3000);
    assert.ok(await threadAlive(read.thread), 'the thread is still there');
    const again = await s.agent.raw('read', { sql: 'SELECT id FROM t WHERE id = 1' });
    assert.ok(again.isError && /already doing 1 things/.test(again.text), `the slot came back while the thread was still on the server: ${again.text.slice(0, 200)}`);
    // The premise held: Chopmark did send a KILL for the thread, the proxy held it, and (B2) it sent another.
    assert.ok(killsHeld >= 1, 'no KILL of Chopmark\'s reached the proxy: the thread lived because nothing tried to end it, not because its KILL was held');
    assert.ok(killsHeld >= 2, `B2: a KILL that got no OK is sent again while the thread is listed; ${killsHeld} KILL reached the proxy in the 4.5 s after the reply`);
    // End the thread: no KILL is held from now on; the latest held one goes through, or the test closes the server side.
    holdKills = false;
    s.proxy!.disarm();
    if (s.proxy!.holding()) s.proxy!.release('forward');
    else read.held.server.destroy();
    await waitFor('the read\'s thread to be gone', async () => {
      if (!(await threadAlive(read!.thread))) return true;
      read!.held.server.destroy();
      return false;
    }, 10_000);
    const gone = Date.now();
    const next = await waitFor('a slot for the next read', async () => {
      const r = await s.agent.raw('read', { sql: 'SELECT id FROM t WHERE id = 1' });
      return r.isError ? undefined : r;
    }, 10_000, 100);
    assert.deepEqual(JSON.parse(next.text).rows, [['1']]);
    assert.ok(Date.now() - gone < 10_000);
  } finally {
    holdKills = false;
    s.proxy!.disarm();
    if (s.proxy!.holding()) s.proxy!.release('forward');
    read?.held.server.destroy();
    await restartServe(s, SERVE_ENV);
  }
});

// Fails when: with every permit in use, the health ping or a KILL finds no reader connection (a limit of permits + 0 or + 1, or KILLs sent at once on new connections), or a KILL is not sent.
test('MY-R3-SLOT-03: with every permit in use (four reads on the server past their deadline), the health check says reachable, and the four KILLs are sent and end the four threads', async () => {
  await sleep(5500); // the health check runs at most every 5 s
  const mark = (await generalLogOf(s.db, READER)).length;
  const reads: HeldRead[] = [];
  try {
    const started = Date.now();
    // Eighth round (dispute R-11): held with `keep`, so that each thread stays on the server when
    // Chopmark closes its side, as a thread busy with a statement does. With `pause` the server
    // side closed with Chopmark's, the threads were gone when Chopmark looked, and it rightly sent
    // no KILL (A-R6-3, A-R6-4): the case then no longer showed that four KILLs find a connection.
    for (const i of [1, 2, 3, 4]) reads.push(await heldRead(`all_permits_${i}`, 'keep'));
    const alive = new Set((await sessionsOf(s.db, READER)).map((x) => x.id));
    assert.ok(reads.every((r) => alive.has(r.thread)), 'the four reads\' threads are on the server, each holding a permit');
    assert.equal((await health()).reachable, true, 'the health check reached the database');
    const answers = await within(30_000, 'replies to the four reads', Promise.all(reads.map((r) => r.reply)));
    for (const a of answers) assert.ok(a.isError, a.text.slice(0, 200));
    await waitFor('the four threads to be gone', async () => {
      const alive = new Set((await sessionsOf(s.db, READER)).map((x) => x.id));
      return reads.every((r) => !alive.has(r.thread));
    }, 15_000);
    assert.ok(Date.now() - started < READ_MS + 2000 + 3000 + 8000, `the threads went ${Date.now() - started} ms after the reads began`);
    const kills = await killsSince(mark);
    for (const r of reads) assert.ok(kills.some((k) => new RegExp(`^KILL\\s+(CONNECTION\\s+)?${r.thread}$`, 'i').test(k)), `a KILL for thread ${r.thread}: ${JSON.stringify(kills)}`);
  } finally {
    for (const r of reads) r.held.server.destroy();
  }
});

// Fails when: the reply says Chopmark ended the read's connection although its KILL could not be sent (M5-42, `let _ = key.kill_connection()`).
test('MY-R3-SLOT-04: when the KILL cannot be sent (the reader\'s connections used up by others), the reply does not say Chopmark ended the connection', async () => {
  const limit = Number(await s.db.value(`SELECT CAST(max_user_connections AS CHAR) FROM mysql.user WHERE user = '${READER}' AND host = 'localhost'`));
  assert.ok(limit > 0, 'the reader has a connection limit');
  const held = await holdReaderConnections(limit - 1);
  const mark = (await generalLogOf(s.db, READER)).length;
  let read: HeldRead | null = null;
  try {
    read = await heldRead('nokill_probe_58', 'keep');
    const answer = await within(60_000, 'reply to the read', read.reply);
    assert.ok(answer.isError, answer.text.slice(0, 300));
    const kills = await killsSince(mark);
    const killed = kills.some((k) => new RegExp(`^KILL\\s+(CONNECTION\\s+)?${read!.thread}$`, 'i').test(k));
    assert.ok(!killed, `the KILL could be sent after all (the test meant to prevent it): ${JSON.stringify(kills)}`);
    assert.doesNotMatch(answer.text, /it ended the read's connection/i, answer.text);
    assert.doesNotMatch(answer.text, /\bChopmark (has )?(ended|killed|closed|stopped|cancelled)\b/i, answer.text);
    assert.doesNotMatch(answer.text, /\(KILL CONNECTION\)/, `the reply names a KILL that was not sent: ${answer.text}`);
  } finally {
    for (const c of held) await c.end();
    read?.held.server.destroy();
    if (read) await waitFor('the read\'s thread to be gone', async () => !(await threadAlive(read!.thread)), 20_000);
  }
});

// Fails when: the health check pings as the reader, so the review page says the database is unreachable while approvals work (M5-43).
test('MY-R3-SLOT-05: with every reader connection in use by others, the review page\'s health check does not say the database is unreachable', async () => {
  const limit = Number(await s.db.value(`SELECT CAST(max_user_connections AS CHAR) FROM mysql.user WHERE user = '${READER}' AND host = 'localhost'`));
  await sleep(5500); // the health check runs at most every 5 s
  const held = await holdReaderConnections(limit);
  try {
    const h = await within(30_000, 'health answer', health());
    assert.notEqual(h.reachable, false, `the page says the database is unreachable: ${JSON.stringify(h)}`);
    const page = await s.browser.get(s.browser.path('/'));
    assert.doesNotMatch(page.text, /is not reachable at/, 'the page\'s banner says the database is not reachable');
  } finally {
    for (const c of held) await c.end();
  }
});
