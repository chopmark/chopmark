// Promise 3, only if unchanged: the write happens only if every column of every
// target row still has the text the reviewer saw, and the table's columns and
// types are as they were. Otherwise apply writes nothing and reports stale.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { waitFor } from './helpers/chopmark.ts';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE accounts (id integer PRIMARY KEY, owner text NOT NULL, balance numeric NOT NULL, note text);
INSERT INTO accounts VALUES (1, 'Ada', 100.00, 'a'), (2, 'Grace', 200.00, 'b'), (3, 'Edsger', 300.00, 'c');
CREATE TABLE shape_added (id integer PRIMARY KEY, v text);
INSERT INTO shape_added VALUES (1, 'x');
CREATE TABLE shape_typed (id integer PRIMARY KEY, v varchar(20));
INSERT INTO shape_typed VALUES (1, 'x');
CREATE TABLE shape_locked (id integer PRIMARY KEY, v text);
INSERT INTO shape_locked VALUES (1, 'x');
`;

let s: Scenario;

before(async () => {
  s = await startScenario({
    schema: SCHEMA,
    tables: ['public.accounts', 'public.shape_added', 'public.shape_typed', 'public.shape_locked'],
    serveEnv: { CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '20000' },
  });
});

after(async () => {
  await s?.stop();
});

async function proposeAndInterfere(table: string, key: string, set: Record<string, string>, interfere: string): Promise<{ id: string; status: any }> {
  const proposal = await s.agent.call('propose', { table, reason: 'A change that will go stale.', operations: [{ key: { id: key }, set }] });
  await s.db.query(interfere);
  const response = await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE);
  assert.equal(response.status, 303);
  return { id: proposal.change_id, status: await s.agent.call('status', { change_id: proposal.change_id }) };
}

async function markerCount(id: string): Promise<number> {
  const result = await s.db.query('SELECT count(*)::text AS n FROM chopmark.applied WHERE change_id = $1', [id]);
  return Number(result.rows[0].n);
}

test('stale: another session changes an asked cell after the preview; apply writes nothing and reports stale', async () => {
  const { id, status } = await proposeAndInterfere('public.accounts', '1', { owner: 'Ada L.' }, "UPDATE accounts SET owner = 'Ada Lovelace' WHERE id = 1");
  assert.equal(status.status, 'stale');
  assert.match(status.status_reason, /column "owner" was "Ada" and is now "Ada Lovelace"/);
  assert.equal((await rowsAsText(s.db, 'accounts'))[0]!.owner, 'Ada Lovelace');
  assert.equal(await markerCount(id), 0);
});

test('stale: another session changes a cell that was not asked; apply writes nothing and reports stale', async () => {
  const beforeRows = await rowsAsText(s.db, 'accounts');
  const { id, status } = await proposeAndInterfere('public.accounts', '2', { owner: 'Grace H.' }, 'UPDATE accounts SET balance = 200.001 WHERE id = 2');
  assert.equal(status.status, 'stale');
  assert.match(status.status_reason, /column "balance" was "200.00" and is now "200.001"/);
  const afterRows = await rowsAsText(s.db, 'accounts');
  assert.equal(afterRows[1]!.owner, beforeRows[1]!.owner);
  assert.equal(afterRows[1]!.balance, '200.001');
  assert.equal(await markerCount(id), 0);
});

test('stale: a change to the same value text written again by another session is not stale (text, not time, decides)', async () => {
  const { status } = await proposeAndInterfere('public.accounts', '3', { note: 'C' }, "UPDATE accounts SET note = 'c' WHERE id = 3");
  assert.equal(status.status, 'applied');
  assert.equal((await rowsAsText(s.db, 'accounts'))[2]!.note, 'C');
});

test('stale: a column added after the preview; apply writes nothing and reports stale', async () => {
  const { id, status } = await proposeAndInterfere('public.shape_added', '1', { v: 'y' }, 'ALTER TABLE shape_added ADD COLUMN extra text');
  assert.equal(status.status, 'stale');
  assert.match(status.status_reason, /column "extra" was added/);
  assert.equal((await rowsAsText(s.db, 'shape_added'))[0]!.v, 'x');
  assert.equal(await markerCount(id), 0);
});

test("stale: a column's type changed after the preview; apply writes nothing and reports stale", async () => {
  const { id, status } = await proposeAndInterfere('public.shape_typed', '1', { v: 'y' }, 'ALTER TABLE shape_typed ALTER COLUMN v TYPE varchar(40)');
  assert.equal(status.status, 'stale');
  assert.match(status.status_reason, /column "v" changed type from character varying\(20\) to character varying\(40\)/);
  assert.equal((await rowsAsText(s.db, 'shape_typed'))[0]!.v, 'x');
  assert.equal(await markerCount(id), 0);
});

test('stale: a row deleted after the preview; apply writes nothing and reports stale', async () => {
  const { id, status } = await proposeAndInterfere('public.accounts', '3', { note: 'gone' }, 'DELETE FROM accounts WHERE id = 3');
  assert.equal(status.status, 'stale');
  assert.match(status.status_reason, /no longer exists/);
  assert.equal(await markerCount(id), 0);
});

test('while an apply runs, the table is locked against ALTER TABLE, so its column check holds until it commits', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.shape_locked', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'y' } }] });
  const watcher = await s.cluster.connect('app');
  const alterer = await s.cluster.connect('app');
  try {
    await s.db.query('BEGIN');
    await s.db.query('SELECT * FROM shape_locked WHERE id = 1 FOR UPDATE');
    // The approve form is in the decision bar's approve mode (design section 26.7).
    const page = await s.browser.open(proposal.change_id, '?decide=approve');
    const approval = s.browser.post(s.browser.path(`/changes/${proposal.change_id}/approve`), { csrf: page.csrf, digest: page.digest, passphrase: PASSPHRASE });
    await waitFor('the apply to wait on the row lock', async () => {
      const r = await watcher.query("SELECT count(*)::text AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND application_name = 'chopmark apply'");
      return r.rows[0].n === '1';
    });
    await alterer.query("SET lock_timeout = '300ms'");
    await assert.rejects(alterer.query('ALTER TABLE shape_locked ADD COLUMN late text'), (error: { code?: string }) => error.code === '55P03');
    await s.db.query('COMMIT');
    assert.equal((await approval).status, 303);
    assert.equal((await s.agent.call('status', { change_id: proposal.change_id })).status, 'applied');
  } finally {
    await s.db.query('ROLLBACK').catch(() => {});
    await watcher.end();
    await alterer.end();
  }
});
