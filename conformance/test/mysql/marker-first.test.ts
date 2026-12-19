// Twin of ../marker-first.test.ts on MySQL (engines plan 8.2 (a); plan 6.9, apply: "marker
// row read (present with the digest: applied by an earlier attempt)" before any check that
// can end a change as stale or not applied). A marker that is there means applied, whatever
// the table is like now. A marker with another digest means not applied. An error while
// reading it means unknown, not "not applied". No marker table at all: not applied (final).
//
// Bugs these catch: an apply that checks the table's shape before the marker, and so calls a
// change stale that an earlier attempt applied; a marker of another digest taken as applied;
// a failed marker read taken as "not applied" (an earlier attempt may have committed); a
// missing marker table taken as "unknown" for ever.
//
// Assumptions: A2, A11, A16, A27, A-B3, A-B4 (ASSUMPTIONS.md; A-B* in this group's fragment).

import assert from 'node:assert/strict';
import { cpSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Browser, connectAgent, startServer, waitFor } from '../helpers/chopmark.ts';
import { hexText, markers, rowsAsText } from './helpers/inspect.ts';
import { freePort, PASSPHRASE, startMysqlScenario, statuses, WRITER, type MysqlScenario } from './helpers/scenario.ts';
import { assertNoUnqualifiedWroteNothing } from './helpers/words.ts';

const SCHEMA = `
CREATE TABLE t (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO t VALUES (1, 'one'), (2, 'two'), (3, 'three');
`;
const SERVE_ENV = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200' };

let s: MysqlScenario;
/** The writer's account as SHOW GRANTS names it (A8: the host init was seen as, localhost over the socket). */
const writerAccount = `'${WRITER}'@'localhost'`;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.t'], serveEnv: SERVE_ENV });
});

after(async () => {
  await s?.stop();
});

async function stop(): Promise<void> {
  await s.agent.close().catch(() => {});
  await s.server.stop();
}

async function restart(): Promise<void> {
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port, env: SERVE_ENV });
  s.agent = await connectAgent(s.server.base, s.token);
  s.browser = await Browser.unlocked(s.port, PASSPHRASE);
}

test('marker first: a copy of the data directory with no attempt on record meets the sealed marker another process wrote: unknown, never stale although the table changed since, nothing written', async () => {
  // Design 28 after audit M2 (DW-6): a marker row is proof of "applied" only with this install's
  // own record of an attempt saved before COMMIT; a copy made while the change was pending has
  // none, so it may say neither applied nor not applied.
  const proposal = await s.agent.call('propose', { table: 'app.t', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'uno' } }] });
  // A copy of the data directory while the change waits, as a restored backup would be.
  await stop();
  const copy = join(s.projectDir, 'copy');
  cpSync(s.dataDir, copy, { recursive: true });
  await restart();
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: proposal.change_id })).status, 'applied');
  // The table's shape changes after the change was applied.
  await s.db.exec('ALTER TABLE app.t ADD COLUMN extra VARCHAR(10)');
  await stop();
  const port = await freePort();
  const other = await startServer({ cwd: s.projectDir, dir: copy, port, env: SERVE_ENV });
  const agent = await connectAgent(other.base, s.token);
  try {
    const browser = await Browser.unlocked(port, PASSPHRASE);
    const before = await s.db.rows(`SELECT * FROM chopmark.applied WHERE change_id = ${hexText(proposal.change_id)}`);
    assert.equal(before.length, 1);
    assert.equal((await browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
    const status = await agent.call('status', { change_id: proposal.change_id });
    assert.equal(status.status, 'unknown', JSON.stringify(status));
    assert.deepEqual(statuses(status), ['pending', 'approved', 'unknown']);
    assert.match(status.status_reason, /carries Chopmark's seal, but this record shows no attempt to apply it/);
    // Eighth round (dispute W-6; ruling R4-8, PD-4): beside a sealed marker row that Chopmark's
    // own apply committed, the sentence may not say "Chopmark wrote nothing" (the same state read
    // from disk is MY-R4-WORDS-02). That this apply wrote nothing is proved below from the table
    // (the marker row as it was, no receipt, the rows) and no longer from the sentence.
    assertNoUnqualifiedWroteNothing(status.status_reason);
    assert.doesNotMatch(status.status_reason, /Nothing was written/, status.status_reason);
    assert.match(status.status_reason, /left that row|did not (change|touch) that row|wrote nothing (now|this time|in this check)/, `the reason says the marker row was left as it is: ${status.status_reason}`);
    assert.equal(status.receipt.execution, null, 'no receipt claims a write');
    assert.deepEqual(await s.db.rows(`SELECT * FROM chopmark.applied WHERE change_id = ${hexText(proposal.change_id)}`), before, 'the marker is left as it was');
  } finally {
    await agent.close().catch(() => {});
    await other.stop();
    await s.db.exec('ALTER TABLE app.t DROP COLUMN extra');
    await restart();
  }
  assert.deepEqual(await rowsAsText(s.db, 'app.t'), [
    { id: '1', v: 'uno' },
    { id: '2', v: 'two' },
    { id: '3', v: 'three' },
  ]);
});

test('marker first (MySQL): a marker row for the change with another digest means not applied; nothing is written and the marker is left as it was', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.t', reason: 'Change v.', operations: [{ key: { id: '3' }, set: { v: 'drei' } }] });
  const other = 'f'.repeat(64);
  await s.db.exec(`INSERT INTO chopmark.applied (change_id, digest, approver, applied_at) VALUES (${hexText(proposal.change_id)}, ${hexText(other)}, 'someone else', '2026-01-01 00:00:00.000000')`);
  try {
    assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
    const status = await s.agent.call('status', { change_id: proposal.change_id });
    assert.equal(status.status, 'not applied', JSON.stringify(status));
    assert.match(status.status_reason, /chopmark\.applied holds a different record for this change id/);
    assert.equal((await rowsAsText(s.db, 'app.t'))[2]!.v, 'three');
    assert.deepEqual(await markers(s.db, proposal.change_id), [
      { change_id: proposal.change_id, digest: other, approver: 'someone else', applied_at: '2026-01-01 00:00:00.000000' },
    ]);
  } finally {
    await s.db.exec(`DELETE FROM chopmark.applied WHERE change_id = ${hexText(proposal.change_id)}`);
  }
});

test('marker first: when the marker row cannot be read, the change is unknown, not "not applied", until it can be', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.t', reason: 'Change v.', operations: [{ key: { id: '2' }, set: { v: 'dos' } }] });
  await s.db.exec(`REVOKE SELECT ON chopmark.applied FROM ${writerAccount}`);
  try {
    assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
    const status = await s.agent.call('status', { change_id: proposal.change_id });
    assert.equal(status.status, 'unknown', JSON.stringify(status));
    assert.match(status.status_reason, /could not read chopmark\.applied/);
  } finally {
    await s.db.exec(`GRANT SELECT ON chopmark.applied TO ${writerAccount}`);
  }
  // Recovery can read it now: no marker, so nothing was written.
  const final = await waitFor('recovery', async () => {
    const status = await s.agent.call('status', { change_id: proposal.change_id });
    return status.status === 'unknown' ? undefined : status;
  });
  assert.equal(final.status, 'not applied', JSON.stringify(final));
  assert.deepEqual(statuses(final), ['pending', 'approved', 'unknown', 'not applied']);
  assert.equal((await rowsAsText(s.db, 'app.t'))[1]!.v, 'two');
  assert.deepEqual(await markers(s.db, proposal.change_id), []);
});

test('marker first: with no marker table at all, apply ends not applied (final), not unknown', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.t', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'eins' } }] });
  await s.db.exec('DROP TABLE chopmark.applied');
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(status.status, 'not applied', JSON.stringify(status));
  assert.deepEqual(statuses(status), ['pending', 'approved', 'not applied']);
  assert.match(status.status_reason, /chopmark\.applied/);
  assert.equal((await rowsAsText(s.db, 'app.t'))[0]!.v, 'uno');
});
