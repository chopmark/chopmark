// Design section 22.4: a read ends when its time is up.
//   - The time limit is set again before every FETCH, so SQL in the read cannot
//     lift it for the statements that follow.
//   - One deadline on Chopmark's own clock covers the whole read. When it passes,
//     or the request is dropped, Chopmark sends Postgres a cancel request for the
//     read's backend and closes the connection.

import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { after, before, test } from 'node:test';
import { Browser, connectAgent, sleep, startServer, waitFor } from './helpers/chopmark.ts';
import { PASSPHRASE, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id integer PRIMARY KEY, v text);
INSERT INTO t VALUES (1, 'one');
`;

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.t'], serveEnv: { CHOPMARK_LIMIT_READ_TIMEOUT_MS: '2000' } });
});

after(async () => {
  await s?.stop();
});

async function restartWith(env: Record<string, string>): Promise<void> {
  await s.agent.close().catch(() => {});
  await s.server.stop();
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port, env });
  s.agent = await connectAgent(s.server.base, s.token);
  s.browser = await Browser.unlocked(s.port, PASSPHRASE);
}

/** The reader's backends that are running a statement, with their pids. */
async function activeReads(): Promise<{ pid: number; query: string }[]> {
  const result = await s.db.query("SELECT pid, query FROM pg_stat_activity WHERE usename = 'chopmark_reader' AND state = 'active'");
  return result.rows.map((r) => ({ pid: Number(r.pid), query: r.query }));
}

/** The read's answer, or 'still waiting' after `ms`. */
async function within(ms: number, read: Promise<{ isError: boolean; text: string }>): Promise<{ isError: boolean; text: string } | 'still waiting'> {
  return Promise.race([read, sleep(ms).then(() => 'still waiting' as const)]);
}

test('read: SQL that lifts its own time limit does not lift it for the next FETCH', async () => {
  // The first FETCH takes 200 rows at once and runs set_config; the next one would sleep a minute.
  const sql =
    "SELECT g, pg_catalog.set_config('statement_timeout', '0', true) AS lifted, pg_catalog.pg_sleep(CASE WHEN g > 200 THEN 60 ELSE 0 END) FROM pg_catalog.generate_series(1, 300) AS g";
  const started = Date.now();
  const answer = await within(15_000, s.agent.raw('read', { sql }));
  assert.notEqual(answer, 'still waiting', 'the read ran past its limit of 2 seconds');
  const result = answer as { isError: boolean; text: string };
  assert.ok(result.isError, result.text.slice(0, 300));
  assert.match(result.text, /statement timeout|time limit/);
  assert.ok(Date.now() - started < 10_000, `the read took ${Date.now() - started} ms`);
  await waitFor('the read to stop in the database', async () => (await activeReads()).length === 0, 5_000);
});

test('read: when the deadline on Chopmark\'s clock passes, the read is refused and the connection closed, although the server never answers', async () => {
  const read = s.agent.raw('read', { sql: 'SELECT pg_catalog.pg_sleep(30)' });
  // Stop the backend's process, as a server that hangs would be: its own timeout cannot fire.
  const backend = await waitFor('the read to start', async () => (await activeReads()).find((r) => r.query.includes('chopmark_read'))?.pid, 5_000);
  process.kill(backend, 'SIGSTOP');
  try {
    const started = Date.now();
    const answer = await within(20_000, read);
    assert.notEqual(answer, 'still waiting', 'Chopmark kept waiting for a server that does not answer');
    const result = answer as { isError: boolean; text: string };
    assert.ok(result.isError, result.text.slice(0, 300));
    assert.match(result.text, /did not finish within its time limit of 2000 ms/);
    assert.match(result.text, /cancelled it/);
    assert.ok(Date.now() - started < 15_000);
  } finally {
    process.kill(backend, 'SIGCONT');
  }
  await waitFor('the stopped read to end in the database', async () => (await activeReads()).length === 0, 10_000);
});

test('read: a read whose request is dropped is cancelled in the database', async () => {
  await restartWith({ CHOPMARK_LIMIT_READ_TIMEOUT_MS: '60000' });
  const body = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'read', arguments: { sql: 'SELECT pg_catalog.pg_sleep(30)' } } });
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
  await waitFor('the read to start', async () => (await activeReads()).find((r) => r.query.includes('chopmark_read')), 5_000);
  // The agent goes away while the read runs.
  req.destroy();
  await waitFor('the dropped read to be cancelled in the database', async () => (await activeReads()).length === 0, 5_000);
  // And the slot is given back: the next read works.
  const next = await s.agent.call('read', { sql: 'SELECT v FROM public.t' });
  assert.deepEqual(next.rows, [['one']]);
});
