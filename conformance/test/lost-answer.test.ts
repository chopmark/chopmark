// Promise 4, never a guess: after a lost reply the status is "unknown" until
// Chopmark is certain, then "applied" or "not applied"; never "failed".
//
// The faults are injected from outside: every connection Chopmark makes goes
// through a TCP proxy (test/helpers/proxy.ts) that reads the Postgres wire
// protocol's message frames and cuts the connection at a chosen message.
// Chopmark's code has no test hook.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { connectAgent, sleep, startServer, waitFor } from './helpers/chopmark.ts';
import { PASSPHRASE, startScenario, type Scenario, unwrapped } from './helpers/scenario.ts';

// A row's xmin names the transaction that last wrote it. "version" below is 0 while
// that is still the transaction that inserted the rows, and 1 when it is the one
// that recorded the change's marker: written once, by the apply that committed.
// (Until design section 21 a trigger counted the updates; a table with one can no
// longer be changed.)
const SCHEMA = `
CREATE TABLE counters (id integer PRIMARY KEY, label text NOT NULL);
INSERT INTO counters SELECT g, 'label ' || g FROM generate_series(1, 8) g;
`;

let s: Scenario;
/** The transaction that inserted every row. */
let inserted: string;
const SERVE_ENV = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200', CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '60000' };

before(async () => {
  s = await startScenario({
    schema: SCHEMA,
    tables: ['public.counters'],
    viaProxy: true,
    serveEnv: SERVE_ENV,
  });
  const writers = (await s.db.query('SELECT DISTINCT xmin::text AS x FROM counters')).rows;
  assert.equal(writers.length, 1, 'one transaction inserted every row');
  inserted = writers[0].x;
});

after(async () => {
  await s?.stop();
});

async function propose(id: string, label: string): Promise<string> {
  const proposal = await s.agent.call('propose', { table: 'public.counters', reason: 'Relabel a counter.', operations: [{ key: { id }, set: { label } }] });
  return proposal.change_id;
}

/** The row's label, and which transaction last wrote it: "0" the one that inserted it, "1" the one that recorded a marker, "other" any other. */
async function row(id: number): Promise<{ label: string; version: string }> {
  const r = (await s.db.query('SELECT label, xmin::text AS x FROM counters WHERE id = $1', [id])).rows[0];
  const markers = (await s.db.query('SELECT (xact_id::text::numeric % 4294967296)::text AS x FROM chopmark.applied')).rows.map((m: { x: string }) => m.x);
  const version = r.x === inserted ? '0' : markers.includes(r.x) ? '1' : 'other';
  return { label: r.label, version };
}

async function markers(changeId: string): Promise<{ xact_id: string; applied_at: string }[]> {
  return (await s.db.query('SELECT xact_id::text AS xact_id, applied_at::text AS applied_at FROM chopmark.applied WHERE change_id = $1', [changeId])).rows;
}

async function finalStatus(changeId: string): Promise<any> {
  return waitFor('a final status', async () => {
    const status = await s.agent.call('status', { change_id: changeId });
    return status.status === 'unknown' || status.status === 'approved' ? undefined : status;
  });
}

const statuses = (status: { history: { status: string }[] }) => status.history.map((h) => h.status);

test('lost answer (a): the connection drops just before COMMIT reaches the server; the status is unknown until recovery, then not applied, and the row is unchanged', async () => {
  const id = await propose('1', 'changed');
  const fired = s.proxy!.arm('COMMIT', 'drop-before');
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  assert.match(await fired, /dropped before forwarding COMMIT/);
  const status = await finalStatus(id);
  assert.equal(status.status, 'not applied');
  assert.deepEqual(statuses(status), ['pending', 'approved', 'unknown', 'not applied']);
  assert.match(status.status_reason, /recovery took the change lock and found no marker row/);
  assert.deepEqual(await row(1), { label: 'label 1', version: '0' });
  assert.equal((await markers(id)).length, 0);
});

test('lost answer (b): the server commits and the reply is lost; the status is unknown until recovery, then applied, and the row changed once', async () => {
  const id = await propose('2', 'changed');
  const fired = s.proxy!.arm('COMMIT', 'drop-after');
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  assert.match(await fired, /dropped the reply to COMMIT/);
  const status = await finalStatus(id);
  assert.equal(status.status, 'applied');
  assert.deepEqual(statuses(status), ['pending', 'approved', 'unknown', 'applied']);
  assert.deepEqual(await row(2), { label: 'changed', version: '1' });
  const marker = await markers(id);
  assert.equal(marker.length, 1);
  assert.equal(status.receipt.execution.learned_from, 'recovery');
  assert.equal(status.receipt.execution.transaction_id, marker[0]!.xact_id);
  assert.equal(status.receipt.execution.row_digests.length, 1);
});

async function holdOpen(rowId: string): Promise<string> {
  const id = await propose(rowId, 'changed');
  const fired = s.proxy!.arm('COMMIT', 'hold');
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  assert.match(await fired, /holding COMMIT/);
  // Recovery runs again and again, but cannot take the change lock while the original transaction is open.
  const status = await waitFor('three recovery attempts', async () => {
    const st = await s.agent.call('status', { change_id: id });
    return st.recovery && st.recovery.attempts >= 3 ? st : undefined;
  });
  assert.equal(status.status, 'unknown');
  assert.equal(status.recovery.last_result, 'unknown');
  assert.match(status.status_reason, /lock is held/);
  const open = await s.db.query("SELECT state FROM pg_stat_activity WHERE application_name = 'chopmark apply' AND datname = 'app'");
  assert.deepEqual(open.rows.map((r: { state: string }) => r.state), ['idle in transaction']);
  await sleep(500);
  assert.equal((await s.agent.call('status', { change_id: id })).status, 'unknown');
  return id;
}

test('lost answer (c): recovery starts while the original transaction is still open; the status stays unknown until the test lets it commit, then applied', async () => {
  const id = await holdOpen('3');
  assert.deepEqual(await row(3), { label: 'label 3', version: '0' });
  s.proxy!.release('forward');
  const status = await finalStatus(id);
  assert.equal(status.status, 'applied');
  assert.deepEqual(statuses(status), ['pending', 'approved', 'unknown', 'applied']);
  assert.deepEqual(await row(3), { label: 'changed', version: '1' });
  assert.equal((await markers(id)).length, 1);
});

test('lost answer (d): recovery starts while the original transaction is still open; the status stays unknown until the test ends it without COMMIT, then not applied', async () => {
  const id = await holdOpen('4');
  s.proxy!.release('drop');
  const status = await finalStatus(id);
  assert.equal(status.status, 'not applied');
  assert.deepEqual(statuses(status), ['pending', 'approved', 'unknown', 'not applied']);
  assert.deepEqual(await row(4), { label: 'label 4', version: '0' });
  assert.equal((await markers(id)).length, 0);
});

test('lost connection before COMMIT is sent: the transaction cannot have committed, so the status is not applied at once and the row is unchanged', async () => {
  const id = await propose('5', 'changed');
  const fired = s.proxy!.arm('SET CONSTRAINTS ALL IMMEDIATE', 'drop-before');
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  await fired;
  const status = await s.agent.call('status', { change_id: id });
  assert.equal(status.status, 'not applied');
  assert.deepEqual(statuses(status), ['pending', 'approved', 'not applied']);
  assert.match(status.status_reason, /lost before COMMIT was sent/);
  assert.deepEqual(await row(5), { label: 'label 5', version: '0' });
  assert.equal((await markers(id)).length, 0);
});

test('after the faults, the proxy passes traffic again and a change applies normally', async () => {
  const id = await propose('6', 'changed');
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: id });
  assert.equal(status.status, 'applied');
  assert.deepEqual(statuses(status), ['pending', 'approved', 'applied']);
  assert.deepEqual(await row(6), { label: 'changed', version: '1' });
});

test('crash while applying: Chopmark is killed inside the apply transaction; after a restart the status is unknown until recovery can take the lock, then not applied', async () => {
  const id = await propose('7', 'changed');
  const watcher = await s.cluster.connect('app');
  try {
    // Hold the target row so the apply stops inside its transaction, holding the change lock.
    await s.db.query('BEGIN');
    await s.db.query('SELECT * FROM counters WHERE id = 7 FOR UPDATE');
    // The approve form is in the decision bar's approve mode (design section 26.7).
    const page = await s.browser.open(id, '?decide=approve');
    const approval = s.browser.post(s.browser.path(`/changes/${id}/approve`), { csrf: page.csrf, digest: page.digest, passphrase: PASSPHRASE }).catch(() => null);
    await waitFor('the apply to wait on the row lock', async () => {
      const r = await watcher.query("SELECT count(*)::text AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND application_name = 'chopmark apply'");
      return r.rows[0].n === '1';
    });
    await s.server.kill();
    await approval;
    // Start again on the same data directory.
    await s.agent.close().catch(() => {});
    s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port, env: SERVE_ENV });
    s.agent = await connectAgent(s.server.base, s.token);
    assert.match(unwrapped(s.server.output()), /\nChanges 1 change was being applied when Chopmark last stopped; its outcome is unknown until recovery finishes\.\n/);
    const waiting = await waitFor('two recovery attempts', async () => {
      const st = await s.agent.call('status', { change_id: id });
      return st.recovery && st.recovery.attempts >= 2 ? st : undefined;
    });
    assert.equal(waiting.status, 'unknown');
    assert.match(waiting.status_reason, /lock is held/);
    // Let the killed process's transaction run on: it finds its client gone and ends without committing.
    await s.db.query('ROLLBACK');
    const status = await finalStatus(id);
    assert.equal(status.status, 'not applied');
    assert.deepEqual(statuses(status), ['pending', 'approved', 'unknown', 'not applied']);
    assert.deepEqual(await row(7), { label: 'label 7', version: '0' });
    assert.equal((await markers(id)).length, 0);
  } finally {
    await s.db.query('ROLLBACK').catch(() => {});
    await watcher.end();
  }
});
