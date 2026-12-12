// Design section 22.8, first correction: apply reads the marker row straight
// after the identity check, before the checks that can end a change as stale or
// not applied. A marker that is there means applied. An error while reading it
// means unknown, not "not applied".

import assert from 'node:assert/strict';
import { cpSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Browser, connectAgent, startServer, waitFor } from './helpers/chopmark.ts';
import { freePort } from './helpers/cluster.ts';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id integer PRIMARY KEY, v text);
INSERT INTO t VALUES (1, 'one'), (2, 'two');
`;
const SERVE_ENV = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200' };

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.t'], serveEnv: SERVE_ENV });
});

after(async () => {
  await s?.stop();
});

async function restart(): Promise<void> {
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port, env: SERVE_ENV });
  s.agent = await connectAgent(s.server.base, s.token);
  s.browser = await Browser.unlocked(s.port, PASSPHRASE);
}

async function stop(): Promise<void> {
  await s.agent.close().catch(() => {});
  await s.server.stop();
}

test('marker first: a change an earlier attempt applied is applied, although the table changed since', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.t', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'uno' } }] });
  // A copy of the data directory while the change waits, as a restored backup would be.
  await stop();
  const copy = join(s.projectDir, 'copy');
  cpSync(s.dataDir, copy, { recursive: true });
  await restart();
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: proposal.change_id })).status, 'applied');
  // The table's shape changes after the change was applied.
  await s.db.query('ALTER TABLE t ADD COLUMN extra text');
  await stop();
  const port = await freePort();
  const other = await startServer({ cwd: s.projectDir, dir: copy, port, env: SERVE_ENV });
  const agent = await connectAgent(other.base, s.token);
  try {
    const browser = await Browser.unlocked(port, PASSPHRASE);
    assert.equal((await browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
    const status = await agent.call('status', { change_id: proposal.change_id });
    assert.equal(status.status, 'applied', JSON.stringify(status));
    assert.equal(status.receipt.execution.learned_from, 'marker from an earlier attempt');
  } finally {
    await agent.close().catch(() => {});
    await other.stop();
    await s.db.query('ALTER TABLE t DROP COLUMN extra');
    await restart();
  }
  assert.equal((await rowsAsText(s.db, 't'))[0]!.v, 'uno');
});

test('marker first: when the marker row cannot be read, the change is unknown, not "not applied", until it can be', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.t', reason: 'Change v.', operations: [{ key: { id: '2' }, set: { v: 'dos' } }] });
  const superuser = await s.cluster.connect('app');
  try {
    await superuser.query('REVOKE SELECT ON chopmark.applied FROM chopmark_writer');
    try {
      assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
      const status = await s.agent.call('status', { change_id: proposal.change_id });
      assert.equal(status.status, 'unknown', JSON.stringify(status));
      assert.match(status.status_reason, /could not read chopmark\.applied/);
    } finally {
      await superuser.query('GRANT SELECT ON chopmark.applied TO chopmark_writer');
    }
    // Recovery can read it now: no marker, so nothing was written.
    const final = await waitFor('recovery', async () => {
      const status = await s.agent.call('status', { change_id: proposal.change_id });
      return status.status === 'unknown' ? undefined : status;
    });
    assert.equal(final.status, 'not applied', JSON.stringify(final));
    assert.equal((await rowsAsText(s.db, 't'))[1]!.v, 'two');
  } finally {
    await superuser.end();
  }
});

test('marker first: with no marker table at all, apply ends not applied (final), not unknown', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.t', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'eins' } }] });
  const superuser = await s.cluster.connect('app');
  try {
    await superuser.query('DROP TABLE chopmark.applied');
  } finally {
    await superuser.end();
  }
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(status.status, 'not applied', JSON.stringify(status));
  assert.equal((await rowsAsText(s.db, 't'))[0]!.v, 'uno');
});
