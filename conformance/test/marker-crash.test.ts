// Design section 18, finding 2, recovery: the review's reproduction, run in
// full. A change commits; the reply to COMMIT is lost; before recovery reads
// the marker, chopmark.applied is made unlogged; then the database server
// crashes and starts again. Postgres empties an unlogged table after a crash
// ("an unlogged table is automatically truncated after a crash or unclean
// shutdown", PostgreSQL 16, CREATE TABLE), so the marker is gone while the
// change it records is still there. Recovery must not read the empty table as
// "not applied": it checks the marker table, under a lock, and stays unknown.
//
// The crash is the throwaway cluster stopped in immediate mode, which Postgres
// treats as a crash (the next start runs crash recovery). Recovery is kept from
// reaching the database until then by the proxy, which sends new connections
// to a port where nothing listens, as a network fault would.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { sleep, waitFor } from './helpers/chopmark.ts';
import { freePort } from './helpers/cluster.ts';
import { PASSPHRASE, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE notes (id integer PRIMARY KEY, label text NOT NULL);
INSERT INTO notes SELECT g, 'label ' || g FROM generate_series(1, 4) g;
CREATE FUNCTION marks_noop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
`;

let s: Scenario;

before(async () => {
  s = await startScenario({
    schema: SCHEMA,
    tables: ['public.notes'],
    viaProxy: true,
    serveEnv: { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200' },
  });
});

after(async () => {
  await s?.db.end().catch(() => {});
  await s?.stop();
});

async function status(id: string): Promise<any> {
  return s.agent.call('status', { change_id: id });
}

/**
 * Approves a change and holds its COMMIT at the proxy (its outcome is unknown, and
 * recovery cannot take the change's lock while the transaction is open); new
 * connections, recovery's among them, go to a port where nothing listens from that
 * moment; then the COMMIT is let through. The change is committed, and recovery
 * cannot reach the database until reconnect() is called.
 *
 * The cut is made in the same turn of the event loop as the hold: the promise's
 * reaction runs before the proxy can accept another connection. Recovery opens a new
 * connection each round, and only once Chopmark has saved the outcome as unknown,
 * which it does after the proxy closed its side; so no round can be connected to the
 * database when the COMMIT goes through. Cut any later, a round that connected in
 * between waits for the change's lock, gets it when the COMMIT ends the transaction,
 * finds the marker and says applied, rightly (fix round 1: the failure seen once in a
 * full run, where the wait for the status and a free port gave a round time to connect).
 */
async function committedButUnread(id: string): Promise<{ changeId: string; reconnect: () => void }> {
  const proposal = await s.agent.call('propose', { table: 'public.notes', reason: 'Relabel a note.', operations: [{ key: { id }, set: { label: 'changed' } }] });
  const nowhere = await freePort();
  const fired = s.proxy!.arm('COMMIT', 'hold').then((info) => {
    s.proxy!.retarget(nowhere);
    return info;
  });
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  await fired;
  assert.equal((await status(proposal.change_id)).status, 'unknown');
  s.proxy!.release('forward');
  await waitFor('the held COMMIT to commit', async () => {
    const r = await s.db.query('SELECT count(*)::text AS n FROM chopmark.applied WHERE change_id = $1', [proposal.change_id]);
    return r.rows[0].n === '1';
  });
  assert.equal((await s.db.query('SELECT label FROM notes WHERE id = $1', [id])).rows[0].label, 'changed', 'the change committed');
  assert.equal((await status(proposal.change_id)).status, 'unknown');
  return { changeId: proposal.change_id, reconnect: () => s.proxy!.retarget(s.cluster.port) };
}

test('recovery: a trigger put on chopmark.applied while a change is unknown keeps it unknown, saying why; without the trigger, recovery finds the marker', async () => {
  const { changeId, reconnect } = await committedButUnread('1');
  await s.db.query('CREATE TRIGGER audit_marks AFTER INSERT ON chopmark.applied FOR EACH ROW EXECUTE FUNCTION public.marks_noop()');
  reconnect();
  try {
    const waiting = await waitFor('three recovery attempts after the trigger', async () => {
      const st = await status(changeId);
      return st.status !== 'unknown' || (st.recovery?.attempts ?? 0) >= 3 ? st : undefined;
    });
    // Let a few more rounds run, so that a recovery that ignores the trigger has every chance to decide.
    await sleep(1000);
    const st = await status(changeId);
    assert.equal(st.status, 'unknown', `${st.status}: ${st.status_reason} (after ${waiting.recovery?.attempts} attempts)`);
    assert.match(st.status_reason, /chopmark\.applied has triggers \(audit_marks\)/);
  } finally {
    await s.db.query('DROP TRIGGER IF EXISTS audit_marks ON chopmark.applied');
  }
  const final = await waitFor('a final status', async () => {
    const st = await status(changeId);
    return st.status === 'unknown' ? undefined : st;
  });
  assert.equal(final.status, 'applied', final.status_reason);
  assert.equal(final.receipt.execution.learned_from, 'recovery');
});

test('recovery after a crash that emptied an unlogged marker table: the change committed, the marker is gone, and the status stays unknown (never "not applied")', async () => {
  const { changeId, reconnect } = await committedButUnread('2');
  await s.db.query('ALTER TABLE chopmark.applied SET UNLOGGED');
  // The crash: no shutdown checkpoint; the next start runs crash recovery.
  await s.db.end().catch(() => {});
  s.cluster.crashAndRestart();
  s.db = await s.cluster.connect('app');
  assert.equal((await s.db.query('SELECT label FROM notes WHERE id = 2')).rows[0].label, 'changed', 'the change survived the crash');
  assert.equal((await s.db.query('SELECT count(*)::text AS n FROM chopmark.applied')).rows[0].n, '0', 'the unlogged marker table was emptied');
  reconnect();
  const after = (await status(changeId)).recovery?.attempts ?? 0;
  await waitFor('three recovery attempts after the restart', async () => {
    const st = await status(changeId);
    return st.status !== 'unknown' || (st.recovery?.attempts ?? 0) >= after + 3 ? st : undefined;
  });
  await sleep(1000);
  const st = await status(changeId);
  assert.equal(st.status, 'unknown', `the change committed and survived the crash, but Chopmark says ${st.status}: ${st.status_reason}`);
  assert.match(st.status_reason, /chopmark\.applied is unlogged/);
});
