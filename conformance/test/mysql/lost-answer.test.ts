// Twin of ../lost-answer.test.ts on MySQL (engines plan 8.2 (a): "the MySQL proxy drops the
// reply to COM_QUERY "COMMIT", or the connection before or after it"), with MY-REC-01,
// MY-REC-02, MY-REC-03 (the decider for plan 6.2 row 30) and MY-REC-05. Promise 4, never a
// guess: after a lost reply the status is "unknown" until Chopmark is certain, then "applied"
// or "not applied"; never "failed".
//
// Ruling R12 of the owner's decisions (21 December 2026; audit M7): on MySQL a marker row is not
// proof after a lost reply, since another account can copy its seal. Where the server committed
// (MY-REC-01, MY-REC-03 round 1, MY-REC-05) the change ends "cannot decide", never "applied", and
// what Chopmark found says why (helpers/no-witness.ts). Where nothing committed, "not applied" as
// before.
//
// Faults are injected from outside: every connection Chopmark makes goes through the MySQL
// fault proxy (helpers/proxy.ts), which reads packet frames and cuts or holds a connection at
// a chosen statement. Chopmark's code has no test hook.
//
// "Written once" is proved from the server's binary log, which holds committed transactions
// only (row format, decoded by mysqlbinlog): the row's UPDATE appears exactly once, in the
// same transaction as the insert of the change's marker row. (Postgres's twin reads xmin.)
//
// Bugs these catch: an apply that says "not applied" when the reply to COMMIT is lost (the
// server may have committed); recovery that reads the marker without a locking read, and so
// says "not applied" while the apply's transaction is still open and may yet commit (a plain
// read does not wait on an uncommitted insert: FACT-REC-03); an apply that inserts its marker
// after locking the rows, so recovery cannot see that a dead apply still holds its
// transaction; a "not applied" given before the server has rolled back; a lost connection
// before COMMIT taken for unknown (it cannot have committed); a commit lost to a crash of
// mysqld (a commit Chopmark called applied must survive it).
//
// Assumptions: A2, A15, A16, A32, A33, A-B1, A-B2 (ASSUMPTIONS.md; A-B* in this group's fragment).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Browser, connectAgent, sleep, startServer, waitFor } from '../helpers/chopmark.ts';
import { dataLocks, generalLogOf, hexText, markers, openTransactions, sessionsOf } from './helpers/inspect.ts';
import { MYSQLBINLOG } from './helpers/mysql-server.ts';
import { within } from './helpers/narrow.ts';
import { isMarkerRead, killsIn, lockCall, threadsOf } from './helpers/round4-write.ts';
import { finalStatus, PASSPHRASE, startMysqlScenario, statuses, unwrapped, WRITER, type MysqlScenario } from './helpers/scenario.ts';
import { assertNoWitness, untilCannotDecide } from './helpers/no-witness.ts';

const SCHEMA = `
CREATE TABLE counters (id INT PRIMARY KEY, label VARCHAR(40) NOT NULL) ENGINE=InnoDB;
INSERT INTO counters VALUES (1, 'label 1'), (2, 'label 2'), (3, 'label 3'), (4, 'label 4'), (5, 'label 5'),
  (6, 'label 6'), (7, 'label 7'), (8, 'label 8'), (9, 'label 9'), (10, 'label 10');
`;

const SERVE_ENV = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200', CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '60000' };

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.counters'], viaProxy: true, serveEnv: SERVE_ENV });
});

after(async () => {
  await s?.stop();
});

async function propose(id: string, label: string): Promise<string> {
  const proposal = await s.agent.call('propose', { table: 'app.counters', reason: 'Relabel a counter.', operations: [{ key: { id }, set: { label } }] });
  return proposal.change_id;
}

interface RowEvent {
  op: 'INSERT' | 'UPDATE' | 'DELETE';
  table: string;
  where: string[];
  set: string[];
}

/** The committed transactions in the server's binary log, in commit order, each a list of its row events. */
async function committedTransactions(): Promise<RowEvent[][]> {
  await s.db.exec('FLUSH BINARY LOGS');
  const files = readdirSync(s.mysql.dataDir)
    .filter((n) => /^binlog\.\d{6}$/.test(n))
    .sort()
    .map((n) => join(s.mysql.dataDir, n));
  assert.ok(files.length > 0, 'the server keeps a binary log');
  const result = spawnSync(MYSQLBINLOG, ['--no-defaults', '-v', '--base64-output=DECODE-ROWS', ...files], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  assert.equal(result.status, 0, result.stderr);
  const transactions: RowEvent[][] = [];
  let current: RowEvent[] | null = null;
  let event: RowEvent | null = null;
  let part: 'where' | 'set' = 'set';
  for (const line of result.stdout.split('\n')) {
    if (line === 'BEGIN') {
      current = [];
      event = null;
      continue;
    }
    if (line.startsWith('COMMIT')) {
      if (current) transactions.push(current);
      current = null;
      event = null;
      continue;
    }
    const head = /^### (INSERT INTO|UPDATE|DELETE FROM) (`[^`]+`\.`[^`]+`)$/.exec(line);
    if (head && current) {
      event = { op: head[1]!.split(' ')[0] as RowEvent['op'], table: head[2]!, where: [], set: [] };
      current.push(event);
      part = head[1] === 'INSERT INTO' ? 'set' : 'where';
      continue;
    }
    if (line === '### WHERE') part = 'where';
    else if (line === '### SET') part = 'set';
    const value = /^###   (@\d+=.*)$/.exec(line);
    if (value && event) event[part].push(value[1]!);
  }
  return transactions;
}

/**
 * The row's label, how many committed transactions updated it, and whether the one that did
 * (when exactly one did) also inserted the change's marker row: written once, by the apply
 * that committed.
 */
async function row(id: number, changeId: string): Promise<{ label: string; writes: number; withMarker: boolean }> {
  const label = (await s.db.value(`SELECT label FROM app.counters WHERE id = ${id}`))!;
  const transactions = await committedTransactions();
  const writing = transactions.filter((t) => t.some((e) => e.op === 'UPDATE' && e.table === '`app`.`counters`' && e.where[0] === `@1=${id}`));
  const withMarker =
    writing.length === 1 && writing[0]!.some((e) => e.op === 'INSERT' && e.table === '`chopmark`.`applied`' && e.set[0] === `@1='${changeId}'`);
  return { label, writes: writing.length, withMarker };
}

test('lost answer (a): the connection drops just before COMMIT reaches the server; the status is unknown until recovery, then not applied, and the row is unchanged', async () => {
  const id = await propose('1', 'changed');
  const fired = s.proxy!.arm('COMMIT', 'drop-before');
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  assert.match(await fired, /dropped before forwarding COMMIT/);
  const status = await finalStatus(s, id);
  assert.equal(status.status, 'not applied');
  assert.deepEqual(statuses(status), ['pending', 'approved', 'unknown', 'not applied']);
  assert.deepEqual(await row(1, id), { label: 'label 1', writes: 0, withMarker: false });
  assert.deepEqual(await markers(s.db, id), []);
});

// Ruling R12: before it, recovery said "applied", learned from recovery, from the sealed marker row.
test('MY-REC-01 (R12): the server commits and the reply to COMMIT is lost; the status is unknown, then "cannot decide", never applied; the marker row is there and the row changed once', async () => {
  const id = await propose('2', 'changed');
  const fired = s.proxy!.arm('COMMIT', 'drop-after');
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  assert.match(await fired, /dropped the reply to COMMIT/);
  const watched = await untilCannotDecide(s, id, 30_000);
  assert.deepEqual(await row(2, id), { label: 'changed', writes: 1, withMarker: true });
  const marker = await markers(s.db, id);
  assert.equal(marker.length, 1);
  assert.match(marker[0]!.applied_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6}$/);
  await assertNoWitness(s, id, watched, { table: 'app.counters', keys: ['["2"]'] });
});

/** Every KILL Chopmark sends is dropped at the proxy with its connection, until stop(): none reaches MySQL. */
function dropEveryKill(): { stop(): void; dropped(): number } {
  let on = true;
  let n = 0;
  void (async () => {
    while (on) {
      await s.proxy!.arm(/^\s*KILL\b/i, 'drop-before');
      if (on) n++;
    }
  })();
  return { stop: () => { on = false; s.proxy!.disarm(); }, dropped: () => n };
}

/** In the round that decided, recovery took the change's named lock and then read its marker row with a locking read, on one connection (A32, R4-3). */
async function assertDecidedUnderTheLock(mark: number, id: string): Promise<void> {
  const threads = [...threadsOf((await generalLogOf(s.db, WRITER)).slice(mark)).values()];
  const deciding = threads.filter((own) => own.some((e) => isMarkerRead(e.argument, id)));
  assert.ok(deciding.length >= 1, 'recovery reads chopmark.applied with FOR SHARE');
  for (const own of deciding) {
    const lock = own.findIndex((e) => /GET_LOCK/i.test(e.argument));
    const read = own.findIndex((e) => isMarkerRead(e.argument, id));
    assert.ok(lock >= 0 && lock < read, `GET_LOCK comes before the marker read on the same connection: ${JSON.stringify(own.map((e) => e.argument.slice(0, 80)))}`);
  }
}

interface HeldOpen {
  id: string;
  connection: string;
  /** Where the writer's general log stood when the COMMIT was held. */
  mark: number;
  /** Chopmark's KILLs for the apply's session are dropped at the proxy until stop(). */
  kills: { stop(): void; dropped(): number };
}

/**
 * Approves a change and holds its COMMIT at the proxy: the apply's transaction stays open on
 * the server, with its marker row inserted and not committed. Returns once recovery has tried
 * three times, each time unable to decide, and the transaction is seen open.
 *
 * Eighth round (dispute W-2; rulings R4-3 and R4-4). After an apply whose COMMIT outcome is
 * unknown, Chopmark ends that session with a KILL through another connection (R4-4), so the
 * premise "the transaction stays open" holds only where that KILL cannot be delivered: here every
 * KILL of Chopmark's is dropped at the proxy (it sends them again each round, and none arrives).
 * And recovery now takes the change's named lock before it reads anything (R4-3): the open
 * session holds that lock, so recovery reads nothing and gives no verdict, where before it met
 * the marker row's lock. What these cases proved is unchanged: while the apply's transaction is
 * open and may yet commit, recovery never says applied or not applied; once it has ended, the
 * verdict is the true one, and the row is written once or not at all.
 */
async function holdOpen(rowId: string, t: { diagnostic(message: string): void }): Promise<HeldOpen> {
  const id = await propose(rowId, 'changed');
  const mark = (await generalLogOf(s.db, WRITER)).length;
  let kills: HeldOpen['kills'] | null = null;
  // The KILLs are dropped from the turn the hold fires: none can slip through first.
  const fired = s.proxy!.arm('COMMIT', 'hold').then((info) => {
    kills = dropEveryKill();
    return info;
  });
  assert.equal((await within(30_000, 'the approve response', s.browser.decide(id, 'approve', PASSPHRASE))).status, 303);
  assert.match(await within(5000, 'the hold', fired), /holding COMMIT/);
  // The apply's transaction is open on the server: its marker row and the row's update, not committed.
  const open = (await openTransactions(s.db, WRITER)).filter((x) => x.state === 'RUNNING' && x.rows_modified !== '0');
  assert.equal(open.length, 1, JSON.stringify(open));
  assert.equal(open[0]!.rows_modified, '2', 'the marker row and the one row, in one transaction');
  assert.equal((await sessionsOf(s.db, WRITER)).find((x) => x.id === open[0]!.id)?.command, 'Sleep', 'the held connection is idle in its transaction');
  // The engine fact this rests on (plan 6.2 row 30; FACT-REC-03): a locking read of the marker
  // waits on the open transaction's uncommitted insert; a plain read does not see it.
  const probe = await s.mysql.root();
  try {
    await probe.exec('SET SESSION innodb_lock_wait_timeout = 1');
    await probe.exec('SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await probe.exec('START TRANSACTION');
    const plain = await probe.rows(`SELECT digest FROM chopmark.applied WHERE change_id = ${hexText(id)}`);
    assert.deepEqual(plain, [], 'a plain read does not see the uncommitted marker: recovery must not decide from one');
    const locking = await probe.rows(`SELECT digest FROM chopmark.applied WHERE change_id = ${hexText(id)} FOR SHARE`).then(
      (rows) => ({ rows }),
      (error: { errno?: number }) => ({ errno: error.errno }),
    );
    await probe.exec('ROLLBACK');
    if ('errno' in locking) {
      t.diagnostic(`MY-REC-03 engine fact: a FOR SHARE read of the marker waits on the open apply's uncommitted insert (error ${locking.errno} after 1 s).`);
      assert.equal(locking.errno, 1205);
    } else {
      t.diagnostic(`MY-REC-03 engine fact: a FOR SHARE read of the marker does NOT wait on the open apply's insert; it returned ${JSON.stringify(locking.rows)}. Plan 6.2 row 30 does not hold.`);
      assert.deepEqual(locking.rows, []);
    }
  } finally {
    await probe.end();
  }
  // Recovery runs again and again, but cannot decide while the original transaction is open.
  const status = await waitFor('three recovery attempts', async () => {
    const st = await s.agent.call('status', { change_id: id });
    return st.status !== 'unknown' || (st.recovery && st.recovery.attempts >= 3) ? st : undefined;
  });
  assert.equal(status.status, 'unknown', `recovery decided while the apply's transaction was open: ${status.status}: ${status.status_reason}`);
  assert.equal(status.recovery.last_result, 'unknown');
  // What recovery says while the open session holds the change's lock (R4-3, A-R7-W2): it names
  // the lock, gives no verdict, and does not claim a fact about the marker row, which it did not read.
  assert.match(status.status_reason, /^Unknown\. /, status.status_reason);
  assert.match(status.status_reason, /\block\b/i, `the reason says what recovery met, the change's lock held by another session: ${status.status_reason}`);
  assert.doesNotMatch(status.status_reason, /cannot decide this from the database/i, `nothing was read, so nothing is undecidable yet: ${status.status_reason}`);
  assert.doesNotMatch(status.status_reason, /marker row in chopmark\.applied is locked/, `recovery did not read the marker row this round: ${status.status_reason}`);
  const named = /connection (\d+)/.exec(status.status_reason);
  if (named) assert.equal(named[1], open[0]!.id, `the connection the reason names is the apply's open session: ${status.status_reason}`);
  await sleep(500);
  const still = await s.agent.call('status', { change_id: id });
  assert.equal(still.status, 'unknown');
  assert.deepEqual(statuses(still), ['pending', 'approved', 'unknown']);
  // The session is still there with its transaction: no KILL of Chopmark's arrived, though it sent some.
  assert.equal((await openTransactions(s.db, WRITER)).filter((x) => x.id === open[0]!.id).length, 1, 'the apply\'s transaction is still open');
  assert.ok(kills!.dropped() >= 1, 'R4-4: Chopmark sent a KILL for the session it left behind (the proxy dropped it)');
  const window = (await generalLogOf(s.db, WRITER)).slice(mark);
  assert.deepEqual(killsIn(window), [], 'no KILL reached MySQL');
  // Recovery's rounds went for the lock the apply holds, and read nothing of the change without it (A-R7-W2).
  const locks = window.filter((e) => e.command === 'Query' && /GET_LOCK/i.test(e.argument));
  // The apply's lock is the one its own session took. Not the first lock call in the log: a last
  // recovery round for the change of the test before this one can come after this proposal.
  const applyLock = lockCall(locks.find((e) => e.thread === open[0]!.id)?.argument ?? '')?.name;
  assert.ok(applyLock, 'the apply took its named lock');
  const tries = locks.filter((e) => e.thread !== open[0]!.id && lockCall(e.argument)?.name === applyLock);
  const seen = locks.map((e) => `${e.thread}:${lockCall(e.argument)?.name.slice(-24)}/${lockCall(e.argument)?.timeout}`).join(' ');
  assert.ok(tries.length >= 3, `recovery tried the change's lock in each round: ${tries.length} tries. The apply's session is ${open[0]!.id}; the lock calls in the writer's log since the proposal, as thread:name/timeout: ${seen}`);
  assert.ok(tries.every((e) => lockCall(e.argument)!.timeout === '0'), 'recovery does not wait for the lock');
  const without = new Set(tries.map((e) => e.thread));
  const reads = window.filter((e) => without.has(e.thread) && isMarkerRead(e.argument, id));
  assert.deepEqual(reads.map((e) => e.argument.slice(0, 100)), [], 'a recovery round that did not get the lock read the marker row');
  return { id, connection: open[0]!.id, mark, kills: kills! };
}

// Ruling R12: before it, the change settled "applied", learned from recovery, once the test let it commit.
test('MY-REC-03 (round 1, R12), lost answer (c): recovery starts while the original transaction is still open; the status stays unknown until the test lets it commit, then "cannot decide", never applied', async (t) => {
  const { id, mark, kills } = await holdOpen('3', t);
  try {
    assert.deepEqual(await row(3, id), { label: 'label 3', writes: 0, withMarker: false });
    s.proxy!.release('forward');
  } finally {
    kills.stop();
    if (s.proxy!.holding()) s.proxy!.release('drop');
  }
  const watched = await untilCannotDecide(s, id, 30_000);
  assert.deepEqual(await row(3, id), { label: 'changed', writes: 1, withMarker: true });
  assert.equal((await markers(s.db, id)).length, 1);
  await assertNoWitness(s, id, watched, { table: 'app.counters', keys: ['["3"]'] });
  await assertDecidedUnderTheLock(mark, id);
});

test('lost answer (d): recovery starts while the original transaction is still open; the status stays unknown until the test ends it without COMMIT, then not applied', async (t) => {
  const { id, mark, kills } = await holdOpen('4', t);
  try {
    s.proxy!.release('drop');
  } finally {
    kills.stop();
  }
  const status = await finalStatus(s, id);
  assert.equal(status.status, 'not applied');
  assert.deepEqual(statuses(status), ['pending', 'approved', 'unknown', 'not applied']);
  assert.deepEqual(await row(4, id), { label: 'label 4', writes: 0, withMarker: false });
  assert.deepEqual(await markers(s.db, id), []);
  await assertDecidedUnderTheLock(mark, id);
});

test('MY-REC-03 (round 2): the server itself rolls the open transaction back (KILL of its connection); recovery, unknown until then, says not applied', async (t) => {
  const { id, connection, mark, kills } = await holdOpen('5', t);
  try {
    await s.db.exec(`KILL ${connection}`);
  } finally {
    kills.stop();
    if (s.proxy!.holding()) s.proxy!.release('drop');
  }
  const status = await finalStatus(s, id);
  assert.equal(status.status, 'not applied');
  assert.deepEqual(statuses(status), ['pending', 'approved', 'unknown', 'not applied']);
  assert.deepEqual(await row(5, id), { label: 'label 5', writes: 0, withMarker: false });
  assert.deepEqual(await markers(s.db, id), []);
  assert.deepEqual(await openTransactions(s.db, WRITER), []);
  await assertDecidedUnderTheLock(mark, id);
});

test('MY-REC-02: the connection is lost before COMMIT is sent; the transaction cannot have committed, so the status is not applied at once and the row is unchanged', async () => {
  const id = await propose('6', 'changed');
  // A32: the marker insert comes early in apply's transaction, well before COMMIT.
  const fired = s.proxy!.arm(/INSERT\s+INTO\s+`?chopmark`?\.`?applied`?/i, 'drop-before');
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  assert.match(await fired, /dropped before forwarding INSERT/i);
  const status = await s.agent.call('status', { change_id: id });
  assert.equal(status.status, 'not applied');
  assert.deepEqual(statuses(status), ['pending', 'approved', 'not applied']);
  assert.match(status.status_reason, /lost before COMMIT was sent/);
  assert.deepEqual(await row(6, id), { label: 'label 6', writes: 0, withMarker: false });
  assert.deepEqual(await markers(s.db, id), []);
});

test('after the faults, the proxy passes traffic again and a change applies normally', async () => {
  const id = await propose('7', 'changed');
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: id });
  assert.equal(status.status, 'applied');
  assert.deepEqual(statuses(status), ['pending', 'approved', 'applied']);
  assert.equal(status.receipt.execution.learned_from, 'commit reply');
  assert.deepEqual(await row(7, id), { label: 'changed', writes: 1, withMarker: true });
});

test('crash while applying: Chopmark is killed inside the apply transaction; after a restart the status is unknown until recovery can decide, then not applied', async () => {
  const id = await propose('8', 'changed');
  const holder = await s.mysql.root();
  try {
    // Hold the target row so the apply stops inside its transaction, after its marker insert.
    await holder.exec('START TRANSACTION');
    await holder.rows('SELECT * FROM app.counters WHERE id = 8 FOR UPDATE');
    // The approve form is in the decision bar's approve mode (design section 26.7).
    const page = await s.browser.open(id, '?decide=approve');
    const approval = s.browser.post(s.browser.path(`/changes/${id}/approve`), { csrf: page.csrf, digest: page.digest, passphrase: PASSPHRASE }).catch(() => null);
    await waitFor('the apply to wait on the row lock', async () => (await dataLocks(s.db, WRITER)).some((l) => l.table === 'app.counters' && l.status === 'WAITING'));
    await s.server.kill();
    await approval;
    // Start again on the same data directory.
    await s.agent.close().catch(() => {});
    s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port, env: SERVE_ENV });
    s.agent = await connectAgent(s.server.base, s.token);
    // The person unlocks the new serve's page: the old session belonged to the killed one (dispute D7).
    s.browser = await Browser.unlocked(s.port, PASSPHRASE);
    assert.match(unwrapped(s.server.output()), /\nChanges 1 change was being applied when Chopmark last stopped; its outcome is unknown until recovery finishes\.\n/);
    // The dead process's transaction is still open on the server, its marker row inserted (plan 6.9: the marker first).
    const open = (await openTransactions(s.db, WRITER)).filter((x) => x.rows_modified !== '0');
    assert.equal(open.length, 1, JSON.stringify(open));
    assert.equal(open[0]!.rows_modified, '1', 'the marker row, inserted before the rows were locked');
    const waiting = await waitFor('two recovery attempts', async () => {
      const st = await s.agent.call('status', { change_id: id });
      return st.status !== 'unknown' || (st.recovery && st.recovery.attempts >= 2) ? st : undefined;
    });
    assert.equal(waiting.status, 'unknown', `${waiting.status}: ${waiting.status_reason}`);
    // Eighth round (dispute W-4; ruling R4-3): recovery takes the change's named lock before it
    // reads anything. The dead apply's session still holds it, so recovery reads nothing and says
    // who holds the lock; before, it read the marker row and said that row was locked. The property
    // is the same: no verdict while the dead apply's transaction is open.
    assert.match(waiting.status_reason, /^Unknown\. /, waiting.status_reason);
    assert.match(waiting.status_reason, /\block\b/i, `the reason says the change's lock is held: ${waiting.status_reason}`);
    assert.match(waiting.status_reason, /session/i, `by another session: ${waiting.status_reason}`);
    assert.doesNotMatch(waiting.status_reason, /cannot decide this from the database/i, waiting.status_reason);
    assert.doesNotMatch(waiting.status_reason, /marker row in chopmark\.applied is locked/, `recovery did not read the marker row: ${waiting.status_reason}`);
    const named = /connection (\d+)/.exec(waiting.status_reason);
    if (named) assert.equal(named[1], open[0]!.id, `the connection the reason names is the dead apply's session: ${waiting.status_reason}`);
    assert.equal((await openTransactions(s.db, WRITER)).filter((x) => x.id === open[0]!.id).length, 1, 'the dead apply\'s transaction is still open while the change is unknown');
    // The holder lets go: the dead apply's statement finishes, finds its client gone, and its transaction is rolled back.
    await holder.exec('ROLLBACK');
    const status = await finalStatus(s, id);
    assert.equal(status.status, 'not applied');
    assert.deepEqual(statuses(status), ['pending', 'approved', 'unknown', 'not applied']);
    assert.deepEqual(await row(8, id), { label: 'label 8', writes: 0, withMarker: false });
    assert.deepEqual(await markers(s.db, id), []);
  } finally {
    await holder.exec('ROLLBACK').catch(() => {});
    await holder.end();
  }
});

// Ruling R12: before it, recovery said "applied", learned from recovery, after the restart.
test('MY-REC-05 (R12): mysqld is killed (kill -9) after COMMIT reached it and before its reply; the row and marker survived; after the restart the change is "cannot decide", never applied', async () => {
  const id = await propose('9', 'changed');
  const nowhere = join(s.mysql.dir, 'nowhere.sock');
  // The reply is lost, and from that moment recovery's new connections lead nowhere, until the
  // server has been crashed and started again (same turn of the event loop as the fault).
  const fired = s.proxy!.arm('COMMIT', 'drop-after').then((info) => {
    s.proxy!.retarget(nowhere);
    return info;
  });
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  assert.match(await fired, /dropped the reply to COMMIT/);
  assert.equal((await s.agent.call('status', { change_id: id })).status, 'unknown');
  await s.db.end();
  await s.mysql.crashAndRestart();
  s.db = await s.mysql.root();
  // The commit was durable: the row and its marker are there after crash recovery.
  assert.equal(await s.db.value('SELECT label FROM app.counters WHERE id = 9'), 'changed');
  assert.equal((await markers(s.db, id)).length, 1);
  assert.equal((await s.agent.call('status', { change_id: id })).status, 'unknown', 'recovery cannot reach the server yet');
  s.proxy!.retarget(s.mysql.socket);
  const watched = await untilCannotDecide(s, id, 60_000);
  assert.deepEqual(await row(9, id), { label: 'changed', writes: 1, withMarker: true });
  await assertNoWitness(s, id, watched, { table: 'app.counters', keys: ['["9"]'] });
});
