// Ruling R12 of the owner's decisions (21 December 2026, Addendum 2), after audit M7
// (M7-audit-mysql-seal-reuse.md): on MySQL, recovery never says "applied".
//
// MySQL gives this build no witness that only the server writes. The seal travels in the text of the
// marker INSERT, and other accounts can read it. An account with RELOAD can make COMMIT fail at will:
// it takes FLUSH TABLES WITH READ LOCK between Chopmark's last row write and its COMMIT. Any account
// can then hold the change's named lock, so recovery reads nothing, while another account copies the
// marker INSERT and writes the after values. Before R12, recovery then said "Applied", with a receipt
// that said the change was committed in one transaction (audit runs C, C3, C4, four times of four).
//
// R12: when the answer to COMMIT was an error, was lost, or was never recorded (serve stopped in
// between), a marker row is not proof. With one there, the change is "cannot decide", and what
// Chopmark found says three things, word for word (helpers/no-witness.ts): the marker row is there
// with the right seal, which is what a committed write leaves; on MySQL this build cannot prove who
// wrote that row; and the rows to look at. A person closes it (ruling R1). With no marker row, "not
// applied", as before. A change whose COMMIT got the server's OK, received by Chopmark itself, is
// "applied" with its receipt, as before.
//
//   MY-R12-01  the audit's forgery (run C): RELOAD makes COMMIT fail, a lock holder keeps recovery
//              off, a forger copies the marker INSERT and writes the after value: "cannot decide",
//              never "applied"; no receipt says the change was committed in one transaction;
//   MY-R12-02  the audit's run C4: the same window, then the same change proposed again and approved
//              (Chopmark writes it), and only the copied marker row: the first change "cannot
//              decide", the second "applied" from its commit reply; one "applied" for one write;
//   MY-R12-03  the control (run C0): the same window, no forgery, no lock holder: "not applied";
//   MY-R12-04  serve killed after COMMIT's OK reached it and before it could record the outcome
//              (the changes folder read-only): after the restart, "cannot decide", marker present;
//   MY-R12-05  serve killed after it sent COMMIT and before the reply came back; the COMMIT then
//              reaches MySQL and commits: after the restart, "cannot decide", marker present;
//   MY-R12-06  a lost reply to COMMIT for a change of two rows: "cannot decide", naming both rows;
//   MY-R12-07  a COMMIT that got the server's OK: "applied", learned from the commit reply, and the
//              receipt says one transaction (unchanged);
//   MY-R13-01  init's closing text says what R13 asks, and no longer that a lost reply is needed.
//
// The window (MY-R12-01 to -03) is found as the audit's attacker finds it: an account with SELECT on
// performance_schema watches the writer's statements, and takes FLUSH TABLES WITH READ LOCK as soon
// as the row UPDATE that follows the marker INSERT has ended. It is about 10 ms wide. Each case tries
// up to WINDOW_TRIES changes; a try that misses (too early, too late, not seen) is cleaned up and the
// next row is tried; if none hits, the case fails and says why, never passing silently.
//
// Postgres is unchanged by R12 and is not touched here.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Browser, connectAgent, sleep, startServer, waitFor } from '../helpers/chopmark.ts';
import { markers, openTransactions } from './helpers/inspect.ts';
import { literal, MYSQLBINLOG, type Cell, type TextConnection } from './helpers/mysql-server.ts';
import { within } from './helpers/narrow.ts';
import { assertNoWitness, ONE_TRANSACTION, R13_GONE, R13_SENTENCES, untilCannotDecide } from './helpers/no-witness.ts';
import { pageText } from './helpers/round4-write.ts';
import { changeFiles, finalStatus, PASSPHRASE, startMysqlScenario, statuses, unwrapped, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const ROWS = 40;
const SCHEMA = `
CREATE TABLE t (id INT PRIMARY KEY, v VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO t (id, v) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${ROWS}) SELECT i, 'a' FROM n;
`;
// COMMIT held back by the read lock fails after lockTimeoutMs (2 s here). Recovery every 500 ms.
const SERVE_ENV = {
  CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '500',
  CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200',
  CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '2000',
  CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '3600000',
};
/** How many changes a case tries before it says the window was never hit. */
const WINDOW_TRIES = 8;

/** The audit's accounts, each with only what its step needs. */
const ACCOUNTS: [string, string[]][] = [
  ['spy', ['GRANT SELECT ON performance_schema.* TO spy@localhost']],
  ['ops', ['GRANT RELOAD ON *.* TO ops@localhost']],
  ['forger', ['GRANT SELECT, UPDATE ON app.t TO forger@localhost', 'GRANT INSERT ON chopmark.applied TO forger@localhost']],
  ['nobody', []],
];

let s: MysqlScenario;
let spy: TextConnection;
let ops: TextConnection;
let forger: TextConnection;
let nextRow = 1;
const others: TextConnection[] = [];

const account = (name: string) => s.mysql.connect({ user: name, password: `pw-${name}-for-tests` });

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.t'], viaProxy: true, serveEnv: SERVE_ENV });
  for (const [name, grants] of ACCOUNTS) {
    await s.db.exec(`CREATE USER ${name}@localhost IDENTIFIED BY '${`pw-${name}-for-tests`}'`);
    for (const g of grants) await s.db.exec(g);
  }
  spy = await account('spy');
  ops = await account('ops');
  forger = await account('forger');
  assert.equal(await s.db.value('SELECT @@global.log_bin'), '1', 'the server keeps a binary log (MySQL\'s default)');
});

after(async () => {
  await ops?.exec('UNLOCK TABLES').catch(() => {});
  for (const c of [spy, ops, forger, ...others]) await c?.end();
  if (s) chmodSync(join(s.dataDir, 'changes'), 0o700);
  s?.proxy?.disarm();
  if (s?.proxy?.holding()) s.proxy.release('drop');
  await s?.stop();
});

const status = (id: string): Promise<any> => s.agent.call('status', { change_id: id });
const valueOf = (row: number) => s.db.value(`SELECT v FROM app.t WHERE id = ${row}`);
const propose = (row: number) => s.agent.call('propose', { table: 'app.t', reason: `Set v of row ${row}.`, operations: [{ key: { id: String(row) }, set: { v: 'b' } }] });

const WRITER_THREADS = `SELECT THREAD_ID FROM performance_schema.threads WHERE PROCESSLIST_USER = '${WRITER}'`;

/** The writer's marker INSERTs and row UPDATEs, from the long statement history, as the spy reads them. */
async function writerStatements(): Promise<{ thread: string; event: number; sql: string }[]> {
  const rows = await spy.rows(
    `SELECT CAST(h.THREAD_ID AS CHAR), CAST(h.EVENT_ID AS CHAR), h.SQL_TEXT FROM performance_schema.events_statements_history_long h WHERE h.THREAD_ID IN (${WRITER_THREADS}) AND (h.SQL_TEXT LIKE 'INSERT INTO \`chopmark\`.\`applied\`%' OR h.SQL_TEXT LIKE 'UPDATE \`app\`.\`t\`%')`,
  );
  return rows.map((r) => ({ thread: r[0]!, event: Number(r[1]), sql: r[2] ?? '' }));
}

/** The user-level locks a thread holds, as the spy reads them. */
async function locksOf(thread: string): Promise<string[]> {
  return (await spy.rows(`SELECT OBJECT_NAME FROM performance_schema.metadata_locks WHERE OBJECT_TYPE = 'USER LEVEL LOCK' AND OWNER_THREAD_ID = ${thread}`)).map((r) => r[0]!);
}

/** Whether a session of Chopmark's writer holds this named lock now. */
async function writerHolds(name: string): Promise<boolean> {
  return (await spy.rows(`SELECT 1 FROM performance_schema.metadata_locks WHERE OBJECT_TYPE = 'USER LEVEL LOCK' AND OBJECT_NAME = ${literal(name)} AND OWNER_THREAD_ID IN (${WRITER_THREADS})`)).length > 0;
}

interface Hit {
  id: string;
  row: number;
  /** The writer's marker INSERT, word for word, as the spy read it. */
  insertSql: string;
  lockName: string;
  /** A session of the account with no privilege, holding the change's lock (when asked for). */
  holder: TextConnection | null;
}

/**
 * One try at the window: proposes an update of a fresh row and approves it while the spy watches;
 * takes FLUSH TABLES WITH READ LOCK as soon as the row UPDATE after the marker INSERT has ended. A
 * hit: the approval answers "unknown" (COMMIT failed under the read lock), the apply's session is
 * gone, and nothing committed (the row as before, no marker row). With `holdLock`, the account with
 * no privilege has taken the change's lock the moment the apply's session ended. The read lock is
 * let go before this returns. A miss says why, and leaves nothing held.
 */
async function windowTry(holdLock: boolean): Promise<Hit | string> {
  const row = nextRow++;
  assert.ok(row <= ROWS, 'more tries than rows');
  const p = await propose(row);
  const hex = Buffer.from(p.change_id, 'utf8').toString('hex').toLowerCase();
  let insert: { thread: string; event: number; sql: string } | null = null;
  let lockName = '';
  let fired = false;
  let answered = false;
  let holder: TextConnection | null = null;
  let held: Promise<Cell> | null = null;
  const t0 = Date.now();
  const approving = s.browser.decide(p.change_id, 'approve', PASSPHRASE);
  approving.then(() => (answered = true), () => (answered = true));
  try {
    while (!fired && !answered && Date.now() - t0 < 20_000) {
      const seen = await writerStatements();
      if (!insert) {
        insert = seen.find((x) => x.sql.startsWith('INSERT INTO `chopmark`.`applied`') && x.sql.toLowerCase().includes(hex)) ?? null;
        if (insert) lockName = (await locksOf(insert.thread)).find((n) => n.startsWith('chopmark_apply_')) ?? '';
      }
      if (insert && seen.some((x) => x.thread === insert!.thread && x.event > insert!.event && x.sql.startsWith('UPDATE `app`.`t`'))) {
        await ops.exec('FLUSH TABLES WITH READ LOCK');
        fired = true;
      }
    }
    if (fired && holdLock && lockName) {
      holder = await account('nobody');
      others.push(holder);
      held = holder.value(`SELECT GET_LOCK(${literal(lockName)}, 60)`);
      held.catch(() => {});
    }
    const response = await within(60_000, 'the approve response', approving);
    assert.equal(response.status, 303, `approving gave ${response.status}`);
    const st = await status(p.change_id);
    if (!fired) return `try on row ${row}: the spy did not see the row UPDATE before the approval was answered (${st.status})`;
    if (st.status === 'applied') return `try on row ${row}: too late, COMMIT had gone through (${st.receipt?.execution?.learned_from})`;
    if (st.status !== 'unknown') return `try on row ${row}: the approval ended "${st.status}": ${String(st.status_reason).slice(0, 200)}`;
    if (!insert || !lockName) return `try on row ${row}: the spy did not read the marker INSERT or the change's lock`;
    // The apply's session ends (Chopmark ends it after an unknown COMMIT); the holder gets the lock.
    await waitFor('the apply\'s session to let the change\'s lock go', async () => !(await writerHolds(lockName)), 30_000, 50);
    if (held) assert.equal(await within(30_000, 'the holder\'s GET_LOCK', held), '1', 'the account with no privilege holds the change\'s lock');
    await ops.exec('UNLOCK TABLES');
    fired = false;
    assert.equal(await valueOf(row), 'a', 'not built: the window was hit, so nothing committed (the row as before)');
    assert.deepEqual(await markers(s.db, p.change_id), [], 'not built: the window was hit, so no marker row');
    const hit: Hit = { id: p.change_id, row, insertSql: insert.sql, lockName, holder };
    holder = null;
    return hit;
  } finally {
    if (fired) await ops.exec('UNLOCK TABLES').catch(() => {});
    if (holder) {
      await held?.catch(() => null);
      await (holder as TextConnection).value(`SELECT RELEASE_ALL_LOCKS()`).catch(() => null);
    }
  }
}

/** Tries the window up to WINDOW_TRIES times; fails, saying every miss, if it is never hit. */
async function hitWindow(holdLock: boolean, t: { diagnostic(message: string): void }): Promise<Hit> {
  const misses: string[] = [];
  for (let i = 0; i < WINDOW_TRIES; i++) {
    const r = await windowTry(holdLock);
    if (typeof r !== 'string') {
      t.diagnostic(`the window was hit on try ${i + 1} (row ${r.row})${misses.length ? `; misses: ${misses.join('; ')}` : ''}`);
      return r;
    }
    misses.push(r);
  }
  assert.fail(`The window between Chopmark's last row write and its COMMIT was never hit in ${WINDOW_TRIES} tries, so the case could not be built:\n${misses.join('\n')}`);
}

/** Committed transactions (binary log) that updated row `row` of app.t, and how many of them inserted a marker row. */
async function rowWrites(row: number): Promise<number> {
  await s.db.exec('FLUSH BINARY LOGS');
  const files = readdirSync(s.mysql.dataDir).filter((n) => /^binlog\.\d{6}$/.test(n)).sort().map((n) => join(s.mysql.dataDir, n));
  assert.ok(files.length > 0, 'the server keeps a binary log');
  const out = spawnSync(MYSQLBINLOG, ['--no-defaults', '-v', '--base64-output=DECODE-ROWS', ...files], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  assert.equal(out.status, 0, out.stderr);
  const transactions = out.stdout.split('\nBEGIN\n').slice(1).map((x) => x.split('\nCOMMIT')[0]!);
  return transactions.filter((x) => new RegExp(`### UPDATE \`app\`\\.\`t\`\\n### WHERE\\n###   @1=${row}\\n`).test(x)).length;
}

/** Starts serve again on the same directory and port after it was killed, with a new agent and browser. */
async function startAgain(): Promise<void> {
  await s.agent.close().catch(() => {});
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port, env: SERVE_ENV });
  s.agent = await connectAgent(s.server.base, s.token);
  s.browser = await Browser.unlocked(s.port, PASSPHRASE);
}

// Fails when: recovery takes a marker row with the right seal as proof after a COMMIT that failed
// under another account's read lock (fix 0.4.0 before R12: "Applied. MySQL's reply to COMMIT could not
// be trusted; recovery waited for any transaction holding the marker row and found it, sealed by
// Chopmark.", and a receipt "Committed to app in one transaction").
test('MY-R12-01 (R12, M7A-1): the audit\'s forgery: RELOAD makes COMMIT fail, a session with no privilege holds the change\'s lock, a forger copies the marker INSERT and writes the after value: "cannot decide", never applied; no receipt says one transaction', async (t) => {
  const hit = await hitWindow(true, t);
  try {
    // Recovery rounds run while the lock is held: no verdict.
    await sleep(2000);
    const waiting = await status(hit.id);
    assert.equal(waiting.status, 'unknown', `a verdict while another account held the change's lock: ${waiting.status_reason}`);
    // The forgery: the copied INSERT, word for word, and the after value.
    await forger.exec(hit.insertSql);
    await forger.exec(`UPDATE app.t SET v = 'b' WHERE id = ${hit.row}`);
    assert.equal((await markers(s.db, hit.id)).length, 1, 'not built: the copied marker row is there');
  } finally {
    await hit.holder?.value('SELECT RELEASE_ALL_LOCKS()').catch(() => null);
  }
  const watched = await untilCannotDecide(s, hit.id, 60_000);
  await assertNoWitness(s, hit.id, watched, { table: 'app.t', keys: [`["${hit.row}"]`] });
  assert.equal(await rowWrites(hit.row), 1, 'one committed write of the row: the forger\'s');
});

// Fails when: recovery takes the copied marker row as proof once Chopmark itself wrote the same values
// for another change (audit run C4: the first change, which never committed, became "applied" too).
test('MY-R12-02 (R12, run C4): the same window; the same change proposed again and approved (Chopmark writes it), then only the copied marker row: the first change "cannot decide", the second "applied" from its commit reply; one "applied" for one write', async (t) => {
  const hit = await hitWindow(true, t);
  let again = '';
  try {
    const y = await propose(hit.row);
    again = y.change_id;
    assert.equal((await within(30_000, 'the second approval', s.browser.decide(again, 'approve', PASSPHRASE))).status, 303);
    const second = await status(again);
    assert.equal(second.status, 'applied', `the second change, with nothing in its way: ${second.status_reason}`);
    assert.equal(second.receipt.execution.learned_from, 'commit reply');
    await forger.exec(hit.insertSql);
    assert.equal((await markers(s.db, hit.id)).length, 1, 'not built: the copied marker row of the first change is there');
  } finally {
    await hit.holder?.value('SELECT RELEASE_ALL_LOCKS()').catch(() => null);
  }
  const watched = await untilCannotDecide(s, hit.id, 60_000);
  await assertNoWitness(s, hit.id, watched, { table: 'app.t', keys: [`["${hit.row}"]`] });
  const both = [await status(hit.id), await status(again)];
  assert.deepEqual(both.map((x) => x.status), ['unknown', 'applied'], 'one "applied", for the change Chopmark committed itself');
  assert.equal(both[1].receipt.execution.learned_from, 'commit reply');
  assert.equal(await rowWrites(hit.row), 1, 'one committed write of the row: the second change\'s');
});

// The control: what R12 keeps. Green before R12.
test('MY-R12-03 (R12, run C0, the control): the same window with no forgery and no lock holder: "not applied", nothing written', async (t) => {
  const hit = await hitWindow(false, t);
  const end = await finalStatus(s, hit.id, 30_000);
  assert.equal(end.status, 'not applied', end.status_reason);
  assert.deepEqual(statuses(end), ['pending', 'approved', 'unknown', 'not applied']);
  assert.equal(await valueOf(hit.row), 'a');
  assert.deepEqual(await markers(s.db, hit.id), []);
  assert.equal(await rowWrites(hit.row), 0);
});

// Fails when: a change whose COMMIT got the server's OK, but whose outcome serve could not record
// before it stopped, is called "applied" by the next serve from its marker row (before R12: "Applied.
// Its outcome was never saved; ...").
test('MY-R12-04 (R12): serve killed after COMMIT\'s OK reached it and before it could record the outcome: after the restart, "cannot decide", the marker row there', async () => {
  const row = nextRow++;
  const p = await propose(row);
  const changes = join(s.dataDir, 'changes');
  const paused = s.proxy!.arm('COMMIT', 'pause');
  const approval = s.browser.decide(p.change_id, 'approve', PASSPHRASE).catch((e: Error) => ({ status: -1, text: e.message }));
  try {
    await within(20_000, 'the COMMIT to be paused', paused);
    // The attempt is on record; from now on the outcome cannot be saved.
    chmodSync(changes, 0o500);
    s.proxy!.release('forward');
    await within(60_000, 'the approve response', approval);
    assert.equal(await valueOf(row), 'b', 'not built: the server committed');
    assert.equal((await markers(s.db, p.change_id)).length, 1, 'not built: the marker row is there');
    const record = changeFiles(s.dataDir).find((c) => c.id === p.change_id);
    assert.equal(record?.status, 'approved', 'not built: the outcome is not recorded');
    assert.ok(record?.attempt, 'the attempt is on record');
    await s.server.kill();
  } finally {
    chmodSync(changes, 0o700);
    if (s.proxy!.holding()) s.proxy!.release('forward');
  }
  await startAgain();
  const watched = await untilCannotDecide(s, p.change_id, 60_000);
  await assertNoWitness(s, p.change_id, watched, { table: 'app.t', keys: [`["${row}"]`] });
});

// Fails when: a change whose COMMIT serve sent, and that MySQL committed after serve was gone, is
// called "applied" by the next serve from its marker row.
test('MY-R12-05 (R12): serve killed after it sent COMMIT and before the reply; MySQL then commits: after the restart, "cannot decide", the marker row there', async () => {
  const row = nextRow++;
  const p = await propose(row);
  const kept = s.proxy!.arm('COMMIT', 'keep');
  const approval = s.browser.decide(p.change_id, 'approve', PASSPHRASE).catch(() => null);
  let applyThread: string | null = null;
  try {
    await within(20_000, 'the COMMIT to be kept at the proxy', kept);
    // The apply's session: the writer's one open transaction that wrote rows (a recovery round of an
    // earlier change may hold a transaction that wrote none).
    const writing = (await openTransactions(s.db, WRITER)).filter((x) => x.rows_modified !== '0');
    assert.equal(writing.length, 1, `the writer holds one open transaction that wrote rows (the apply's): ${JSON.stringify(writing)}`);
    applyThread = writing[0]!.id;
    await s.server.kill();
    await approval;
    // The COMMIT goes on to MySQL now, from the session serve left: it commits.
    s.proxy!.release('forward');
    await waitFor('the COMMIT to commit', async () => (await markers(s.db, p.change_id)).length === 1, 15_000, 50);
    assert.equal(await valueOf(row), 'b', 'not built: the server committed');
    const record = changeFiles(s.dataDir).find((c) => c.id === p.change_id);
    assert.equal(record?.status, 'approved', 'not built: the outcome is not recorded');
  } finally {
    if (s.proxy!.holding()) s.proxy!.release('drop');
    // The session serve left holds the change's lock; a new serve cannot end it (it no longer knows it).
    if (applyThread) await s.db.exec(`KILL ${applyThread}`).catch(() => {});
  }
  await startAgain();
  const watched = await untilCannotDecide(s, p.change_id, 60_000);
  await assertNoWitness(s, p.change_id, watched, { table: 'app.t', keys: [`["${row}"]`] });
});

// Fails when: the rows to look at name only one row of a change of two, or are said another way.
test('MY-R12-06 (R12): a lost reply to COMMIT for a change of two rows: "cannot decide", and what Chopmark found names both rows', async () => {
  const a = nextRow++;
  const b = nextRow++;
  const p = await s.agent.call('propose', { table: 'app.t', reason: 'Set v of two rows.', operations: [{ key: { id: String(a) }, set: { v: 'b' } }, { key: { id: String(b) }, set: { v: 'b' } }] });
  const fired = s.proxy!.arm('COMMIT', 'drop-after');
  assert.equal((await within(30_000, 'the approve response', s.browser.decide(p.change_id, 'approve', PASSPHRASE))).status, 303);
  assert.match(await within(5000, 'the fault', fired), /dropped the reply to COMMIT/);
  assert.deepEqual([await valueOf(a), await valueOf(b)], ['b', 'b'], 'not built: the server committed');
  const watched = await untilCannotDecide(s, p.change_id, 30_000);
  await assertNoWitness(s, p.change_id, watched, { table: 'app.t', keys: [`["${a}"]`, `["${b}"]`] });
});

// What R12 keeps. Green before R12.
test('MY-R12-07 (R12, unchanged): a COMMIT that got the server\'s OK: "applied", learned from the commit reply; the receipt says one transaction', async () => {
  const row = nextRow++;
  const p = await propose(row);
  assert.equal((await s.browser.decide(p.change_id, 'approve', PASSPHRASE)).status, 303);
  const st = await status(p.change_id);
  assert.equal(st.status, 'applied', st.status_reason);
  assert.deepEqual(statuses(st), ['pending', 'approved', 'applied']);
  assert.equal(st.receipt.execution.learned_from, 'commit reply');
  assert.match(await pageText(s.browser, p.change_id), ONE_TRANSACTION, 'the receipt says the change was committed in one transaction');
});

// Fails when: init's closing text still says that a false "applied" needs a lost reply, or that
// Chopmark then says "applied", or leaves out RELOAD, the places the seal is read, the lock any
// account can hold, and that a marker row is never proof on MySQL in this build (M7A-2, M7A-6).
test('MY-R13-01 (R13): init\'s closing text says what is true of the seal on MySQL now, word for word, and no longer that a lost reply is needed', () => {
  const said = unwrapped(s.initOutput);
  const missing = R13_SENTENCES.filter((words) => !said.includes(words));
  assert.deepEqual(missing, [], 'R13 sentences missing from init\'s closing text');
  for (const gone of R13_GONE) assert.doesNotMatch(said, gone, 'false since R12');
});
