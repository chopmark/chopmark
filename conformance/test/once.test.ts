// Promise 4, never twice: a change is applied at most once, whether a person
// approves it twice, two approvals race, or two Chopmark processes each think
// the change is theirs to apply. A row's xmin names the transaction that last
// wrote it: it must be the one transaction that recorded the change's marker, so
// a second application, in any other transaction, would show. (Until design
// section 21 a trigger counted the updates; a table with one can no longer be
// changed.)

import assert from 'node:assert/strict';
import { cpSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Browser, startServer, waitFor } from './helpers/chopmark.ts';
import { freePort } from './helpers/cluster.ts';
import { PASSPHRASE, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE counters (id integer PRIMARY KEY, label text NOT NULL);
INSERT INTO counters VALUES (1, 'one'), (2, 'two'), (3, 'three');
`;

let s: Scenario;

before(async () => {
  s = await startScenario({
    schema: SCHEMA,
    tables: ['public.counters'],
    serveEnv: { CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '20000' },
  });
});

after(async () => {
  await s?.stop();
});

async function propose(id: string, label: string): Promise<string> {
  const proposal = await s.agent.call('propose', { table: 'public.counters', reason: 'Relabel a counter.', operations: [{ key: { id }, set: { label } }] });
  return proposal.change_id;
}

async function markers(id: string): Promise<number> {
  return Number((await s.db.query('SELECT count(*)::text AS n FROM chopmark.applied WHERE change_id = $1', [id])).rows[0].n);
}

/** The row's label, and whether the last transaction that wrote it is the one that recorded the change's marker. */
async function written(rowId: string, changeId: string): Promise<[string, boolean]> {
  const row = (await s.db.query('SELECT label, xmin::text AS x FROM counters WHERE id = $1', [rowId])).rows[0];
  const marker = await s.db.query('SELECT (xact_id::text::numeric % 4294967296)::text AS x FROM chopmark.applied WHERE change_id = $1', [changeId]);
  return [row.label, marker.rows.length === 1 && marker.rows[0].x === row.x];
}

test('twice: approving the same change a second time is refused, and it is applied exactly once', async () => {
  const id = await propose('1', 'uno');
  // The approve form is in the decision bar's approve mode (design section 26.7).
  const page = await s.browser.open(id, '?decide=approve');
  const first = await s.browser.post(s.browser.path(`/changes/${id}/approve`), { csrf: page.csrf, digest: page.digest, passphrase: PASSPHRASE });
  assert.equal(first.status, 303);
  const second = await s.browser.post(s.browser.path(`/changes/${id}/approve`), { csrf: page.csrf, digest: page.digest, passphrase: PASSPHRASE });
  assert.equal(second.status, 409);
  // The same session's second approval: the page shows the outcome of its own first one, the
  // receipt, and offers no second decision. A decision that arrives after another session's
  // says "Approved elsewhere" (live-states.test.ts, design section 26.12).
  assert.match(second.text, /<h3 id="rcH">Applied\. 1 row written\.<\/h3>/);
  assert.doesNotMatch(second.text, /name="digest"/, 'no second decision is offered');
  assert.deepEqual(await written('1', id), ['uno', true]);
  assert.equal(await markers(id), 1);
  // Fix round 1 (audit E16): the page a second click of the same form gets is the receipt of
  // the first one, the one write: the transaction it names is the marker's, and the live
  // region is told of that one write, never of a second.
  const tx = /<dt>Transaction<\/dt><dd><span class="mono">(\d+)<\/span>/.exec(second.text)?.[1];
  const marker = (await s.db.query('SELECT xact_id::text AS x FROM chopmark.applied WHERE change_id = $1', [id])).rows[0].x;
  assert.equal(tx, marker, 'the receipt names the transaction that wrote the row');
  assert.equal((second.text.match(/<h3 id="rcH">/g) ?? []).length, 1);
  assert.equal(second.text.split(`data-say="Applied. 1 row written in transaction ${marker}."`).length - 1, 1, 'the one write, said once');
  assert.doesNotMatch(second.text, /data-elsewhere/, 'it was this person\'s own decision');
  // A later look at the change says what happened, and moves nothing on by itself.
  const later = await s.browser.open(id);
  assert.match(later.html, /<h3 id="rcH">Applied\. 1 row written\.<\/h3>/);
  assert.doesNotMatch(later.html, /data-fresh="true"/);
});

test('twice: two approvals of one change sent at the same moment apply it exactly once', async () => {
  const id = await propose('2', 'dos');
  const other = await Browser.unlocked(s.port, PASSPHRASE);
  const [a, b] = await Promise.all([s.browser.open(id, '?decide=approve'), other.open(id, '?decide=approve')]);
  const results = await Promise.all([
    s.browser.post(s.browser.path(`/changes/${id}/approve`), { csrf: a.csrf, digest: a.digest, passphrase: PASSPHRASE }),
    other.post(other.path(`/changes/${id}/approve`), { csrf: b.csrf, digest: b.digest, passphrase: PASSPHRASE }),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [303, 409]);
  assert.deepEqual(await written('2', id), ['dos', true]);
  assert.equal(await markers(id), 1);
});

test('twice: two Chopmark processes applying the same change concurrently (copied data directory) apply it exactly once', async () => {
  const id = await propose('3', 'tres');
  // A second process with its own copy of the data directory: both believe the change is pending.
  const copyDir = join(s.projectDir, 'copy-of-chopmark');
  cpSync(s.dataDir, copyDir, { recursive: true });
  const port2 = await freePort();
  const second = await startServer({ cwd: s.projectDir, dir: copyDir, port: port2, env: { CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '20000' } });
  try {
    // Hold the target row so the first apply stops inside its transaction, after it took the change's lock.
    // (pg_stat_activity is read from another session: inside a transaction it would not refresh.)
    const watcher = await s.cluster.connect('app');
    const waiting = async () =>
      Number((await watcher.query("SELECT count(*)::text AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND application_name = 'chopmark apply'")).rows[0].n);
    await s.db.query('BEGIN');
    await s.db.query('SELECT * FROM counters WHERE id = 3 FOR UPDATE');
    const browser2 = await Browser.unlocked(port2, PASSPHRASE);
    const page1 = await s.browser.open(id, '?decide=approve');
    const page2 = await browser2.open(id, '?decide=approve');
    const first = s.browser.post(s.browser.path(`/changes/${id}/approve`), { csrf: page1.csrf, digest: page1.digest, passphrase: PASSPHRASE });
    await waitFor('the first apply to wait on the row lock', async () => (await waiting()) === 1);
    const secondApproval = browser2.post(browser2.path(`/changes/${id}/approve`), { csrf: page2.csrf, digest: page2.digest, passphrase: PASSPHRASE });
    await waitFor('the second apply to wait on the change lock', async () => (await waiting()) === 2);
    await watcher.end();
    await s.db.query('COMMIT');
    const [r1, r2] = await Promise.all([first, secondApproval]);
    assert.equal(r1.status, 303);
    assert.equal(r2.status, 303);
    const one = await s.browser.changeJson(id);
    const two = await browser2.changeJson(id);
    assert.equal(one.status, 'applied');
    assert.equal(two.status, 'applied');
    assert.deepEqual(
      [one.receipt.execution.learned_from, two.receipt.execution.learned_from].sort(),
      ['commit reply', 'marker from an earlier attempt'],
    );
    assert.equal(one.receipt.execution.transaction_id, two.receipt.execution.transaction_id);
    assert.deepEqual(await written('3', id), ['tres', true]);
    assert.equal(await markers(id), 1);
  } finally {
    await s.db.query('ROLLBACK').catch(() => {});
    await second.stop();
  }
});
