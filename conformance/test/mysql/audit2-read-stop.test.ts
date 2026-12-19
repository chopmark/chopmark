// Audit M4-9, the ruling on how a slow read is stopped: Chopmark ends a read that passes its time
// limit with KILL CONNECTION, not KILL QUERY, and treats the read as failed whatever arrives.
//
// MySQL checks its time limit and KILL only at certain points. Chopmark cannot stop a statement
// MySQL does not stop; what it can do is keep the read's slot of maxConcurrentDatabaseWork until
// MySQL no longer lists the thread, so the agent cannot start more statements than its slots
// (design 22.4; ruling R3-1: "a read slot is counted as in use until the server thread is gone").
//
// Sixth round (ruling R3-1, the narrow read). The first two cases armed the fault proxy on a read
// with a literal in its items (`SELECT 'x' AS kill_probe_4471`), which the narrow read now refuses
// before any connection, so the proxy never fired and the file waited to the runner's 600 s limit.
// They now send a read the narrow shape takes and carry the marker in a WHERE literal (which
// Chopmark may write as text or as hex: A-R3-4); every wait has its own short deadline. The third
// case used an aggregate over a recursive WITH with listed functions, now refused; its statement
// that MySQL does not stop at KILL is now a narrow read: 50 ORed equalities against one stored
// value of 60 MB of characters utf8mb4_0900_ai_ci ignores (each comparison reads the whole value
// inside one row, where MySQL checks neither its time limit nor KILL: measured 3.5 s past KILL by
// T5, ASSUMPTIONS.md "Fifth round"; addendum A3 states this limit). The sentence the agent gets is
// no longer pinned word for word (the builder rewrote it for M5-42); its facts are asserted.
//
// Bugs these catch: KILL QUERY sent (the connection, and with it a statement MySQL would stop
// later, stays); an answer that arrives after the limit given to the agent as rows; the slot given
// back while the server still runs the killed statement; a sentence that says what did not happen.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { sleep, waitFor } from '../helpers/chopmark.ts';
import { generalLogOf, sessionsOf } from './helpers/inspect.ts';
import { carries, carrying, within } from './helpers/narrow.ts';
import { READER, restartServe, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id INT PRIMARY KEY, v VARCHAR(40)) ENGINE=InnoDB;
INSERT INTO t VALUES (1, 'one'), (2, 'secret-late-value');
CREATE TABLE slow (id INT PRIMARY KEY, body LONGTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci) ENGINE=InnoDB;
`;

const LIMIT_MS = 2000;
const SERVE_ENV = { CHOPMARK_LIMIT_READ_TIMEOUT_MS: String(LIMIT_MS), CHOPMARK_LIMIT_MAX_CONCURRENT_DATABASE_WORK: '1' };

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.t', 'app.slow'], viaProxy: true, serveEnv: SERVE_ENV });
  // One row: 60,000,000 characters 'a', then 'x' (root's own session, no binary log). Fix round 4
  // (R4-1) leaves a TEXT column one comparison per read, so the statement MySQL does not stop at KILL
  // is now one near-miss LIKE on this value (about 4 s inside the one row), not 50 equalities.
  await s.db.exec('SET SESSION sql_log_bin = 0');
  await s.db.exec("INSERT INTO app.slow VALUES (1, CONCAT(REPEAT('a', 60000000), 'x'))");
  await s.db.exec('SET SESSION sql_log_bin = 1');
  assert.equal(await s.db.value('SELECT CAST(LENGTH(body) AS CHAR) FROM app.slow WHERE id = 1'), '60000001');
});

after(async () => {
  s?.proxy?.disarm();
  if (s?.proxy?.holding()) s.proxy.release('drop');
  await s?.stop();
});

/** Every KILL statement the reader account sent, as written. */
async function kills(): Promise<string[]> {
  return (await generalLogOf(s.db, READER)).filter((e) => e.command === 'Query' && /^\s*KILL\b/i.test(e.argument)).map((e) => e.argument.trim());
}

/** The reader's threads on the server whose statement reads app.slow, in any state. */
async function slowThreads(): Promise<{ id: string; command: string; info: string | null }[]> {
  return (await sessionsOf(s.db, READER)).filter((x) => /`?slow`?/.test(x.info ?? '') && !/PROCESSLIST/i.test(x.info ?? ''));
}

/** The proxy holds the read, or the test fails at once with the read's own answer if it came back first. */
async function heldOrAnswered(fired: Promise<string>, read: Promise<{ isError: boolean; text: string }>): Promise<void> {
  await within(10_000, 'the proxy to hold the read', Promise.race([fired, read.then((r) => Promise.reject(new Error(`the read came back before the proxy held it: ${r.text.slice(0, 300)}`)))]));
}

/** One slot (maxConcurrentDatabaseWork 1): wait until the slot an earlier read held is free again. */
async function slotFree(): Promise<void> {
  await waitFor('the read slot to be free', async () => !(await s.agent.raw('read', { sql: 'SELECT v FROM t WHERE id = 1' })).isError, 15_000, 100);
}

/** The facts the agent must be told when Chopmark's own deadline passed and its KILL CONNECTION went through. */
function assertKilledSentence(text: string, limitMs: number): void {
  assert.ok(text.startsWith(`The read did not finish within its time limit of ${limitMs} ms (readTimeoutMs).`), text);
  // It says what was done: the read's connection ended with KILL CONNECTION (and not KILL QUERY).
  assert.match(text, /ended the read's connection to MySQL \(KILL CONNECTION\)/, text);
  assert.doesNotMatch(text, /KILL QUERY/, text);
  // And that the slot is held while MySQL still lists the thread (R3-1).
  assert.match(text, /slot (stays in use|is held|is kept) until MySQL (no longer lists the read's thread|has stopped the statement)/, text);
  // Never that the statement has stopped: MySQL may run it on until it checks for a kill.
  assert.doesNotMatch(text, /\b(the statement|it) (has )?stopped\b/i, text);
}

// Fails when: a read past Chopmark's own deadline is ended with KILL QUERY, with no KILL, or the reply claims something else.
test('M4-9: past its deadline a read is ended with KILL CONNECTION (KILL <id>), never KILL QUERY, and the sentence says so', async () => {
  const marker = 'kill_probe_4471';
  const before = new Set((await sessionsOf(s.db, READER)).map((x) => x.id));
  const killsBefore = await kills();
  // The proxy holds the read's statement, so only Chopmark's own deadline can end the read; with
  // `keep`, the server side stays open when Chopmark closes its side (as a thread busy with a long
  // statement does not notice its client leave), so only Chopmark's KILL ends the thread.
  const fired = s.proxy!.arm(carrying(marker), 'keep');
  const read = s.agent.raw('read', { sql: `SELECT id FROM t WHERE v <> '${marker}'` });
  await heldOrAnswered(fired, read);
  const fresh = (await sessionsOf(s.db, READER)).filter((x) => !before.has(x.id));
  assert.equal(fresh.length, 1, `the read's one connection is open on the server: ${JSON.stringify(fresh)}`);
  const answer = await within(LIMIT_MS + 15_000, 'reply to the read', read);
  assert.ok(answer.isError, answer.text.slice(0, 300));
  const sent = (await kills()).slice(killsBefore.length);
  assert.deepEqual(sent, [`KILL ${fresh[0]!.id}`], `the KILL statements sent for this read: ${JSON.stringify(sent)}`);
  assertKilledSentence(answer.text, LIMIT_MS);
  await waitFor('the read\'s connection to be gone from the server', async () => (await sessionsOf(s.db, READER)).every((x) => x.id !== fresh[0]!.id), 5_000);
  s.proxy!.disarm();
  if (s.proxy!.holding()) s.proxy!.release('drop');
});

// Fails when: an answer MySQL gives after the time limit is handed to the agent.
test('M4-9: an answer that comes after the time limit is a failure, whatever it holds; the agent gets no rows', async () => {
  // The proxy holds the statement past the limit, then lets it through before Chopmark's deadline
  // (limit plus 2 s): MySQL answers at once, but after the limit.
  const marker = 'late_probe_5813';
  await slotFree();
  const fired = s.proxy!.arm(carrying(marker), 'pause');
  const started = Date.now();
  const read = s.agent.raw('read', { sql: `SELECT v FROM t WHERE v <> '${marker}'` });
  await heldOrAnswered(fired, read);
  await sleep(Math.max(0, started + LIMIT_MS + 600 - Date.now()));
  s.proxy!.release('forward');
  const answer = await within(LIMIT_MS + 15_000, 'reply to the read', read);
  const took = Date.now() - started;
  assert.ok(took < LIMIT_MS + 2000, `the answer came at ${took} ms, after Chopmark's own deadline: this test needs it before`);
  assert.ok(answer.isError, `the late answer was given to the agent: ${answer.text.slice(0, 300)}`);
  assert.match(answer.text, new RegExp(`^The read did not finish within its time limit of ${LIMIT_MS} ms \\(readTimeoutMs\\): MySQL answered after \\d+ ms\\. Chopmark does not use an answer that comes after the limit\\.$`));
  assert.ok(!answer.text.includes('secret-late-value'), answer.text);
  // The statement did run on the server: the late answer was real, and refused.
  assert.ok((await generalLogOf(s.db, READER)).some((e) => e.command === 'Query' && carries(e.argument, marker)), 'the statement reached the server');
  s.proxy!.disarm();
  // The slot is free again: the next read works.
  assert.deepEqual((await s.agent.call('read', { sql: 'SELECT v FROM app.t WHERE id = 1' })).rows, [['one']]);
});

// Fails when: the slot is given back while MySQL still runs the killed statement, the KILL is not KILL CONNECTION, or the slot never comes back.
test('M4-9: a statement MySQL does not stop at KILL keeps the read\'s slot until the server no longer runs it; then the next read works', async (t) => {
  // A 300 ms limit, so Chopmark's KILL (at the limit plus 2 s) comes well inside the one row's
  // seconds of comparisons; one slot.
  const limit = 300;
  await restartServe(s, { ...SERVE_ENV, CHOPMARK_LIMIT_READ_TIMEOUT_MS: String(limit) });
  const sql = `SELECT id FROM slow WHERE body LIKE '%${'a'.repeat(15)}b%'`;
  const before = await kills();
  const started = Date.now();
  const first = await within(30_000, 'reply to the slow read', s.agent.raw('read', { sql }));
  assert.ok(first.isError, first.text.slice(0, 300));
  // The server still runs it, killed: the thread is listed.
  const running = await slowThreads();
  assert.equal(running.length, 1, `the killed statement is still on the server ${Date.now() - started} ms after the read began (the test needs it to outlive the KILL): ${JSON.stringify(running).slice(0, 400)}; reply: ${first.text}`);
  // While it runs, the agent's one slot is still taken: the next read is refused, and sends nothing.
  const refused = await s.agent.refusal('read', { sql: 'SELECT v FROM app.t WHERE id = 1' });
  assert.equal(refused, 'Chopmark is already doing 1 things in the database for the agent, the most it does at once. Try again when one has finished.');
  assert.equal((await slowThreads()).length, 1, 'the statement was still running when the next read was refused');
  const sent = (await kills()).slice(before.length);
  assert.deepEqual(sent, [`KILL ${running[0]!.id}`]);
  assertKilledSentence(first.text, limit);
  // Once MySQL has stopped it, the slot comes back.
  await waitFor('the killed statement to leave the server', async () => (await slowThreads()).length === 0, 60_000, 100);
  const gone = Date.now() - started;
  const next = await waitFor('the slot to come back', async () => {
    const r = await s.agent.raw('read', { sql: 'SELECT v FROM app.t WHERE id = 1' });
    return r.isError ? undefined : r;
  }, 5_000, 50);
  assert.deepEqual(JSON.parse(next.text).rows, [['one']]);
  t.diagnostic(`the killed statement left the server ${gone} ms after the read began`);
});
