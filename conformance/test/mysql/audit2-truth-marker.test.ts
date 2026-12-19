// Audit M4 (the re-audit), the truth rules: when Chopmark may say "applied", "not applied" or
// "unknown" on MySQL. A marker row is evidence, not proof; the record and the change's rows
// themselves decide, with the marker as a second witness.
//
//   M4-1   a genuine seal, copied from the apply's statement text (here the general log), put in
//          a marker row after the apply's COMMIT was lost and the transaction rolled back: the
//          rows still hold their before values, so recovery may not say "applied";
//   M4-4   the change committed, then the marker table emptied and the mark row copied back (b1),
//          or the one marker row deleted (b4): the rows hold the after values, so recovery may
//          not say "not applied";
//   M4-11  a change proposed before chopmark.applied was marked again: apply refuses it (stale),
//          so no attempt is ever made under a mark recovery cannot use.
//
// Bugs these catch: "applied" taken from a sealed marker alone; "not applied" taken from a
// missing marker alone; an apply under a mark other than the change's.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { sleep, waitFor } from '../helpers/chopmark.ts';
import { generalLogOf, hexText, markers, openTransactions, rowArrays } from './helpers/inspect.ts';
import { PASSPHRASE, restartServe, runInit, startMysqlScenario, statuses, tokenFrom, WRITER, type MysqlScenario } from './helpers/scenario.ts';
import { assertCannotDecide } from './helpers/words.ts';

const SCHEMA = `
CREATE TABLE t (id INT PRIMARY KEY, v VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO t VALUES (1, 'a'), (2, 'b'), (3, 'c'), (4, 'd');
`;
const ROOT_FIRST = `
CREATE USER 'app_rw'@'%' IDENTIFIED BY 'app-rw-password-1';
GRANT SELECT, INSERT, UPDATE, DELETE ON *.* TO 'app_rw'@'%';
`;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({
    schema: SCHEMA,
    rootFirst: ROOT_FIRST,
    tables: ['app.t'],
    viaProxy: true,
    serveEnv: { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200' },
  });
  await s.db.exec('CREATE DATABASE keep');
});

after(async () => {
  await s?.stop();
});

const status = (id: string): Promise<any> => s.agent.call('status', { change_id: id });

async function propose(id: string, v: string): Promise<{ change_id: string; digest: string }> {
  return s.agent.call('propose', { table: 'app.t', reason: 'Change v.', operations: [{ key: { id }, set: { v } }] });
}

/** Approves with the COMMIT held at the proxy; recovery's new connections then go nowhere until reconnect. */
async function approveHeld(changeId: string): Promise<() => void> {
  const nowhere = join(s.mysql.dir, 'nowhere.sock');
  const fired = s.proxy!.arm('COMMIT', 'hold').then((info) => {
    s.proxy!.retarget(nowhere);
    return info;
  });
  assert.equal((await s.browser.decide(changeId, 'approve', PASSPHRASE)).status, 303);
  await fired;
  assert.equal((await status(changeId)).status, 'unknown');
  return () => s.proxy!.retarget(s.mysql.socket);
}

/** Three more recovery rounds, then a little longer. */
async function afterRounds(changeId: string): Promise<any> {
  const start = (await status(changeId)).recovery?.attempts ?? 0;
  await waitFor('three more recovery attempts', async () => {
    const st = await status(changeId);
    return st.status !== 'unknown' || (st.recovery?.attempts ?? 0) >= start + 3 ? st : undefined;
  });
  await sleep(1000);
  return status(changeId);
}

/** The hex literals of a statement, decoded, in order. */
function literals(sql: string): string[] {
  return [...sql.matchAll(/X'([0-9a-f]*)'/gi)].map((m) => Buffer.from(m[1]!, 'hex').toString('utf8'));
}

test('M4-1: a genuine seal copied from the statement text into a marker row after the COMMIT was lost and rolled back: recovery never says applied; the rows hold their before values, so it stays unknown', async () => {
  const proposal = await propose('1', 'attack');
  const reconnect = await approveHeld(proposal.change_id);
  // The seal, as the marker INSERT carried it in its text before COMMIT.
  const insert = (await generalLogOf(s.db, WRITER)).map((e) => e.argument).find((q) => q.startsWith('INSERT INTO `chopmark`.`applied`') && q.includes(proposal.change_id.split('').map((c) => c.charCodeAt(0).toString(16)).join('')));
  assert.ok(insert, 'the marker INSERT is in the general log');
  const [id, digest, , seal] = literals(insert);
  assert.equal(id, proposal.change_id);
  assert.equal(digest, proposal.digest);
  assert.match(seal ?? '', /^[0-9a-f]{64}$/);
  // The COMMIT never reaches the server; MySQL rolls the transaction back.
  s.proxy!.release('drop');
  await waitFor("the apply's transaction to end", async () => ((await openTransactions(s.db, WRITER)).length === 0 ? true : undefined));
  assert.deepEqual(await markers(s.db, proposal.change_id), []);
  // Another account copies the row back, seal and all.
  const other = await s.mysql.connect({ user: 'app_rw', password: 'app-rw-password-1' });
  try {
    await other.exec(`INSERT INTO chopmark.applied (change_id, digest, approver, applied_at, mac) VALUES (${hexText(id!)}, ${hexText(digest!)}, 'forged', UTC_TIMESTAMP(6), ${hexText(seal!)})`);
  } finally {
    await other.end();
  }
  const forged = await s.db.rows(`SELECT * FROM chopmark.applied WHERE change_id = ${hexText(proposal.change_id)}`);
  reconnect();
  const st = await afterRounds(proposal.change_id);
  assert.notEqual(st.status, 'applied', `a copied seal made recovery say applied: ${st.status_reason}`);
  assert.equal(st.status, 'unknown', st.status_reason);
  assert.deepEqual(statuses(st), ['pending', 'approved', 'unknown']);
  assert.match(st.status_reason, /sealed by Chopmark, but the change's rows do not hold the after values saved with its attempt/);
  assert.match(st.status_reason, /A person must look/);
  assert.equal(st.receipt.execution, null, 'no receipt claims a write');
  assert.deepEqual(await rowArrays(s.db, 'app.t'), [['1', 'a'], ['2', 'b'], ['3', 'c'], ['4', 'd']]);
  assert.deepEqual(await s.db.rows(`SELECT * FROM chopmark.applied WHERE change_id = ${hexText(proposal.change_id)}`), forged, 'recovery wrote nothing');
});

/** The change commits while recovery cannot reach the server; then `damage` runs; then recovery may read. */
async function committedThen(id: string, damage: (changeId: string) => Promise<void>): Promise<string> {
  const proposal = await propose(id, 'written');
  const reconnect = await approveHeld(proposal.change_id);
  s.proxy!.release('forward');
  await waitFor('the held COMMIT to commit', async () => (await markers(s.db, proposal.change_id)).length === 1);
  assert.equal(await s.db.value(`SELECT v FROM app.t WHERE id = ${id}`), 'written', 'the change committed');
  await damage(proposal.change_id);
  assert.deepEqual(await markers(s.db, proposal.change_id), []);
  reconnect();
  return proposal.change_id;
}

function assertLooksWritten(st: any): void {
  assert.notEqual(st.status, 'not applied', `the change committed, and Chopmark says not applied: ${st.status_reason}`);
  assert.equal(st.status, 'unknown', st.status_reason);
  assert.deepEqual(statuses(st), ['pending', 'approved', 'unknown']);
  // Sixth round (ruling R3-5, dispute D-4): the whole fix2 sentence was pinned; R3-5 changed it on
  // purpose. The facts it must hold, as truth-rules.test.ts MY-TRUTH-02 now asserts them: after
  // three rounds it cannot decide from the database, the rows hold the after values, the table
  // holds no marker row for it, the replaced advice, and never the old one.
  assertCannotDecide(st.status_reason);
  assert.match(st.status_reason, /rows hold its after values/, st.status_reason);
  assert.match(st.status_reason, /holds no marker row/, st.status_reason);
}

test('M4-4 (b1): the change committed, then chopmark.applied emptied and its mark copied back: recovery never says not applied; the rows hold the after values, so it stays unknown', async () => {
  const changeId = await committedThen('2', async () => {
    await s.db.exec("CREATE TABLE keep.mark AS SELECT * FROM chopmark.applied WHERE change_id LIKE 'mark-%'");
    await s.db.exec('TRUNCATE TABLE chopmark.applied');
    await s.db.exec('INSERT INTO chopmark.applied SELECT * FROM keep.mark');
  });
  assertLooksWritten(await afterRounds(changeId));
  assert.equal(await s.db.value('SELECT v FROM app.t WHERE id = 2'), 'written');
});

test('M4-4 (b4): the change committed, then its one marker row deleted: recovery never says not applied; it stays unknown', async () => {
  const changeId = await committedThen('3', async (id) => {
    await s.db.exec(`DELETE FROM chopmark.applied WHERE change_id = ${hexText(id)}`);
  });
  assertLooksWritten(await afterRounds(changeId));
  assert.equal(await s.db.value('SELECT v FROM app.t WHERE id = 3'), 'written');
});

test('M4-11: a change proposed before chopmark.applied was marked again is refused at apply as stale: nothing written, no marker row', async () => {
  const proposal = await propose('4', 'late');
  await s.agent.close().catch(() => {});
  await s.server.stop();
  // The mark is lost (as an emptying loses it), and init --replace marks the table again.
  await s.db.exec("DELETE FROM chopmark.applied WHERE change_id LIKE 'mark-%'");
  const replaced = await runInit(s.projectDir, { dir: s.dataDir, tables: ['app.t'], port: s.port, url: s.appUrl, args: ['--replace'] });
  assert.equal(replaced.code, 0, replaced.stdout + replaced.stderr);
  s.token = tokenFrom(s.projectDir);
  await restartServe(s);
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const st = await status(proposal.change_id);
  assert.equal(st.status, 'stale', `${st.status}: ${st.status_reason}`);
  assert.deepEqual(statuses(st), ['pending', 'approved', 'stale']);
  assert.match(st.status_reason, /chopmark\.applied was marked again since this change was proposed/);
  assert.match(st.status_reason, /Nothing was written\.$/);
  assert.equal(await s.db.value('SELECT v FROM app.t WHERE id = 4'), 'd');
  assert.deepEqual(await markers(s.db, proposal.change_id), []);
});
