// Twin of ../marker-crash.test.ts on MySQL (engines plan 8.2 (a): "chopmark.applied made
// MyISAM, given a trigger ...; crash by kill -9"), with MY-REC-07. Recovery reads whether a
// change was applied from chopmark.applied, so it must first check that the marker table is
// as init made it: InnoDB, the columns and keys of plan 6.5, no triggers. A table that is not
// can lose a marker while the change it records stays: a MEMORY table is emptied when the
// server restarts after a crash; a MyISAM table keeps rows a rolled-back transaction wrote
// and loses rows on a crash; a trigger can run code. Recovery must not read such a table's
// silence as "not applied": it stays unknown, saying why.
//
// Once the marker table is as init made it again, recovery finds the change's sealed marker row.
// Before ruling R12 of the owner's decisions (21 December 2026; audit M7) that was "applied";
// under R12 a marker row is no proof on MySQL after an unknown COMMIT, so the change is "cannot
// decide", saying what was found (helpers/no-witness.ts).
//
// The changes here commit and their reply is held back; from that moment the proxy sends
// recovery's new connections to a socket where nothing listens, until the test has altered
// the marker table (and, for the crash, killed mysqld with SIGKILL and started it again).
//
// Bugs these catch: recovery that reads chopmark.applied without checking what it is; an
// empty marker table after a crash read as "not applied" for a change that committed; a
// marker table check that knows only Postgres's "unlogged" and not MySQL's storage engines.
//
// Assumptions: A2, A11, A20, A-B3 (ASSUMPTIONS.md; A-B* in this group's fragment).

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { sleep, waitFor } from '../helpers/chopmark.ts';
import { markers } from './helpers/inspect.ts';
import { assertNoWitness, untilSealedFound } from './helpers/no-witness.ts';
import { PASSPHRASE, startMysqlScenario, statuses, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE notes (id INT PRIMARY KEY, label VARCHAR(40) NOT NULL) ENGINE=InnoDB;
INSERT INTO notes VALUES (1, 'label 1'), (2, 'label 2'), (3, 'label 3'), (4, 'label 4');
`;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({
    schema: SCHEMA,
    tables: ['app.notes'],
    viaProxy: true,
    serveEnv: { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200' },
  });
});

after(async () => {
  await s?.stop();
});

async function status(id: string): Promise<any> {
  return s.agent.call('status', { change_id: id });
}

/**
 * Approves a change and holds its COMMIT at the proxy (its outcome is unknown); new
 * connections, recovery's among them, go to a socket where nothing listens from that moment
 * (the cut is made in the same turn of the event loop as the hold, so no recovery round can
 * be connected when the COMMIT goes through); then the COMMIT is let through. The change is
 * committed, and recovery cannot reach the server until reconnect() is called.
 */
async function committedButUnread(id: string): Promise<{ changeId: string; reconnect: () => void }> {
  const proposal = await s.agent.call('propose', { table: 'app.notes', reason: 'Relabel a note.', operations: [{ key: { id }, set: { label: 'changed' } }] });
  const nowhere = join(s.mysql.dir, 'nowhere.sock');
  const fired = s.proxy!.arm('COMMIT', 'hold').then((info) => {
    s.proxy!.retarget(nowhere);
    return info;
  });
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  await fired;
  assert.equal((await status(proposal.change_id)).status, 'unknown');
  s.proxy!.release('forward');
  await waitFor('the held COMMIT to commit', async () => (await markers(s.db, proposal.change_id)).length === 1);
  assert.equal(await s.db.value(`SELECT label FROM app.notes WHERE id = ${id}`), 'changed', 'the change committed');
  assert.equal((await status(proposal.change_id)).status, 'unknown');
  return { changeId: proposal.change_id, reconnect: () => s.proxy!.retarget(s.mysql.socket) };
}

/** Lets recovery run at least three more rounds, then a little longer, and returns the status. */
async function afterRounds(changeId: string): Promise<any> {
  const start = (await status(changeId)).recovery?.attempts ?? 0;
  await waitFor('three more recovery attempts', async () => {
    const st = await status(changeId);
    return st.status !== 'unknown' || (st.recovery?.attempts ?? 0) >= start + 3 ? st : undefined;
  });
  // A few more rounds, so that a recovery that ignores the marker table's state has every chance to decide.
  await sleep(1000);
  return status(changeId);
}

// Ruling R12: before it, the case ended "applied", learned from recovery, once the trigger was gone.
test('recovery (R12): a trigger put on chopmark.applied while a change is unknown keeps it unknown, saying why; without the trigger, recovery finds the sealed marker row and says "cannot decide", never applied', async () => {
  const { changeId, reconnect } = await committedButUnread('1');
  await s.db.exec('CREATE TRIGGER chopmark.audit_marks AFTER INSERT ON chopmark.applied FOR EACH ROW SET @audited = 1');
  reconnect();
  try {
    const st = await afterRounds(changeId);
    assert.equal(st.status, 'unknown', `${st.status}: ${st.status_reason}`);
    assert.match(st.status_reason, /chopmark\.applied has triggers \(audit_marks\)/);
  } finally {
    await s.db.exec('DROP TRIGGER IF EXISTS chopmark.audit_marks');
  }
  await assertNoWitness(s, changeId, await untilSealedFound(s, changeId, 60_000), { table: 'app.notes', keys: ['["1"]'] });
});

// Ruling R12: before it, the case ended "applied", learned from recovery, once the table was InnoDB again.
test('MY-REC-07 (R12): recovery when chopmark.applied was made MyISAM keeps the change unknown, with the reason; made InnoDB again, recovery finds the sealed marker row and says "cannot decide", never applied', async () => {
  const { changeId, reconnect } = await committedButUnread('2');
  await s.db.exec('ALTER TABLE chopmark.applied ENGINE=MyISAM');
  assert.equal(await s.db.value("SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'chopmark' AND TABLE_NAME = 'applied'"), 'MyISAM');
  assert.equal((await markers(s.db, changeId)).length, 1, 'the marker is there to be read');
  reconnect();
  try {
    const st = await afterRounds(changeId);
    assert.equal(st.status, 'unknown', `the marker table is MyISAM, which does not roll back, but Chopmark says ${st.status}: ${st.status_reason}`);
    assert.match(st.status_reason, /chopmark\.applied is stored by MyISAM/);
  } finally {
    await s.db.exec('ALTER TABLE chopmark.applied ENGINE=InnoDB');
  }
  await assertNoWitness(s, changeId, await untilSealedFound(s, changeId, 60_000), { table: 'app.notes', keys: ['["2"]'] });
});

test('recovery after a crash that emptied a MEMORY marker table: the change committed, the marker is gone, and the status stays unknown (never "not applied")', async () => {
  const { changeId, reconnect } = await committedButUnread('3');
  await s.db.exec('ALTER TABLE chopmark.applied ENGINE=MEMORY');
  // The crash: mysqld killed with SIGKILL; the next start runs InnoDB's crash recovery, and a MEMORY table starts empty.
  await s.db.end();
  await s.mysql.crashAndRestart();
  s.db = await s.mysql.root();
  assert.equal(await s.db.value('SELECT label FROM app.notes WHERE id = 3'), 'changed', 'the change survived the crash');
  assert.equal(await s.db.value('SELECT COUNT(*) FROM chopmark.applied'), '0', 'the MEMORY marker table was emptied');
  assert.equal(await s.db.value("SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'chopmark' AND TABLE_NAME = 'applied'"), 'MEMORY');
  reconnect();
  const st = await afterRounds(changeId);
  assert.equal(st.status, 'unknown', `the change committed and survived the crash, but Chopmark says ${st.status}: ${st.status_reason}`);
  assert.match(st.status_reason, /chopmark\.applied is stored by MEMORY/);
  assert.deepEqual(statuses(st), ['pending', 'approved', 'unknown']);
  // The table is left as MEMORY: this is the file's last test. Put back to InnoDB it would be
  // well formed and empty, and nothing outside the database could then tell the marker was lost.
});
