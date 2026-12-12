// Promise 4, never twice: a change is applied at most once, whether a person
// approves it twice, two approvals race, or two Chopmark processes each think
// the change is theirs to apply. The table's trigger bumps a version on every
// update, so a second application would show.

import assert from 'node:assert/strict';
import { cpSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Browser, startServer, waitFor } from './helpers/chopmark.ts';
import { freePort } from './helpers/cluster.ts';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE counters (id integer PRIMARY KEY, label text NOT NULL, version integer NOT NULL DEFAULT 0);
CREATE FUNCTION bump() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.version := OLD.version + 1; RETURN NEW; END $$;
CREATE TRIGGER bump_version BEFORE UPDATE ON counters FOR EACH ROW EXECUTE FUNCTION bump();
INSERT INTO counters VALUES (1, 'one', 0), (2, 'two', 0), (3, 'three', 0);
`;

let s: Scenario;

before(async () => {
  s = await startScenario({
    schema: SCHEMA,
    tables: ['public.counters'],
    initArgs: ['--acknowledge-trigger', 'public.counters.bump_version', '--automatic', 'public.counters.version'],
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

test('twice: approving the same change a second time is refused, and it is applied exactly once', async () => {
  const id = await propose('1', 'uno');
  const page = await s.browser.open(id);
  const first = await s.browser.post(s.browser.path(`/changes/${id}/approve`), { csrf: page.csrf, digest: page.digest, passphrase: PASSPHRASE });
  assert.equal(first.status, 303);
  const second = await s.browser.post(s.browser.path(`/changes/${id}/approve`), { csrf: page.csrf, digest: page.digest, passphrase: PASSPHRASE });
  assert.equal(second.status, 409);
  assert.match(second.text, /This change is applied; only a pending change can be approved/);
  const row = (await rowsAsText(s.db, 'counters'))[0]!;
  assert.deepEqual([row.label, row.version], ['uno', '1']);
  assert.equal(await markers(id), 1);
});

test('twice: two approvals of one change sent at the same moment apply it exactly once', async () => {
  const id = await propose('2', 'dos');
  const other = await Browser.unlocked(s.port, PASSPHRASE);
  const [a, b] = await Promise.all([s.browser.open(id), other.open(id)]);
  const results = await Promise.all([
    s.browser.post(s.browser.path(`/changes/${id}/approve`), { csrf: a.csrf, digest: a.digest, passphrase: PASSPHRASE }),
    other.post(other.path(`/changes/${id}/approve`), { csrf: b.csrf, digest: b.digest, passphrase: PASSPHRASE }),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [303, 409]);
  const row = (await rowsAsText(s.db, 'counters'))[1]!;
  assert.deepEqual([row.label, row.version], ['dos', '1']);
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
    const page1 = await s.browser.open(id);
    const page2 = await browser2.open(id);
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
    const row = (await rowsAsText(s.db, 'counters'))[2]!;
    assert.deepEqual([row.label, row.version], ['tres', '1']);
    assert.equal(await markers(id), 1);
  } finally {
    await s.db.query('ROLLBACK').catch(() => {});
    await second.stop();
  }
});
