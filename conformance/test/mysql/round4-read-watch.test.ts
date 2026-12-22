// Rulings R4-5 and B2 (fix round 4, M6-rulings.md): watching a read's server thread, and a cancel
// that is complete.
//
//   R4-5  A watched thread is identified by its connection id together with a fact that differs
//         after a server restart. The control connection never counts itself. A reconnect of the
//         control connection after a restart releases every slot whose thread belonged to the old
//         server. Chopmark never sends KILL for an id it cannot show to be its own session.
//   B2    When the agent's request is dropped while a KILL is awaited, the slot stays in use until
//         the thread is gone, the KILL is still sent, and the control connection's count is not
//         leaked. A KILL whose send failed is sent again while the thread is listed.
//
// The histories are the audit's (M6-33: `engines/A6/R/scripts/q2-reuse.ts`; R6b-4, R6b-5, R6b-6). The
// audit met M6-33's id collision twice in three tries; here it is forced: Chopmark reaches the
// server through the fault proxy, which is pointed at nothing while mysqld restarts, the test then
// uses up connection ids until the next one is the watched thread's, and only then lets Chopmark
// through. A case that cannot build its state fails; it never passes without it.
//
//   MY-R4-WATCH-01  mysqld restarts while a killed read is watched and the control connection comes
//                   back with the watched id: every slot is free within seconds; reads work;
//   MY-R4-WATCH-02  the same with the KILL never sent and the id now held by another session of the
//                   reader's account: that session lives; no KILL names its id;
//   MY-R4-WATCH-03  requests dropped while the KILL is awaited, six in a row: the slot stays in use
//                   while the thread is listed, the KILL is still sent, nothing is leaked;
//   MY-R4-WATCH-04  a KILL that never arrived is sent again while the thread is listed.
//
// Assumptions: A-R3-8, A-R7-14 to A-R7-16 (ASSUMPTIONS.md, "Seventh round").

import assert from 'node:assert/strict';
import { request } from 'node:http';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { sleep, waitFor } from '../helpers/chopmark.ts';
import { generalLogOf, sessionsOf } from './helpers/inspect.ts';
import type { TextConnection } from './helpers/mysql-server.ts';
import { within } from './helpers/narrow.ts';
import { READER, readConfig, restartServe, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id INT PRIMARY KEY, v VARCHAR(40)) ENGINE=InnoDB;
INSERT INTO t VALUES (1, 'one'), (2, 'two');
CREATE TABLE probe (id INT PRIMARY KEY, v VARCHAR(40)) ENGINE=InnoDB;
INSERT INTO probe VALUES (1, 'one'), (2, 'two');
`;
const READ_MS = 1000;
const PERMITS = 4;
const env = (permits: number) => ({
  CHOPMARK_LIMIT_READ_TIMEOUT_MS: String(READ_MS),
  CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '30000',
  CHOPMARK_LIMIT_MAX_CONCURRENT_DATABASE_WORK: String(permits),
  CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '3600000',
});

let s: MysqlScenario;
let readerPassword = '';
let realSocket = '';
let nowhere = '';

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.t', 'app.probe'], viaProxy: true, serveEnv: env(PERMITS) });
  readerPassword = decodeURIComponent(new URL(readConfig(s.dataDir).readerUrl).password);
  realSocket = s.mysql.socket;
  nowhere = join(s.mysql.dir, 'nowhere.sock');
});

after(async () => {
  s?.proxy?.disarm();
  if (s?.proxy?.holding()) s.proxy.release('drop');
  await s?.stop();
});

interface Held {
  /** The reader's server thread of the read (idle: its statement is held at the proxy, the server side kept). */
  thread: string;
  server: { destroy(): void };
}

/** Holds the next read's statement at the proxy with `keep`: its server thread stays until a KILL or the test ends it. */
async function hold(marker: string, send: (sql: string) => void): Promise<Held> {
  const before = new Set((await sessionsOf(s.db, READER)).map((x) => x.id));
  const hex = Buffer.from(marker, 'utf8').toString('hex');
  const fired = s.proxy!.arm(new RegExp(`${marker}|${hex}`, 'i'), 'keep').then(() => (s.proxy as unknown as { held: { server: { destroy(): void } } }).held);
  send(`SELECT id FROM t WHERE v <> '${marker}'`);
  const held = await within(10_000, `the proxy to hold the read ${marker}`, fired);
  await sleep(200);
  const fresh = (await sessionsOf(s.db, READER)).filter((x) => !before.has(x.id));
  assert.equal(fresh.length, 1, `one new reader connection for the read: ${JSON.stringify(fresh)}`);
  return { thread: fresh[0]!.id, server: held.server };
}

/** Uses up connection ids, so that a read's thread id is well above the ids a restarted server starts with. */
async function bumpIds(n: number): Promise<void> {
  for (let i = 0; i < n; i++) await (await s.mysql.root()).end();
}

/** Every KILL is dropped at the proxy with its connection, until stop(): none reaches MySQL. */
function dropEveryKill(): { stop(): void; dropped(): number } {
  let on = true;
  let n = 0;
  void (async () => {
    while (on) {
      await s.proxy!.arm(/^\s*KILL\b/i, 'drop-before');
      if (on) n++;
    }
  })();
  return { stop: () => { on = false; s.proxy!.disarm(); }, dropped: () => n };
}

async function alive(thread: string): Promise<boolean> {
  return (await s.db.rows(`SELECT 1 FROM information_schema.PROCESSLIST WHERE ID = ${thread}`)).length === 1;
}

/** KILL statements of the reader's account in the general log from `mark` on. */
async function kills(mark: number): Promise<string[]> {
  return (await generalLogOf(s.db, READER)).slice(mark).filter((e) => e.command === 'Query' && /^\s*KILL\b/i.test(e.argument)).map((e) => e.argument.trim());
}
const killOf = (thread: string) => new RegExp(`^KILL\\s+(CONNECTION\\s+)?${thread}$`, 'i');

/**
 * Whether `count` reads can hold a slot at the same time: root holds LOCK TABLES probe WRITE, so
 * every read that got a slot waits on that table until its time limit. Returns the answers.
 *
 * Eighth round (dispute R-1): the probe reads a second chosen table, not `t`. Since ruling B3 a
 * read takes its tables' metadata locks before its statement, so a read of `t` held at the proxy
 * holds the shared lock on `t`, and root's LOCK TABLES t WRITE waited for it until Chopmark's KILL
 * ended the thread: the probe then found the thread gone, which is not what it is there to see.
 */
async function readsAtOnce(count: number): Promise<{ isError: boolean; text: string }[]> {
  const holder = await s.mysql.root();
  try {
    await within(15_000, 'LOCK TABLES app.probe WRITE (no held read names that table)', holder.exec('LOCK TABLES app.probe WRITE'));
    return await within(READ_MS + 20_000, `answers to ${count} reads`, Promise.all(Array.from({ length: count }, () => s.agent.raw('read', { sql: 'SELECT id FROM probe WHERE id = 1' }))));
  } finally {
    await holder.exec('UNLOCK TABLES').catch(() => {});
    await holder.end();
  }
}

/** Every permit is free: `PERMITS` reads at once each get a slot, and a read then answers. */
async function assertEverySlotFree(withinMs: number, what: string): Promise<void> {
  const started = Date.now();
  let last = '';
  for (;;) {
    const answers = await readsAtOnce(PERMITS);
    const refused = answers.filter((a) => /already doing/.test(a.text));
    if (refused.length === 0) break;
    last = refused[0]!.text;
    assert.ok(Date.now() - started < withinMs, `${what}: ${refused.length} of ${PERMITS} reads at once found no slot ${Date.now() - started} ms later: ${last.slice(0, 200)}`);
    await sleep(500);
  }
  const one = await within(10_000, 'a read', s.agent.raw('read', { sql: 'SELECT id FROM t WHERE id = 2' }));
  assert.deepEqual(JSON.parse(one.text).rows, [['2']], 'reads work');
}

/** Restarts mysqld as a crash would, with Chopmark kept away, and uses up connection ids so that the next connection gets `next`. */
async function restartSoThatNextIdIs(next: number): Promise<void> {
  s.proxy!.retarget(nowhere);
  await s.db.end();
  await s.mysql.crashAndRestart();
  s.db = await s.mysql.root();
  assert.ok(s.db.id < next, `after the restart the ids are already at ${s.db.id}; the watched thread was ${next}: the state cannot be built`);
  for (let i = 0; i < 2000; i++) {
    const c = await s.mysql.root();
    const id = c.id;
    await c.end();
    if (id === next - 1) return;
    assert.ok(id < next, `a connection got id ${id} past ${next - 1}`);
  }
  assert.fail('the ids did not reach the watched thread\'s');
}

// Fails when: the watch asks "is id X listed" without telling a server start from the next, or counts its own control connection: after the restart the control connection is X, sees itself every 250 ms for ever, and the slot is lost until serve restarts (M6-33, R6b-5).
test('MY-R4-WATCH-01 (M6-33): mysqld restarts while a killed read is watched, and the control connection comes back with the watched thread\'s id: every slot is free within seconds, and reads work', async () => {
  let dropper: { stop(): void; dropped(): number } | null = null;
  let read: Held | null = null;
  try {
    await bumpIds(40);
    let reply: Promise<{ isError: boolean; text: string }> | null = null;
    read = await hold('watch_restart_1', (sql) => (reply = s.agent.raw('read', { sql })));
    // From here on no KILL reaches MySQL (the proxy holds one armed fault at a time, so this comes after the hold).
    dropper = dropEveryKill();
    const answer = await within(READ_MS + 20_000, 'the reply to the read', reply!);
    assert.ok(answer.isError, answer.text.slice(0, 200));
    await sleep(1500);
    assert.ok(await alive(read.thread), 'the read\'s thread is still listed (its KILL never arrived), so Chopmark watches it');
    assert.ok(dropper.dropped() >= 1, 'Chopmark sent a KILL, and the proxy dropped it');
    const watched = Number(read.thread);
    dropper.stop();
    await restartSoThatNextIdIs(watched);
    const mark = (await generalLogOf(s.db, READER)).length;
    // Chopmark may come back now. Its first new reader connection is the watch's control connection.
    s.proxy!.retarget(realSocket);
    // The first connection of the reader's account after the restart, from MySQL's own log. If Chopmark
    // connects at all in the next seconds, that connection has the watched id: the collision is built.
    const first = await waitFor('a Connect of the reader after the restart', async () => (await generalLogOf(s.db, READER)).slice(mark).find((e) => e.command === 'Connect'), 5000, 50).catch(() => undefined);
    if (first) assert.equal(first.thread, String(watched), `the state was not built: after the restart the reader's first connection got id ${first.thread}, not the watched ${watched}`);
    await assertEverySlotFree(8000, 'after the restart');
    // The promise of the reply ("until MySQL no longer lists the read's thread") is kept: nothing of the reader's lingers.
    await waitFor('the control connection to be closed once nothing is watched', async () => (await sessionsOf(s.db, READER)).length === 0, 15_000);
  } finally {
    dropper?.stop();
    s.proxy!.retarget(realSocket);
    read?.server.destroy();
    await restartServe(s, env(PERMITS));
  }
});

// Fails when: after a restart of mysqld the watch sends the KILL it could not send before to whatever session of the reader's account now has that id (R6b-5, history B; M6-33's PLAUSIBLE part), or keeps the slot because that session is listed.
test('MY-R4-WATCH-02 (R4-5): a KILL that could not be sent before mysqld restarted is never sent to the session that has the id afterwards; that session lives, and every slot is free', async () => {
  let read: Held | null = null;
  let mine: TextConnection | null = null;
  const others: TextConnection[] = [];
  try {
    const limit = Number(await s.db.value(`SELECT CAST(max_user_connections AS CHAR) FROM mysql.user WHERE user = '${READER}' AND host = 'localhost'`));
    await bumpIds(40);
    let reply: Promise<{ isError: boolean; text: string }> | null = null;
    read = await hold('watch_restart_2', (sql) => (reply = s.agent.raw('read', { sql })));
    // The reader's other connections are used up, so the control connection cannot be opened: no KILL is sent.
    for (let i = 0; i < limit - 1; i++) others.push(await s.mysql.connect({ user: READER, password: readerPassword, database: 'app' }));
    const mark = (await generalLogOf(s.db, READER)).length;
    const answer = await within(READ_MS + 60_000, 'the reply to the read', reply!);
    assert.ok(answer.isError, answer.text.slice(0, 200));
    assert.ok(!(await kills(mark)).some((k) => killOf(read!.thread).test(k)), 'the KILL was sent after all (the test meant to prevent it)');
    assert.ok(await alive(read.thread), 'the read\'s thread is still listed');
    const watched = Number(read.thread);
    await restartSoThatNextIdIs(watched);
    // Another session of the reader's account takes the id: the most plausible wrong target, since the reader may KILL its own account's threads.
    mine = await s.mysql.connect({ user: READER, password: readerPassword, database: 'app' });
    assert.equal(mine.id, watched, 'the state was not built: the test\'s session did not get the watched id');
    const after = (await generalLogOf(s.db, READER)).length;
    s.proxy!.retarget(realSocket);
    await assertEverySlotFree(8000, 'after the restart');
    await sleep(2000);
    const sent = await kills(after);
    assert.ok(!sent.some((k) => killOf(String(watched)).test(k)), `Chopmark sent a KILL for id ${watched}, which is not its read's session any more: ${JSON.stringify(sent)}`);
    assert.equal(await within(5000, 'an answer on the session that has the id', mine.value('SELECT 1')), '1', 'the session that got the id lives');
  } finally {
    s.proxy!.retarget(realSocket);
    for (const c of others) await c.end();
    await mine?.end();
    read?.server.destroy();
    await restartServe(s, env(PERMITS));
  }
});

/** A read sent as a bare HTTP request, so the test can drop it. */
function rawRead(sql: string): { drop(): void } {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read', arguments: { sql } } });
  const req = request({ host: '127.0.0.1', port: s.port, method: 'POST', path: '/mcp', headers: { authorization: `Bearer ${s.token}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } });
  req.on('response', (res) => res.resume());
  req.on('error', () => {});
  req.end(body);
  return { drop: () => req.destroy() };
}

// Fails when: the cancel is awaited inside the request's own future: a request dropped while the control connection is being made gives the slot back with the thread alive, sends no KILL, and leaves the control connection's count raised for ever (R6b-4).
test('MY-R4-WATCH-03 (B2): requests dropped while the KILL is awaited, six in a row: the slot stays in use while the thread is listed, the KILL is still sent, and afterwards every slot is usable and no connection is left', async () => {
  for (let round = 1; round <= 6; round++) {
    const mark = (await generalLogOf(s.db, READER)).length;
    let request_: { drop(): void } | null = null;
    const read = await hold(`dropped_${round}`, (sql) => (request_ = rawRead(sql)));
    try {
      // The read's own connection sends nothing more (its statement is held), so the next statement
      // through the proxy is the control connection's first: the cancel is then under way. Hold it there.
      const cancelling = s.proxy!.arm(/[\s\S]/, 'pause');
      const first = await within(READ_MS + 15_000, 'the control connection\'s first statement (the cancel under way)', cancelling);
      assert.ok(await alive(read.thread), 'the read\'s thread is listed while its cancel waits');
      request_!.drop();
      await sleep(700);
      // The dropped read still has its slot: of as many reads at once as there are permits, one finds none.
      const answers = await readsAtOnce(PERMITS);
      assert.ok(await alive(read.thread), 'the read\'s thread is still listed');
      assert.ok(
        answers.some((a) => /already doing/.test(a.text)),
        `round ${round}: the dropped request gave its slot back while MySQL still listed the read's thread ${read.thread} (held at the proxy: ${first.slice(0, 60)}): all ${PERMITS} reads at once got a slot`,
      );
      // Let the control connection go on: the KILL must still come, from a task that outlived the request.
      if (s.proxy!.holding()) s.proxy!.release('forward');
      await waitFor(`round ${round}: a KILL for the read's thread ${read.thread} after its request was dropped`, async () => (await kills(mark)).some((k) => killOf(read.thread).test(k)), 15_000);
      await waitFor('the thread to be gone', async () => !(await alive(read.thread)), 10_000);
    } finally {
      s.proxy!.disarm();
      if (s.proxy!.holding()) s.proxy!.release('forward');
      read.server.destroy();
    }
    await assertEverySlotFree(15_000, `round ${round}, once the thread is gone`);
  }
  // Nothing leaked: the control connection is closed when no read is watched.
  await waitFor('no connection of the reader left after six dropped requests', async () => (await sessionsOf(s.db, READER)).length === 0, 20_000);
});

// Fails when: a KILL that did not reach MySQL counts as sent and is never sent again, so the statement runs on to MySQL's own end (R6b-6); or the reply says Chopmark ended the connection.
test('MY-R4-WATCH-04 (B2): a KILL that never arrived is sent again while the thread is listed; the reply does not say the connection was ended', async () => {
  const mark = (await generalLogOf(s.db, READER)).length;
  let reply: Promise<{ isError: boolean; text: string }> | null = null;
  const read = await hold('kill_lost_1', (sql) => (reply = s.agent.raw('read', { sql })));
  try {
    // The first KILL is dropped with its connection before MySQL sees it.
    const lost = s.proxy!.arm(/^\s*KILL\b/i, 'drop-before');
    const answer = await within(READ_MS + 20_000, 'the reply to the read', reply!);
    await within(5000, 'the first KILL at the proxy', lost);
    assert.ok(answer.isError, answer.text.slice(0, 200));
    assert.doesNotMatch(answer.text, /Chopmark ended the read's connection/, `the reply claims an end that did not happen: ${answer.text}`);
    assert.ok(await alive(read.thread), 'the thread is listed: the KILL never arrived');
    await waitFor(`a second KILL for thread ${read.thread}, in MySQL's log, while the thread is listed`, async () => (await kills(mark)).some((k) => killOf(read.thread).test(k)), 15_000);
    await waitFor('the thread to be gone', async () => !(await alive(read.thread)), 10_000);
  } finally {
    s.proxy!.disarm();
    read.server.destroy();
  }
  await assertEverySlotFree(8000, 'after the KILL arrived');
});
