// Ruling E1 of the P2 rulings (Addendum 4; audit P2A-1, high, shown live): a seal can be reused,
// so on Postgres "applied" needs two witnesses: the status Postgres gives for the attempt's
// transaction (`pg_catalog.pg_xact_status`, Postgres 13 and later) and the marker row with the
// right seal. With ruling E2 (each unknown state says why) and E4 (an init --replace that stops
// after its COMMIT keeps the loss of the column on record). Written by the test author before the
// build; the sentences: engines/T12/RULINGS-T12.md, "Addendum 4", and
// src/engine/postgres/witness_tests.rs.
//
//   PG-E1-01  committed, and the sealed row: applied; recovery asked the status of the attempt's
//             transaction, whose id is on the record and is the marker row's
//   PG-E1-02  COMMIT never reached the server, and no row: not applied, "The database rolled this
//             attempt back"
//   PG-E1-03  the audit's live case: COMMIT never reached the server, the seal read from the server's
//             log and reused by the writer role: cannot decide, never applied (E2's words)
//   PG-E1-04  a forged row without a seal for a rolled-back attempt: cannot decide
//   PG-E1-05  committed, and the row removed: cannot decide, never "not applied"
//   PG-E1-06  committed, and the row written again by another transaction (G2): cannot decide
//   PG-E1-07  the attempt's transaction in progress: still settling (today's words), then decided
//   PG-E1-08  an id the server has not given out yet (G1): cannot decide, with its own sentence
//   PG-E1-09  the record cannot be saved before COMMIT: no COMMIT is sent
//   PG-G1-01  (Addendum 6, G1) the status statement refused: no verdict, nothing saved, could not ask
//   PG-G1-02  (G1) the audit's live case P2A-17: the writer cancels the status question: never applied
//   PG-G2-01  (G2) the audit's crash case P2A-18: the id given out again: cannot decide
//   PG-E4-01  the audit's live case of P2A-4: init --replace stops after its COMMIT with the column
//             lost before; the loss stays on record and no "Nothing was written" follows; and B1 as
//             Addendum 5 (F1) keeps it: the column lost, committed, no row: unknown
//
// Assumptions: ASSUMPTIONS.md, "Fourteenth round", Addendum 4.

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { chmodSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { Browser, connectAgent, decodeHtml, runCli, sleep, startServer, waitFor } from './helpers/chopmark.ts';
import { textTypes } from './helpers/cluster.ts';
import { PASSPHRASE, startScenario, tokenFrom, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id integer PRIMARY KEY, v text NOT NULL);
INSERT INTO t SELECT g, 'before ' || g FROM pg_catalog.generate_series(1, 40) g;
`;
const SERVE_ENV = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200', CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '60000' };
// How long a test waits for recovery. Each round visits every unknown change, and a change that
// cannot be decided stays unknown, so a round takes longer with each case of this file, and longer
// on a slower machine (a CI runner running six files at once). The waits end as soon as
// recovery has done what they wait for; nothing asserts how fast it was.
const RECOVERY_WAIT_MS = 60_000;

const LOOK = 'A person must look: rows that hold the after values do not prove that this change wrote them, and rows that hold other values do not prove that it did not.';
const CANNOT_DECIDE = 'Chopmark cannot decide this from the database';
const CANNOT_DECIDE_NEXT_STEP = 'Do not propose this change again. Tell the person that Chopmark cannot decide this from the database, and that a person must look: status_reason says what Chopmark found.';
const rolledBack = (xid: string) => `The database rolled this attempt back: Postgres reports its transaction ${xid} as aborted, and chopmark.applied holds no row for this change.`;
const inProgress = (xid: string) => `Postgres reports the transaction of Chopmark's attempt (${xid}) as still in progress, so whether it will commit is not known yet. Chopmark will ask again.`;
const abortedWithRow = (xid: string) => `Postgres reports the transaction of Chopmark's attempt (${xid}) as rolled back, but chopmark.applied holds a row for this change, which that transaction did not write. Chopmark left that row as it is. ${LOOK}`;
const committedNoRow = (xid: string) => `Postgres reports the transaction of Chopmark's attempt (${xid}) as committed, but chopmark.applied holds no row for this change: the row was removed, or that transaction id now names another transaction (after a failover or a restore). ${LOOK}`;
const LOST_NO_ROW = `chopmark.applied holds no row for this change, but that table was changed after this installation was sealed (it lost the column for Chopmark's seal), so a missing row proves nothing either way, and whether the change was written is not known. ${LOOK}`;
const STATUS_QUERY = 'SELECT pg_catalog.pg_xact_status($1::pg_catalog.xid8)::pg_catalog.text';
// Addendum 6 (G1 to G3): an error is not an answer; the row must be the attempt's own (its xmin, read
// with the row); no verdict rests on the seal alone.
const MARKER_READ = 'SELECT digest, xact_id, applied_at, mac, xmin::pg_catalog.text FROM chopmark.applied WHERE change_id = $1';
const couldNotAsk = (xid: string) => `Chopmark could not ask the database what became of the transaction of its attempt (${xid}), so whether the change was written is not known yet. Chopmark will ask again.`;
const future = (xid: string) => `Postgres has not yet given out the transaction id of Chopmark's attempt (${xid}), so the database is not in the state the attempt ran in (after a crash that lost recent work, a failover or a restore), and whether the change was written is not known. ${LOOK}`;
const committedOtherWriter = (xid: string, xmin: string) => `Postgres reports the transaction of Chopmark's attempt (${xid}) as committed, but the row chopmark.applied holds for this change was written by another transaction (${xmin}): the row was written again, or that transaction id now names another transaction (after a crash, a failover or a restore). Chopmark left that row as it is. ${LOOK}`;

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.t'], viaProxy: true, logStatements: true, serveEnv: SERVE_ENV });
});

after(async () => {
  await s?.stop();
});

const config = () => JSON.parse(readFileSync(join(s.dataDir, 'config.json'), 'utf8'));
const recordPath = (id: string) => join(s.dataDir, 'changes', `${id}.json`);
const record = (id: string) => JSON.parse(readFileSync(recordPath(id), 'utf8'));
const flat = (text: string) => text.replace(/’/g, "'").replace(/\s+/g, ' ');
const pageText = (html: string) => flat(decodeHtml(html.replace(/<[^>]*>/g, ' ')));
const sealOf = (id: string, digest: string) => createHmac('sha256', config().lockSecret).update(`chopmark marker\n${id}\n${digest}`).digest('hex');

async function propose(row: number): Promise<{ id: string; digest: string }> {
  const proposal = await s.agent.call('propose', { table: 'public.t', reason: 'Change v.', operations: [{ key: { id: String(row) }, set: { v: `after ${row}` } }] });
  return { id: proposal.change_id, digest: (await s.browser.changeJson(proposal.change_id)).digest };
}
const valueOf = async (row: number) => (await s.db.query('SELECT v FROM t WHERE id = $1', [row])).rows[0].v as string;
const xminOf = async (id: string) => (await s.db.query('SELECT xmin::pg_catalog.text AS x FROM chopmark.applied WHERE change_id = $1', [id])).rows[0]?.x as string;
const markerRows = async (id: string) => (await s.db.query('SELECT digest, mac, xact_id::text AS xact_id FROM chopmark.applied WHERE change_id = $1', [id])).rows;

async function asWriter(sql: string, params: unknown[]): Promise<void> {
  const writer = new pg.Client({ connectionString: config().writerUrl, types: textTypes });
  writer.on('error', () => {});
  await writer.connect();
  try {
    await writer.query(sql, params);
  } finally {
    await writer.end();
  }
}

/**
 * Approves a change of `row` and loses its COMMIT: `fault` 'drop-before' (it never reaches the
 * server, which then rolls the transaction back) or 'drop-after' (it commits; the reply is lost).
 * Recovery's first look at the marker table is paused; `then` runs meanwhile; then recovery goes on.
 */
async function lose(row: number, fault: 'drop-before' | 'drop-after', then: (id: string, digest: string) => Promise<void>, rounds = 3) {
  const { id, digest } = await propose(row);
  const logFrom = statSync(s.cluster.logFile).size;
  const committed = s.proxy!.arm('COMMIT', fault);
  const decided = s.browser.decide(id, 'approve', PASSPHRASE);
  await committed;
  const paused = s.proxy!.arm('LOCK TABLE chopmark.applied IN ACCESS SHARE MODE', 'pause');
  try {
    assert.equal((await decided).status, 303);
    await paused;
    assert.equal((await s.agent.call('status', { change_id: id })).status, 'unknown');
    await then(id, digest);
  } finally {
    if (s.proxy!.holding()) s.proxy!.release('forward');
  }
  const status = await waitFor(`${rounds} recovery rounds`, async () => {
    const st = await s.agent.call('status', { change_id: id });
    return st.status !== 'unknown' || (st.recovery && st.recovery.attempts >= rounds) ? st : undefined;
  }, RECOVERY_WAIT_MS);
  return { id, digest, status, xid: String(record(id).attempt?.transactionId ?? ''), logFrom };
}

/** Cannot decide (E2): the reason, the next step and the page say so, and nothing untrue. */
async function assertCannotDecide(id: string, status: any, said: string, commitSent: boolean, what: string): Promise<void> {
  assert.equal(status.status, 'unknown', `${what}: ${JSON.stringify(status).slice(0, 300)}`);
  assert.ok(flat(status.status_reason).includes(`${CANNOT_DECIDE}: ${said}`), `${what}: the reason is not "${CANNOT_DECIDE}: " and the ruled sentence:\n${status.status_reason}\nwanted:\n${said}`);
  assert.equal(status.next_step, CANNOT_DECIDE_NEXT_STEP, `${what}: the agent's next step`);
  // The receipt: none for a change that is not known to be written.
  assert.equal(status.receipt?.execution ?? null, null, `${what}: an unknown change has no receipt`);
  assert.equal((await s.browser.changeJson(id)).receipt?.execution ?? null, null, `${what}: the change's record has a receipt`);
  assert.doesNotMatch(status.status_reason.replace(/chopmark\.applied/g, ''), /\bapplied\b|Nothing was written/i, `${what}: ${status.status_reason}`);
  const page = pageText((await s.browser.get(s.browser.path(`/changes/${id}`))).text);
  for (const never of ['The database did not answer', 'did not answer after you approved', 'There is nothing to do', 'marks this change Applied or Not applied', 'until this settles', 'status will settle it']) {
    assert.ok(!page.includes(never), `${what}: the page says ${JSON.stringify(never)}`);
  }
  if (!commitSent) assert.ok(!page.includes('sent the commit'), `${what}: the timeline says the commit was sent; none was`);
  assert.ok(!page.includes('Chopmark receipt') && !page.includes('This receipt is the record'), `${what}: the page shows a receipt`);
  assert.ok(page.includes('Not known whether the rows were written') || page.includes(CANNOT_DECIDE), `${what}: the page does not say that Chopmark cannot decide`);
  const inbox = pageText((await s.browser.get(s.browser.path('/'))).text);
  assert.ok(!inbox.includes('There is nothing to do'), `${what}: the Inbox's line says there is nothing to do`);
}

// ---- the table, live --------------------------------------------------------------------------------

// Fails when: recovery does not ask Postgres for the attempt's transaction, or the attempt's transaction id is not the marker row's.
test('PG-E1-01 (E1): committed and the sealed row: applied; recovery asks the status of the attempt\'s transaction, whose id is on the record', async () => {
  const { id, digest, status, xid, logFrom } = await lose(2, 'drop-after', async () => {});
  assert.equal(status.status, 'applied', JSON.stringify(status).slice(0, 300));
  const rows = await markerRows(id);
  assert.equal(rows[0].mac, sealOf(id, digest));
  assert.match(xid, /^\d+$/, 'the attempt records its transaction id');
  assert.equal(rows[0].xact_id, xid, "the id on the record is the marker row's transaction");
  const log = readFileSync(s.cluster.logFile).subarray(logFrom).toString('utf8');
  assert.ok(log.includes(STATUS_QUERY), `recovery did not ask ${STATUS_QUERY}`);
  // Addendum 6, G2: the row is read with its xmin, which is the attempt's own transaction.
  assert.ok(log.includes(MARKER_READ), `recovery did not read ${MARKER_READ}`);
  assert.equal(await xminOf(id), xid, "the row's xmin is the attempt's transaction");
  // PostgreSQL 16 writes "parameters:" in the detail line, 17 and later "Parameters:" (Addendum 10, J2).
  assert.match(log, new RegExp(`DETAIL: {2}[Pp]arameters: \\$1 = '${xid}'`), "with the attempt's transaction id");
});

// Fails when: an attempt Postgres rolled back, with no row, is anything but "not applied", or its words do not say the database rolled it back.
test('PG-E1-02 (E1): COMMIT never reached the server, and no row: not applied, saying the database rolled the attempt back', async () => {
  const { id, status, xid } = await lose(3, 'drop-before', async () => {});
  assert.equal(status.status, 'not applied', JSON.stringify(status).slice(0, 300));
  assert.ok(flat(status.status_reason).includes(rolledBack(xid)), status.status_reason);
  assert.doesNotMatch(status.status_reason, /Nothing was written/);
  assert.equal(await valueOf(3), 'before 3');
  assert.deepEqual(await markerRows(id), []);
});

// Fails when: the seal read from the server's log, reused by the writer role beside a rolled-back attempt, makes the change "applied" (chopmark-fix9-default: "Applied. The reply to COMMIT was lost; recovery took the change lock and found the marker row.", and the row as before).
test('PG-E1-03 (E1, E2): the audit\'s live case: COMMIT never reached the server, the seal read from the log and reused by the writer: cannot decide, never applied', async () => {
  const { id, status, xid } = await lose(4, 'drop-before', async (id, digest) => {
    const log = readFileSync(s.cluster.logFile, 'utf8').split('\n');
    const detail = log.filter((l) => l.includes(`$1 = '${id}'`) && /\$4 = '[0-9a-f]{64}'/.test(l)).at(-1);
    const seal = /\$4 = '([0-9a-f]{64})'/.exec(detail ?? '')?.[1];
    assert.ok(seal, 'the seal is in the server log (log_statement with parameters)');
    assert.equal(seal, sealOf(id, digest));
    await asWriter('INSERT INTO chopmark.applied (change_id, digest, approver, mac) VALUES ($1, $2, $3, $4)', [id, digest, 'forger', seal]);
  });
  await assertCannotDecide(id, status, abortedWithRow(xid), true, 'a reused seal');
  assert.equal(await valueOf(4), 'before 4', 'nothing was written');
});

// Fails when: a forged row beside a rolled-back attempt is taken for anything but "cannot decide".
test('PG-E1-04 (E1): a forged row without a seal beside a rolled-back attempt: cannot decide', async () => {
  const { id, status, xid } = await lose(5, 'drop-before', async (id, digest) => {
    await asWriter('INSERT INTO chopmark.applied (change_id, digest, approver) VALUES ($1, $2, $3)', [id, digest, 'forger']);
  });
  await assertCannotDecide(id, status, abortedWithRow(xid), true, 'a forged row');
  assert.equal(await valueOf(5), 'before 5');
});

// Fails when: a committed attempt whose row was removed reads "not applied" (0.3.0's rule: "... Nothing was written.").
test('PG-E1-05 (E1): committed, and the row removed: cannot decide, never "not applied"', async () => {
  const { id, status, xid } = await lose(6, 'drop-after', async (id) => {
    await s.db.query('DELETE FROM chopmark.applied WHERE change_id = $1', [id]);
  });
  await assertCannotDecide(id, status, committedNoRow(xid), true, 'the row removed');
  assert.equal(await valueOf(6), 'after 6', 'the change was written');
});

// Fails when: a committed attempt beside a row changed by another transaction is decided either way.
test('PG-E1-06 (E1, G2): committed, and its row written again by another transaction (no seal, or another change\'s): cannot decide, naming the other transaction', async () => {
  const other = (await s.db.query('SELECT mac FROM chopmark.applied WHERE mac IS NOT NULL LIMIT 1')).rows[0]?.mac ?? 'ab'.repeat(32);
  let row = 7;
  for (const [what, mac] of [
    ['no seal', null],
    ["another change's seal", other],
  ] as const) {
    let xmin = '';
    const { id, status, xid } = await lose(row, 'drop-after', async (id) => {
      // An UPDATE writes a new version of the row: its xmin is the updating transaction.
      await s.db.query('UPDATE chopmark.applied SET mac = $2 WHERE change_id = $1', [id, mac]);
      xmin = await xminOf(id);
    });
    assert.notEqual(xmin, xid);
    await assertCannotDecide(id, status, committedOtherWriter(xid, xmin), true, what);
    row++;
  }
});

// Fails when: a transaction in progress is decided, or the still-settling words are not today's, or recovery does not ask again.
test('PG-E1-07 (E1, E2): the attempt\'s transaction in progress: still settling with today\'s words, and decided once it ends', async () => {
  const open = await s.cluster.connect('app');
  try {
    await open.query('BEGIN');
    const xid = (await open.query('SELECT pg_catalog.pg_current_xact_id()::text AS x')).rows[0].x as string;
    const { id, status } = await lose(10, 'drop-after', async (id) => {
      // The record's attempt names a transaction that is still open (as after a failover, or by hand).
      const r = record(id);
      r.attempt.transactionId = xid;
      writeFileSync(recordPath(id), JSON.stringify(r, null, 2) + '\n', { mode: 0o600 });
    });
    assert.equal(status.status, 'unknown', JSON.stringify(status).slice(0, 300));
    assert.ok(flat(status.status_reason).includes(inProgress(xid)), status.status_reason);
    assert.ok(!status.status_reason.includes(CANNOT_DECIDE), 'still settling is not "cannot decide"');
    assert.match(status.next_step, /status will settle it/, 'still settling: the next step is today\'s');
    const page = pageText((await s.browser.get(s.browser.path(`/changes/${id}`))).text);
    assert.ok(page.includes('Checking whether this was written'), 'still settling: the page is today\'s');
    await open.query('ROLLBACK');
    const after = await waitFor('recovery to decide once the transaction ended', async () => {
      const st = await s.agent.call('status', { change_id: id });
      return st.status_reason.includes(CANNOT_DECIDE) ? st : undefined;
    }, RECOVERY_WAIT_MS);
    await assertCannotDecide(id, after, abortedWithRow(xid), true, 'the transaction it names rolled back');
  } finally {
    await open.query('ROLLBACK').catch(() => {});
    await open.end();
  }
});

// Fails when: an id the server has not given out yet is taken for "not available" and the seal decides (chopmark-fix9-default and fix10: "applied"; Addendum 5, F3 is replaced by Addendum 6, G1).
test('PG-E1-08 (E1, G1): an id the server has not given out yet: cannot decide, saying the database is not in the state the attempt ran in', async () => {
  const xid = '999999999999';
  const { id, status } = await lose(11, 'drop-after', async (id) => {
    const r = record(id);
    r.attempt.transactionId = xid;
    writeFileSync(recordPath(id), JSON.stringify(r, null, 2) + '\n', { mode: 0o600 });
  });
  await assertCannotDecide(id, status, future(xid), true, 'an id in the future');
});

// Fails when: COMMIT is sent for a transaction whose id is not on the attempt's record.
test('PG-E1-09 (E1): when the record cannot be saved before COMMIT, no COMMIT is sent', async () => {
  const { id } = await propose(12);
  const logFrom = statSync(s.cluster.logFile).size;
  const changes = join(s.dataDir, 'changes');
  // The approval is saved first; the apply is held at its first lock of the marker table, and only
  // then can no record be saved, so the attempt cannot be saved before COMMIT.
  const held = s.proxy!.arm('LOCK TABLE chopmark.applied IN ROW EXCLUSIVE MODE', 'pause');
  const decided = s.browser.decide(id, 'approve', PASSPHRASE);
  await held;
  chmodSync(changes, 0o500);
  try {
    s.proxy!.release('forward');
    await decided;
  } finally {
    chmodSync(changes, 0o700);
  }
  const log = readFileSync(s.cluster.logFile).subarray(logFrom).toString('utf8').split('\n');
  // The apply's session, by the process id the server's log prefix gives ("[pid]").
  const insert = log.find((l) => l.includes('DETAIL:') && l.includes(`$1 = '${id}'`) && /\$4 = '[0-9a-f]{64}'/.test(l));
  const pid = /\[(\d+)\]/.exec(insert ?? '')?.[1];
  assert.ok(pid, 'the apply reached its marker row (the INSERT with the seal is in the log)');
  const ofApply = log.filter((l) => l.includes(`[${pid}]`));
  assert.ok(!ofApply.some((l) => /LOG: {2}(statement|execute [^:]*): COMMIT\b/.test(l)), `COMMIT was sent though the attempt could not be saved:\n${ofApply.slice(-6).join('\n')}`);
  assert.equal(await valueOf(12), 'before 12');
  assert.deepEqual(await markerRows(id), []);
});

// ---- Addendum 6, G1: an error is not an answer ---------------------------------------------------------

const REVOKE = 'REVOKE EXECUTE ON FUNCTION pg_catalog.pg_xact_status(pg_catalog.xid8) FROM PUBLIC';
const GRANT = 'GRANT EXECUTE ON FUNCTION pg_catalog.pg_xact_status(pg_catalog.xid8) TO PUBLIC';

/** The seal of `id`'s marker INSERT, read from the server's log as the audit read it. */
function sealFromLog(id: string): string {
  const log = readFileSync(s.cluster.logFile, 'utf8').split('\n');
  const detail = log.filter((l) => l.includes(`$1 = '${id}'`) && /\$4 = '[0-9a-f]{64}'/.test(l)).at(-1);
  const seal = /\$4 = '([0-9a-f]{64})'/.exec(detail ?? '')?.[1];
  assert.ok(seal, 'the seal is in the server log (log_statement with parameters)');
  return seal;
}

const settledPart = (r: any) => JSON.stringify({ status: r.status, statusReason: r.statusReason, history: r.history });

// Fails when: an error from the status statement is taken for an answer, a verdict is saved, or the change does not say that Chopmark could not ask (chopmark-fix10-default: the error is "not available", the seal alone decides: "applied").
test('PG-G1-01 (G1): the status statement refused (no right to run it): no verdict, nothing saved, still settling with words that say Chopmark could not ask; once it can ask, it decides', async () => {
  const { id, digest } = await propose(14);
  const committed = s.proxy!.arm('COMMIT', 'drop-before');
  const decided = s.browser.decide(id, 'approve', PASSPHRASE);
  await committed;
  const paused = s.proxy!.arm('LOCK TABLE chopmark.applied IN ACCESS SHARE MODE', 'pause');
  let before: any;
  try {
    assert.equal((await decided).status, 303);
    await paused;
    await asWriter('INSERT INTO chopmark.applied (change_id, digest, approver, mac) VALUES ($1, $2, $3, $4)', [id, digest, 'forger', sealFromLog(id)]);
    // Every status question now fails with an error (42501), round after round.
    await s.db.query(REVOKE);
    before = record(id);
  } finally {
    if (s.proxy!.holding()) s.proxy!.release('forward');
  }
  const xid = String(before.attempt?.transactionId ?? '');
  assert.match(xid, /^\d+$/);
  try {
    let last: any;
    const t0 = Date.now();
    // At least 4 s of rounds that cannot ask, and on until a round has reached this change (a
    // round visits every unknown change, one after another; see RECOVERY_WAIT_MS).
    const saysCouldNotAsk = () => flat(last?.status_reason ?? '').includes(couldNotAsk(xid));
    while (Date.now() - t0 < 4000 || (!saysCouldNotAsk() && Date.now() - t0 < RECOVERY_WAIT_MS)) {
      last = await s.agent.call('status', { change_id: id });
      assert.notEqual(last.status, 'applied', `the seal alone decided while Chopmark could not ask: ${JSON.stringify(last).slice(0, 300)}`);
      await sleep(150);
    }
    assert.equal(last.status, 'unknown', JSON.stringify(last).slice(0, 300));
    assert.ok(flat(last.status_reason).includes(couldNotAsk(xid)), `the words do not say that Chopmark could not ask: ${last.status_reason}`);
    assert.ok(!last.status_reason.includes(CANNOT_DECIDE), 'could not ask is still settling, not "cannot decide"');
    assert.match(last.next_step, /status will settle it/, "still settling: the next step is today's");
    const page = pageText((await s.browser.get(s.browser.path(`/changes/${id}`))).text);
    assert.ok(page.includes(couldNotAsk(xid)), 'the page does not say that Chopmark could not ask');
    assert.equal(settledPart(record(id)), settledPart(before), 'something was saved while Chopmark could not ask');
  } finally {
    await s.db.query(GRANT);
  }
  const decidedNow = await waitFor('a verdict once Chopmark can ask', async () => {
    const st = await s.agent.call('status', { change_id: id });
    return st.status !== 'unknown' || st.status_reason.includes(CANNOT_DECIDE) ? st : undefined;
  }, RECOVERY_WAIT_MS);
  await assertCannotDecide(id, decidedNow, abortedWithRow(xid), true, 'once it can ask');
  assert.equal(await valueOf(14), 'before 14');
});

// Fails when: the writer role, cancelling recovery's status question again and again, makes a replayed seal read "applied" (audit P2A-17, shown live on chopmark-fix10-default: 398 cancels, then "applied" with row 2 as before).
test('PG-G1-02 (G1): the audit\'s live case: the writer role cancels recovery\'s status question for 20 s while a replayed seal sits in the row: never applied', async () => {
  const { id, status, xid } = await lose(15, 'drop-before', async (id, digest) => {
    await asWriter('INSERT INTO chopmark.applied (change_id, digest, approver, mac) VALUES ($1, $2, $3, $4)', [id, digest, 'forger', sealFromLog(id)]);
  });
  await assertCannotDecide(id, status, abortedWithRow(xid), true, 'before the cancels');
  const writer = new pg.Client({ connectionString: config().writerUrl, types: textTypes });
  writer.on('error', () => {});
  let notice = '';
  writer.on('notice', (n: { message?: string }) => {
    notice = n.message ?? '';
  });
  await writer.connect();
  let cancelling = true;
  const loop = writer
    .query(
      `DO $$
DECLARE t0 timestamptz := pg_catalog.clock_timestamp(); p int; n int := 0;
BEGIN
  WHILE pg_catalog.clock_timestamp() < t0 + interval '20 seconds' LOOP
    PERFORM pg_catalog.pg_stat_clear_snapshot();
    FOR p IN SELECT a.pid FROM pg_catalog.pg_stat_activity a
              WHERE a.usename = current_user AND a.pid <> pg_catalog.pg_backend_pid() AND a.state = 'active' AND a.query LIKE '%pg_xact_status%' LOOP
      PERFORM pg_catalog.pg_cancel_backend(p); n := n + 1;
    END LOOP;
  END LOOP;
  RAISE NOTICE 'cancels sent: %', n;
END $$`,
    )
    .finally(() => {
      cancelling = false;
    });
  try {
    while (cancelling) {
      const st = await s.agent.call('status', { change_id: id });
      assert.notEqual(st.status, 'applied', `a cancelled status question let the seal decide: ${JSON.stringify(st).slice(0, 300)}`);
      await sleep(250);
    }
    await loop;
  } finally {
    await loop.catch(() => {});
    await writer.end().catch(() => {});
  }
  const sent = Number(/cancels sent: (\d+)/.exec(notice)?.[1] ?? '0');
  assert.ok(sent > 0, `the writer cancelled no status question (${notice}): the case did not run`);
  // A round that was cancelled last leaves "could not ask" until the next round reaches this change.
  await sleep(1500);
  const after = await waitFor('a round after the cancels', async () => {
    const st = await s.agent.call('status', { change_id: id });
    return st.status !== 'unknown' || st.status_reason.includes(CANNOT_DECIDE) ? st : undefined;
  }, RECOVERY_WAIT_MS);
  await assertCannotDecide(id, after, abortedWithRow(xid), true, `after ${sent} cancels`);
  assert.equal(await valueOf(15), 'before 15');
});

// ---- E4: the loss of the column stays on record --------------------------------------------------------

// Fails when: an init --replace that stops after its COMMIT forgets that the column was lost, and a committed change whose row went with it reads "Not applied ... Nothing was written." (shown live on chopmark-fix9-default, audit P2A-4).
test('PG-E4-01 (E4): init --replace stops after its COMMIT, with the column lost before: the loss stays on record and no "Nothing was written" follows', async () => {
  const { id, status: whileLost } = await lose(13, 'drop-after', async (id) => {
    await s.db.query('DELETE FROM chopmark.applied WHERE change_id = $1', [id]);
    await s.db.query('ALTER TABLE chopmark.applied DROP COLUMN mac');
  });
  // B1, as Addendum 5 (F1) keeps it: the column lost, the attempt's transaction committed, no row:
  // unknown (checked in full at the end, after the E4 checks).
  assert.equal(whileLost.status, 'unknown', `the column lost, committed, no row: ${JSON.stringify(whileLost).slice(0, 300)}`);
  assert.ok(flat(whileLost.status_reason).includes(LOST_NO_ROW), whileLost.status_reason);
  assert.equal(await valueOf(13), 'after 13');
  await s.agent.close().catch(() => {});
  await s.server.stop();
  const hba = join(s.cluster.dir, 'data', 'pg_hba.conf');
  const original = readFileSync(hba, 'utf8');
  writeFileSync(hba, 'host all chopmark_reader 127.0.0.1/32 reject\n' + original);
  await s.db.query('SELECT pg_catalog.pg_reload_conf()');
  const proxied = s.appUrl.replace(`:${s.cluster.port}/`, `:${s.proxy!.port}/`);
  const args = ['init', '--dir', s.dataDir, '--replace', '--tables', 'public.t', '--port', String(s.port), '--approver', 'test reviewer', '--client', 'claude', '--client-config', join(s.projectDir, '.mcp.json'), '--apply'];
  try {
    const first = await runCli(args, { cwd: s.projectDir, env: { CHOPMARK_DATABASE_URL: proxied, CHOPMARK_PASSPHRASE: PASSPHRASE } });
    assert.notEqual(first.code, 0, 'the reader cannot log in, so init stops after its COMMIT');
  } finally {
    writeFileSync(hba, original);
    await s.db.query('SELECT pg_catalog.pg_reload_conf()');
  }
  assert.equal(config().markerSealed, true);
  assert.ok(typeof config().markerLostAt === 'string', 'the loss is on record before init changes the table');
  const second = await runCli(args, { cwd: s.projectDir, env: { CHOPMARK_DATABASE_URL: proxied, CHOPMARK_PASSPHRASE: PASSPHRASE } });
  assert.equal(second.code, 0, second.stdout + second.stderr);
  assert.ok(typeof config().markerLostAt === 'string', 'still on record');
  s.token = tokenFrom(s.projectDir);
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port, env: SERVE_ENV });
  s.agent = await connectAgent(s.server.base, s.token);
  s.browser = await Browser.unlocked(s.port, PASSPHRASE);
  const status = await waitFor('two recovery rounds', async () => {
    const st = await s.agent.call('status', { change_id: id });
    return st.status !== 'unknown' || (st.recovery && st.recovery.attempts >= 2) ? st : undefined;
  });
  assert.doesNotMatch(JSON.stringify(status), /Nothing was written/, 'a change that was written reads "Nothing was written"');
  await assertCannotDecide(id, status, LOST_NO_ROW, true, 'after the interrupted init --replace');
  await assertCannotDecide(id, whileLost, LOST_NO_ROW, true, 'the column lost, committed, no row');
});


// ---- Addendum 6, G2: the row must be the attempt's own ---------------------------------------------------

// Fails when: a transaction id given out again after a crash, committed by an unrelated transaction, with a row carrying the logged seal written by yet another transaction, reads "applied" (audit P2A-18, shown live on chopmark-fix10-default: "applied", row 5 as before).
test('PG-G2-01 (G2): the audit\'s crash case: the attempt\'s id given out again and committed by another transaction, and a row with the right seal written by the writer: cannot decide, naming the writer\'s transaction', async () => {
  // Keep the attempt's work in the server's memory until the crash: no timed write of the WAL.
  await s.db.query("ALTER SYSTEM SET wal_writer_delay = '10s'");
  await s.db.query('SELECT pg_catalog.pg_reload_conf()');
  const { id, digest } = await propose(20);
  const held = s.proxy!.arm('COMMIT', 'hold');
  const decided = s.browser.decide(id, 'approve', PASSPHRASE);
  await held;
  s.cluster.crashAndRestart();
  const paused = s.proxy!.arm('LOCK TABLE chopmark.applied IN ACCESS SHARE MODE', 'pause');
  await decided.catch(() => {});
  await s.db.end().catch(() => {});
  s.db = await s.cluster.connect('app');
  const xid = String(record(id).attempt?.transactionId ?? '');
  assert.match(xid, /^\d+$/, 'the attempt was saved before COMMIT');
  let xmin = '';
  try {
    await paused;
    const first = await s.db.query('SELECT pg_catalog.pg_xact_status($1::pg_catalog.xid8)::pg_catalog.text AS s', [xid]).then(
      (r: any) => String(r.rows[0].s),
      (e: Error) => `error: ${e.message}`,
    );
    assert.match(first, /is in the future/, `the crash did not lose the attempt's work, so its id cannot be given out again (the case's condition): ${first}`);
    // Ids are given out until the attempt's id is given out again and committed, in an unrelated transaction.
    for (let i = 0; i < 200_000; i++) {
      const got = (await s.db.query('SELECT pg_catalog.pg_current_xact_id()::text AS x')).rows[0].x as string;
      if (BigInt(got) >= BigInt(xid)) break;
    }
    assert.equal((await s.db.query('SELECT pg_catalog.pg_xact_status($1::pg_catalog.xid8)::pg_catalog.text AS s', [xid])).rows[0].s, 'committed');
    // The writer sets every column it may: also xact_id to the attempt's id, where it is allowed to.
    const seal = sealFromLog(id);
    await asWriter('INSERT INTO chopmark.applied (change_id, digest, approver, mac, xact_id) VALUES ($1, $2, $3, $4, $5::pg_catalog.xid8)', [id, digest, 'forger', seal, xid]).catch(async (e: { code?: string }) => {
      if (e.code !== '42501') throw e;
      await asWriter('INSERT INTO chopmark.applied (change_id, digest, approver, mac) VALUES ($1, $2, $3, $4)', [id, digest, 'forger', seal]);
    });
    xmin = await xminOf(id);
    assert.notEqual(xmin, xid, "the writer's row is its own transaction's");
  } finally {
    if (s.proxy!.holding()) s.proxy!.release('forward');
    await s.db.query('ALTER SYSTEM RESET wal_writer_delay').catch(() => {});
    await s.db.query('SELECT pg_catalog.pg_reload_conf()').catch(() => {});
  }
  const status = await waitFor('a verdict on the change', async () => {
    const st = await s.agent.call('status', { change_id: id });
    return st.status !== 'unknown' || st.status_reason.includes(CANNOT_DECIDE) || (st.recovery && st.recovery.attempts >= 3) ? st : undefined;
  }, RECOVERY_WAIT_MS);
  await assertCannotDecide(id, status, committedOtherWriter(xid, xmin), true, 'the id given out again');
  assert.equal(await valueOf(20), 'before 20', 'nothing was written');
});
