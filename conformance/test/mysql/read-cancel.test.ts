// Twin of ../read-cancel.test.ts on MySQL (engines plan 8.2 (a)), with MY-READ-06 and MY-READ-07.
// A read ends when its time is up: the statement carries Chopmark's MAX_EXECUTION_TIME hint, and on
// Chopmark's own clock, when the deadline passes or the request is dropped, Chopmark ends the
// read's connection from its control connection (KILL CONNECTION), and only gives the permit back
// once MySQL no longer lists the thread (plan 6.6, steps 3 and 5; ruling R3-1).
//
// Sixth round (ruling R3-1, the narrow read). The slow read was a cross join of
// information_schema, and the deadline case armed the fault proxy on `SELECT 'x' AS ...`; the
// narrow read refuses both before any connection, so the proxy never fired and the file waited
// to the runner's 600 s limit. Now:
//   - the agent's own MAX_EXECUTION_TIME hint is a comment, which the narrow read refuses before
//     any connection (A-R3-1); the property (the agent cannot lift its limit) is asserted as that
//     refusal, with a positive anchor, and as Chopmark's own hint in the statement it sends, never
//     above the limit;
//   - the deadline case carries its marker in a WHERE literal (text or hex: A-R3-4);
//   - the dropped request uses the proxy's `keep` fault: the read's server thread stays when
//     Chopmark's side closes, so only a KILL ends it, and its going proves the cancel;
//   - the slow read of MY-READ-06 is a narrow read that MySQL stops between rows: 50 ORed
//     equalities over 40 rows that each hold 2 MB of characters utf8mb4_0900_ai_ci ignores (each
//     comparison reads the whole value; about 8 s for the table, 0.2 s a row).
// Every wait has its own deadline.
//
// Bugs these catch: a read that runs on in the server after Chopmark gave up on it (MySQL does
// not notice a closed client while a statement runs, so only KILL stops it); a hint of the
// agent's that lifts the limit; a read that waits for a server that never answers; a permit
// kept after a dropped request; a Database page that waits on the catalogs for ever.
//
// Assumptions: A2, A31, A32, A33 (ASSUMPTIONS.md); A-E1, A-E3 (E-assumptions); A-R3-1, A-R3-4.

import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { after, before, test } from 'node:test';
import { sleep, waitFor } from '../helpers/chopmark.ts';
import { generalLogOf, sessionsOf } from './helpers/inspect.ts';
import { carries, carrying, refusedBeforeAnyConnection, statementsOf, within } from './helpers/narrow.ts';
import { READER, restartServe, startMysqlScenario, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO t VALUES (1, 'one');
CREATE TABLE slow (id INT PRIMARY KEY, body LONGTEXT) ENGINE=InnoDB;
`;

/** A narrow read that runs for seconds on this server, stopped by MySQL between rows. */
// Fix round 4 (R4-1): a TEXT column takes one comparison per read, so the slow read is one near-miss
// LIKE over 40 rows of 2,000,000 characters 'a' (about 0.1 s a row), not 50 equalities a row.
const SLOW = `SELECT COUNT(*) AS n FROM slow WHERE body LIKE '%${'a'.repeat(15)}b%'`;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.t', 'app.slow'], viaProxy: true, serveEnv: { CHOPMARK_LIMIT_READ_TIMEOUT_MS: '2000' } });
  await s.db.exec('SET SESSION sql_log_bin = 0');
  for (let i = 1; i <= 40; i++) await s.db.exec(`INSERT INTO app.slow VALUES (${i}, CONCAT(REPEAT('a', 2000000), 'x'))`);
  await s.db.exec('SET SESSION sql_log_bin = 1');
});

after(async () => {
  s?.proxy?.disarm();
  if (s?.proxy?.holding()) s.proxy.release('drop');
  await s?.stop();
});

/** The reader's sessions now running a statement on app.slow. */
async function runningSlow(): Promise<{ id: string; info: string | null }[]> {
  return (await sessionsOf(s.db, READER)).filter((x) => x.command === 'Query' && /`?slow`?/.test(x.info ?? '') && !/PROCESSLIST/i.test(x.info ?? ''));
}

/** The KILL statements the reader's connections sent, with the connection id each names. */
async function kills(): Promise<string[]> {
  return (await generalLogOf(s.db, READER))
    .filter((e) => e.command === 'Query' && /^KILL\s+(QUERY\s+|CONNECTION\s+)?\d+\s*$/i.test(e.argument))
    .map((e) => /(\d+)\s*$/.exec(e.argument)![1]!);
}

/** The read's answer, or 'still waiting' after `ms`. */
async function settled(ms: number, read: Promise<{ isError: boolean; text: string }>): Promise<{ isError: boolean; text: string } | 'still waiting'> {
  return Promise.race([read, sleep(ms).then(() => 'still waiting' as const)]);
}

// Fails when: a hint of the agent's reaches the server (it could lift the limit), or Chopmark's statement carries no limit of its own, or one above readTimeoutMs.
test('read: SQL that tries to lift its own time limit (a MAX_EXECUTION_TIME hint of its own) is refused before any connection; Chopmark\'s own hint holds the limit', async () => {
  const anchor = (token: string) => `SELECT id FROM t WHERE v = '${token}'`;
  for (const sql of [
    'SELECT /*+ MAX_EXECUTION_TIME(600000) */ id FROM t',
    'SELECT id FROM t WHERE id = 1 /*+ MAX_EXECUTION_TIME(600000) */',
    'SELECT /*!80000 /*+ MAX_EXECUTION_TIME(600000) */ */ id FROM t',
    'SELECT /*+ SET_VAR(max_execution_time = 600000) */ id FROM t',
  ]) {
    await refusedBeforeAnyConnection(s, sql, anchor);
  }
  // The statement Chopmark writes for an accepted read carries one hint of its own: the time left, at most the limit.
  const mark = (await generalLogOf(s.db, READER)).length;
  const token = 'hint_probe_6620';
  assert.deepEqual((await s.agent.call('read', { sql: `SELECT id FROM t WHERE v <> '${token}'` })).rows, [['1']]);
  const sent = statementsOf((await generalLogOf(s.db, READER)).slice(mark)).filter((e) => carries(e.argument, token));
  assert.equal(sent.length, 1, JSON.stringify(sent));
  const hints = [...sent[0]!.argument.matchAll(/MAX_EXECUTION_TIME\s*\(\s*(\d+)\s*\)/gi)].map((m) => Number(m[1]));
  assert.equal(hints.length, 1, `one MAX_EXECUTION_TIME hint: ${sent[0]!.argument}`);
  assert.ok(hints[0]! >= 1 && hints[0]! <= 2000, `the hint holds the time left, at most readTimeoutMs (2000): ${sent[0]!.argument}`);
});

// Fails when: Chopmark waits for a server that never answers, keeps the connection, or the reply claims a KILL that was not sent.
test('read: when the deadline on Chopmark\'s clock passes, the read is refused and the connection closed, although the server never answers', async (t) => {
  const marker = 'deadline_probe_7731';
  const before = new Set((await sessionsOf(s.db, READER)).map((x) => x.id));
  const killsBefore = (await kills()).length;
  // The proxy holds the read's statement: the server never sees it, so its own limit cannot fire.
  const fired = s.proxy!.arm(carrying(marker), 'pause');
  const read = s.agent.raw('read', { sql: `SELECT id FROM t WHERE v <> '${marker}'` });
  await within(10_000, 'the proxy to hold the read', fired);
  const held = (await sessionsOf(s.db, READER)).filter((x) => !before.has(x.id)).map((x) => x.id);
  assert.equal(held.length, 1, 'the read\'s connection is open on the server');
  const started = Date.now();
  const answer = await settled(20_000, read);
  assert.notEqual(answer, 'still waiting', 'Chopmark kept waiting for a server that does not answer');
  const result = answer as { isError: boolean; text: string };
  assert.ok(result.isError, result.text.slice(0, 300));
  assert.match(result.text, /^The read did not finish within its time limit of 2000 ms \(readTimeoutMs\)\./);
  assert.ok(Date.now() - started < 15_000);
  // The connection is closed (the server side goes with it), and the statement never reached the server.
  await waitFor('the read\'s connection to close', async () => (await sessionsOf(s.db, READER)).every((x) => !held.includes(x.id)), 10_000);
  assert.deepEqual(s.proxy!.statements.filter((x) => carries(x.text, marker)), []);
  // What the reply says about the KILL is what was done: it claims that its KILL ended the
  // connection only when a KILL for it was sent; otherwise it says what Chopmark saw (here the
  // proxy closes the server side with Chopmark's, so the thread is gone before any KILL lands,
  // and a KILL sent then is answered "unknown thread").
  const killed = (await kills()).slice(killsBefore).filter((id) => held.includes(id));
  if (/ended the read's connection to MySQL \(KILL CONNECTION\)/.test(result.text)) assert.ok(killed.length > 0, `the reply claims a KILL that was not sent: ${result.text}`);
  else assert.match(result.text, /already ended|could not send the KILL|did not confirm/, result.text);
  t.diagnostic(`KILL statements sent for the connection held: ${JSON.stringify(killed)}; reply: ${result.text}`);
  if (s.proxy!.holding()) s.proxy!.release('drop');
});

// Fails when: a read whose MCP request is dropped is not cancelled in the database (its thread stays), or its permit is kept.
test('read: a read whose request is dropped is cancelled in the database', async () => {
  // MY-READ-07.
  await restartServe(s, { CHOPMARK_LIMIT_READ_TIMEOUT_MS: '60000', CHOPMARK_LIMIT_MAX_CONCURRENT_DATABASE_WORK: '1' });
  const marker = 'dropped_marker_3390';
  const before = new Set((await sessionsOf(s.db, READER)).map((x) => x.id));
  const killsBefore = (await kills()).length;
  // `keep`: the statement is held, and the server side stays open when Chopmark closes its side,
  // as a thread busy with a long statement does; only a KILL ends it.
  const fired = s.proxy!.arm(carrying(marker), 'keep');
  const body = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'read', arguments: { sql: `SELECT id FROM t WHERE v <> '${marker}'` } } });
  const req = httpRequest({
    host: '127.0.0.1',
    port: s.port,
    method: 'POST',
    path: '/mcp',
    setHost: false,
    headers: {
      Host: `localhost:${s.port}`,
      Authorization: `Bearer ${s.token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2025-06-18',
    },
  });
  req.on('error', () => {});
  req.write(body);
  req.end();
  try {
    await within(10_000, 'the proxy to hold the read', fired);
    await sleep(300);
    const fresh = (await sessionsOf(s.db, READER)).filter((x) => !before.has(x.id));
    assert.equal(fresh.length, 1, `one new reader connection for the read: ${JSON.stringify(fresh)}`);
    const thread = fresh[0]!.id;
    // The agent goes away while the read waits.
    req.destroy();
    await waitFor('the dropped read to be cancelled in the database', async () => (await sessionsOf(s.db, READER)).every((x) => x.id !== thread), 8_000);
    // It was ended by a KILL naming its connection (with `keep`, nothing else ends the thread).
    assert.equal((await kills()).slice(killsBefore).filter((id) => id === thread).length, 1, `one KILL of connection ${thread}: ${JSON.stringify(await kills())}`);
    // And the slot is given back: the next read works, with one slot in all.
    const next = await waitFor('the slot to come back', async () => {
      const r = await s.agent.raw('read', { sql: 'SELECT v FROM app.t WHERE id = 1' });
      return r.isError ? undefined : r;
    }, 5_000, 100);
    assert.deepEqual(JSON.parse(next.text).rows, [['one']]);
  } finally {
    req.destroy();
    s.proxy!.disarm();
    if (s.proxy!.holding()) s.proxy!.release('drop');
  }
});

// Fails when: a slow read is not refused at readTimeoutMs (plus the grace), its statement runs on in the server, or the slot is not given back.
test('MY-READ-06: a slow read is refused at readTimeoutMs plus the grace; the owner sees its statement ended in the server; the next read gets the slot', async (t) => {
  await restartServe(s, { CHOPMARK_LIMIT_READ_TIMEOUT_MS: '2000', CHOPMARK_LIMIT_MAX_CONCURRENT_DATABASE_WORK: '1' });
  const started = Date.now();
  const reading = s.agent.raw('read', { sql: SLOW });
  // The statement runs on the server (so its leaving the process list below means it was stopped).
  const statement = await waitFor('the slow read to run on the server', async () => (await runningSlow())[0], 1_800, 20);
  const answer = await settled(20_000, reading);
  const took = Date.now() - started;
  assert.notEqual(answer, 'still waiting');
  const result = answer as { isError: boolean; text: string };
  assert.ok(result.isError, `the slow read finished inside its limit (the test needs it to run longer): ${result.text.slice(0, 300)}`);
  assert.match(result.text, /did not finish within its time limit of 2000 ms|maximum statement execution time exceeded/);
  assert.ok(took >= 1900 && took < 2000 + 8000, `the read took ${took} ms`);
  await waitFor('the slow read to end in the database', async () => (await runningSlow()).length === 0, 3_000);
  // Who ended it: the server's MAX_EXECUTION_TIME (its own message comes back), or Chopmark's
  // deadline, which then sent a KILL naming the statement's connection (FACT-22, dispute D13).
  // Sixth round: after the server's own end, fix3 may still end the connection with one KILL
  // while it watches for the thread to go (ruling R3-1: the slot is held until the thread is
  // gone); fix2 sent none. So: exactly one KILL when Chopmark's deadline ended it, at most one
  // when the server did.
  const byServer = /maximum statement execution time exceeded/.test(result.text);
  const killsOfIt = (await kills()).filter((id) => id === statement.id).length;
  if (byServer) assert.ok(killsOfIt <= 1, `the server ended it, and ${killsOfIt} KILLs of connection ${statement.id} followed: ${JSON.stringify(await kills())}`);
  else assert.equal(killsOfIt, 1, `Chopmark ended it, with one KILL of connection ${statement.id}: ${JSON.stringify(await kills())}`);
  t.diagnostic(`the slow read ended after ${took} ms, by ${byServer ? 'the server (3024)' : 'Chopmark\'s KILL'}`);
  const next = await waitFor('the slot to come back', async () => {
    const r = await s.agent.raw('read', { sql: 'SELECT v FROM app.t WHERE id = 1' });
    return r.isError ? undefined : r;
  }, 5_000, 100);
  assert.deepEqual(JSON.parse(next.text).rows, [['one']]);
});

// Unchanged by the sixth round (the Database page's catalog read runs as the writer).
test('the Database page gives up on a catalog read after 5 seconds and has it cancelled in the database (fix round 1, audit A10)', async () => {
  // A fresh serve, so the page's read is not one it kept from before.
  await restartServe(s, {});
  // The page's catalog reads run as the writer (plan 6.3, decision 2); the proxy holds the first.
  const fired = s.proxy!.arm(/information_schema/i, 'pause');
  const started = Date.now();
  const asked = s.browser.get(s.browser.path('/database'));
  await within(10_000, 'the proxy to hold the page\'s catalog read', fired);
  const held = (await sessionsOf(s.db, WRITER)).map((x) => x.id);
  assert.ok(held.length >= 1);
  const page = await asked;
  assert.equal(page.status, 200);
  assert.match(page.text, /the catalogs did not answer within 5 seconds\./);
  assert.ok(Date.now() - started >= 4_500, `the page waited ${Date.now() - started} ms`);
  // The connection it gave up on does not stay open on the server.
  await waitFor('the given-up catalog read\'s connection to close', async () => (await sessionsOf(s.db, WRITER)).every((x) => !held.includes(x.id)), 5_000, 50);
});
