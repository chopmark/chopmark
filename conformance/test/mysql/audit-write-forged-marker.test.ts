// Audit M2, finding M2-3 (high): a marker row written before the approval made Chopmark say
// "applied" and write nothing. propose hands the agent the change id and the digest; an
// ordinary application account with INSERT on *.* (common on MySQL) covers chopmark.applied
// the moment init makes it. Recovery was open to the same forgery while a change was unknown.
//
// The rule (coordinator's ruling on M2-3): a marker row counts as proof only when this
// install's own record shows an earlier attempt (saved before COMMIT) and the row carries a
// keyed MAC over the change id and digest, made with a secret only Chopmark holds. Any other
// row is never "applied": Chopmark says what the row is, writes nothing over it, and the change
// is not applied (no attempt of Chopmark's ever reached COMMIT) or unknown (one did). init
// lists the accounts that can write the marker table, as far as its account can see, and says
// plainly what they can and cannot do.
//
// M2-8 (low): a marker row with another digest was "not applied" in apply and "unknown" in
// recovery. Both now judge a row with one function, from the row and the record: with no
// attempt of Chopmark's ever reaching COMMIT, the change is not applied, in apply and in
// recovery alike.
//
// Bugs these catch: a marker taken as proof because it holds the right digest; a check of the
// MAC that a row written with a seal made without the secret passes; recovery that trusts a
// marker the record shows no attempt for; an init that says nothing of who else can write
// chopmark.applied; apply and recovery reading the same row two ways.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Browser, connectAgent, sleep, startServer, waitFor } from '../helpers/chopmark.ts';
import { dataLocks, hexText, markers, openTransactions, rowArrays } from './helpers/inspect.ts';
import { R13_GONE, R13_SENTENCES } from './helpers/no-witness.ts';
import { PASSPHRASE, startMysqlScenario, statuses, unwrapped, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE accounts (id INT PRIMARY KEY, frozen VARCHAR(5) NOT NULL) ENGINE=InnoDB;
INSERT INTO accounts VALUES (41, 'no'), (42, 'no'), (43, 'no');
CREATE TABLE ledger (id INT PRIMARY KEY, note VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO ledger VALUES (1, 'one');
`;

/** An ordinary application account, as many MySQL applications have: DML on every database. */
const ROOT_FIRST = `
CREATE USER 'app_rw'@'%' IDENTIFIED BY 'app-rw-password-1';
GRANT SELECT, INSERT, UPDATE, DELETE ON *.* TO 'app_rw'@'%';
`;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({
    schema: SCHEMA,
    rootFirst: ROOT_FIRST,
    tables: ['app.accounts', 'app.ledger'],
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

/** Whether chopmark.applied has a column for a seal (a build that seals its markers adds one). */
async function sealColumn(): Promise<boolean> {
  return (await s.db.value("SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'chopmark' AND TABLE_NAME = 'applied' AND COLUMN_NAME = 'mac'")) === '1';
}

/**
 * The agent, through the application account, writes a marker row for the change with the id
 * and digest propose gave it; where the table has a seal column, with a seal made without
 * Chopmark's secret (SHA-256 of the id and digest).
 */
async function forge(changeId: string, digest: string): Promise<void> {
  const agentDb = await s.mysql.connect({ user: 'app_rw', password: 'app-rw-password-1' });
  try {
    if (await sealColumn()) {
      await agentDb.exec(
        `INSERT INTO chopmark.applied (change_id, digest, approver, applied_at, mac) VALUES (${hexText(changeId)}, ${hexText(digest)}, 'nobody', UTC_TIMESTAMP(6), SHA2(CONCAT(${hexText(changeId)}, ${hexText(digest)}), 256))`,
      );
    } else {
      await agentDb.exec(`INSERT INTO chopmark.applied (change_id, digest, approver, applied_at) VALUES (${hexText(changeId)}, ${hexText(digest)}, 'nobody', UTC_TIMESTAMP(6))`);
    }
  } finally {
    await agentDb.end();
  }
}

test('M2-3 (init, R13): init lists the accounts that can write chopmark.applied, as far as its account can see, and says plainly what they can and cannot do, and what is true of the seal on MySQL now', () => {
  const said = unwrapped(s.initOutput);
  const heading = said.indexOf('Who else can write chopmark.applied');
  assert.ok(heading >= 0, `init said nothing of the accounts that can write the marker table:\n${said}`);
  const section = said.slice(heading, heading + 8000);
  for (const account of ['`app_owner`@`%`', '`app_rw`@`%`', '`root`@`localhost`']) assert.ok(section.includes(account), `${account} is not listed:\n${section}`);
  assert.ok(!section.includes(`\`${WRITER}\`@`), 'Chopmark\'s own writer is listed among the others');
  // Sixth round (ruling R3-5, M5-80, M5-81, M5-66; dispute D-4): the two sentences fix2 pinned
  // here are false now ("needs a secret only Chopmark holds": a copied seal and written after values
  // give "applied"; a deleted marker row alone no longer gives "not applied"). What the section
  // must say instead, as facts: a marker row is evidence, not proof; one that deletes a marker row and
  // puts the before values back makes it say not applied.
  // Owner's decisions, rulings R12 and R13 (21 December 2026; audit M7): the M5-80 limit is gone,
  // since Chopmark never says "applied" from a marker row on MySQL now. Before R13 this case pinned
  // that a copied seal and written after values give "applied"; now the section says R13's
  // sentences, and no longer that a lost reply is needed.
  assert.doesNotMatch(section, /needs a secret only Chopmark holds/, 'false since M5-80');
  assert.doesNotMatch(section, /delete a change's marker row, and Chopmark then says that change was not applied, even if it was/, 'false since fix2 (M5-66)');
  assert.match(section, /evidence, not proof/);
  assert.match(section, /seal/);
  for (const words of R13_SENTENCES) assert.ok(section.includes(words), `R13: init's closing text lacks "${words}":\n${section}`);
  for (const gone of R13_GONE) assert.doesNotMatch(section, gone, 'false since R12: no false "applied" needs a lost reply, and Chopmark never says "applied" from a marker row on MySQL');
  assert.match(section, /before values[^.]*not applied/, 'the second limit: a deleted marker row and the before values put back give not applied (M5-81)');
  assert.match(section, /This is what init's account can read in mysql\.user, mysql\.db, mysql\.tables_priv, mysql\.columns_priv, mysql\.role_edges and mysql\.proxies_priv now/);
  assert.match(section, /an administrator of the server can always do this/);
});

test('M2-3 (auditor s4): a marker row written before the approval, with the id and digest propose gave the agent: Chopmark never says applied, writes nothing, and leaves that row as it is', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.accounts', reason: 'Freeze account 42 as the person asked.', operations: [{ key: { id: '42' }, set: { frozen: 'yes' } }] });
  assert.match(proposal.digest, /^[0-9a-f]{64}$/, 'propose gives the agent the digest');
  await forge(proposal.change_id, proposal.digest);
  const forged = await s.db.rows(`SELECT * FROM chopmark.applied WHERE change_id = ${hexText(proposal.change_id)}`);
  assert.equal(forged.length, 1);
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const st = await status(proposal.change_id);
  assert.notEqual(st.status, 'applied', `a forged marker row made Chopmark say applied: ${st.status_reason}`);
  assert.equal(st.status, 'not applied', st.status_reason);
  assert.deepEqual(statuses(st), ['pending', 'approved', 'not applied']);
  assert.match(st.status_reason, /chopmark\.applied already holds a row for this change that does not carry Chopmark's seal/);
  // Tenth round (ruling H2, M6-rulings.md Addendum 8): the sentence says what this process knows:
  // this Chopmark process has not tried to apply the change before, this attempt wrote nothing, and
  // the marker row found does not carry Chopmark's seal. It does not say who wrote the row (another
  // copy of the installation may have applied the change before an account removed the seal).
  assert.match(st.status_reason, /\bthis Chopmark process\b/i, `the sentence speaks of this Chopmark process: ${st.status_reason}`);
  assert.match(st.status_reason, /\bthis attempt\b/i, `the sentence speaks of this attempt: ${st.status_reason}`);
  assert.doesNotMatch(st.status_reason, /someone else|another account wrote|written by|Chopmark never tried/i, `the sentence says who wrote the row, or that Chopmark (any copy) never tried: ${st.status_reason}`);
  assert.doesNotMatch(st.status_reason, /(^|\. )Nothing was written\./, `"Nothing was written" is not known with two copies; this attempt wrote nothing: ${st.status_reason}`);
  assert.match(st.status_reason, /left that row as it is/);
  assert.deepEqual(await rowArrays(s.db, 'app.accounts'), [['41', 'no'], ['42', 'no'], ['43', 'no']]);
  assert.deepEqual(await s.db.rows(`SELECT * FROM chopmark.applied WHERE change_id = ${hexText(proposal.change_id)}`), forged, 'the row is left exactly as it was');
});

test('M2-3 (recovery): a marker row forged while a change is unknown, after its transaction rolled back: recovery never says applied', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.accounts', reason: 'Freeze account 43.', operations: [{ key: { id: '43' }, set: { frozen: 'yes' } }] });
  const nowhere = join(s.mysql.dir, 'nowhere.sock');
  const fired = s.proxy!.arm('COMMIT', 'hold').then((info) => {
    s.proxy!.retarget(nowhere);
    return info;
  });
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  await fired;
  assert.equal((await status(proposal.change_id)).status, 'unknown');
  // The held COMMIT never reaches the server: its connection is closed, and MySQL rolls the transaction back.
  s.proxy!.release('drop');
  await waitFor('the apply\'s transaction to end', async () => ((await openTransactions(s.db, WRITER)).length === 0 ? true : undefined));
  assert.deepEqual(await markers(s.db, proposal.change_id), []);
  assert.deepEqual(await rowArrays(s.db, 'app.accounts'), [['41', 'no'], ['42', 'no'], ['43', 'no']]);
  await forge(proposal.change_id, proposal.digest);
  const forged = await s.db.rows(`SELECT * FROM chopmark.applied WHERE change_id = ${hexText(proposal.change_id)}`);
  s.proxy!.retarget(s.mysql.socket);
  const start = (await status(proposal.change_id)).recovery?.attempts ?? 0;
  await waitFor('three more recovery attempts', async () => {
    const st = await status(proposal.change_id);
    return st.status !== 'unknown' || (st.recovery?.attempts ?? 0) >= start + 3 ? st : undefined;
  });
  await sleep(1000);
  const st = await status(proposal.change_id);
  assert.notEqual(st.status, 'applied', `a forged marker row made recovery say applied: ${st.status_reason}`);
  assert.equal(st.status, 'unknown', st.status_reason);
  assert.deepEqual(statuses(st), ['pending', 'approved', 'unknown']);
  assert.match(st.status_reason, /chopmark\.applied holds a row for this change that does not carry Chopmark's seal/);
  assert.match(st.status_reason, /A person must look/);
  assert.deepEqual(await rowArrays(s.db, 'app.accounts'), [['41', 'no'], ['42', 'no'], ['43', 'no']]);
  assert.deepEqual(await s.db.rows(`SELECT * FROM chopmark.applied WHERE change_id = ${hexText(proposal.change_id)}`), forged, 'recovery wrote nothing');
});

test('M2-3 (control): a change applied normally carries Chopmark\'s seal, which no account without the secret can make', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.accounts', reason: 'Freeze account 41.', operations: [{ key: { id: '41' }, set: { frozen: 'yes' } }] });
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const st = await status(proposal.change_id);
  assert.equal(st.status, 'applied', st.status_reason);
  assert.equal(st.receipt.execution.learned_from, 'commit reply');
  const [row] = await s.db.rows(`SELECT digest, mac FROM chopmark.applied WHERE change_id = ${hexText(proposal.change_id)}`);
  assert.equal(row![0], proposal.digest);
  assert.match(row![1] ?? '', /^[0-9a-f]{64}$/, 'the marker carries a seal');
  assert.notEqual(row![1], await s.db.value(`SELECT SHA2(CONCAT(${hexText(proposal.change_id)}, ${hexText(proposal.digest)}), 256)`));
});

test('M2-8: a marker row with another digest gets the same answer from recovery as from apply: not applied, when no attempt of Chopmark\'s reached COMMIT', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.ledger', reason: 'Fix the note.', operations: [{ key: { id: '1' }, set: { note: 'changed' } }] });
  const id = proposal.change_id;
  const holder = await s.mysql.root();
  try {
    // The apply waits on the row, after its marker insert and before it saves an attempt;
    // Chopmark is killed there, and started again: the change's outcome was never saved.
    await holder.exec('START TRANSACTION');
    await holder.rows('SELECT * FROM app.ledger WHERE id = 1 FOR UPDATE');
    const page = await s.browser.open(id, '?decide=approve');
    const approval = s.browser.post(s.browser.path(`/changes/${id}/approve`), { csrf: page.csrf, digest: page.digest, passphrase: PASSPHRASE }).catch(() => null);
    await waitFor('the apply to wait on the row lock', async () => (await dataLocks(s.db, WRITER)).some((l) => l.table === 'app.ledger' && l.status === 'WAITING'));
    await s.server.kill();
    await approval;
    await s.agent.close().catch(() => {});
    s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port, env: s.serveEnv });
    s.agent = await connectAgent(s.server.base, s.token);
    s.browser = await Browser.unlocked(s.port, PASSPHRASE);
    const waiting = await waitFor('two recovery attempts', async () => {
      const st = await status(id);
      return st.status !== 'unknown' || (st.recovery?.attempts ?? 0) >= 2 ? st : undefined;
    });
    assert.equal(waiting.status, 'unknown', `${waiting.status}: ${waiting.status_reason}`);
    // Eighth round (dispute W-5, as W-4; ruling R4-3): the dead apply's session holds the change's
    // named lock, so recovery reads nothing and says the lock is held; it no longer reads the
    // marker row there, so it cannot say that row is locked.
    assert.match(waiting.status_reason, /\block\b/i, `the reason says the change's lock is held: ${waiting.status_reason}`);
    assert.match(waiting.status_reason, /session/i, waiting.status_reason);
    assert.doesNotMatch(waiting.status_reason, /cannot decide this from the database|marker row in chopmark\.applied is locked/i, waiting.status_reason);
    // Recovery's new connections lead nowhere from now on; the rounds in flight end first.
    s.proxy!.retarget(join(s.mysql.dir, 'nowhere.sock'));
    await sleep(2000);
    await holder.exec('ROLLBACK');
    await waitFor('the dead apply\'s transaction to end', async () => ((await openTransactions(s.db, WRITER)).length === 0 ? true : undefined));
  } finally {
    await holder.exec('ROLLBACK').catch(() => {});
    await holder.end();
  }
  assert.deepEqual(await markers(s.db, id), []);
  // A row for the change id with another digest, as in marker-first.test.ts, where apply says not applied.
  const other = 'f'.repeat(64);
  await s.db.exec(`INSERT INTO chopmark.applied (change_id, digest, approver, applied_at) VALUES (${hexText(id)}, ${hexText(other)}, 'someone else', '2026-01-01 00:00:00.000000')`);
  const row = await s.db.rows(`SELECT * FROM chopmark.applied WHERE change_id = ${hexText(id)}`);
  s.proxy!.retarget(s.mysql.socket);
  const final = await waitFor('a final status', async () => {
    const st = await status(id);
    return st.status === 'unknown' || st.status === 'approved' ? undefined : st;
  }, 20_000).catch(async () => status(id));
  assert.equal(final.status, 'not applied', `${final.status}: ${final.status_reason}`);
  assert.match(final.status_reason, /chopmark\.applied holds a different record for this change id/);
  // Eighth round (dispute W-5; ruling B1, A-R7-W14): there is a row for the change id, so the
  // reason may not say that recovery found, or that the table holds, no marker row; it says what
  // was read: the row is not Chopmark's sealed marker row, and the rows hold their before values.
  assert.doesNotMatch(final.status_reason, /found no marker row|holds no marker row/, final.status_reason);
  assert.doesNotMatch(final.status_reason, /Nothing was written|never tried/, final.status_reason);
  assert.match(final.status_reason, /seal/i, `the row does not carry Chopmark's seal: ${final.status_reason}`);
  assert.match(final.status_reason, /before/, `what the rows hold: ${final.status_reason}`);
  assert.deepEqual(await rowArrays(s.db, 'app.ledger'), [['1', 'one']]);
  assert.deepEqual(await s.db.rows(`SELECT * FROM chopmark.applied WHERE change_id = ${hexText(id)}`), row, 'recovery wrote nothing');
});
