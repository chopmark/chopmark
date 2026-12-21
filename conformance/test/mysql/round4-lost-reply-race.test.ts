// Ruling B6 (M6-rulings.md, Addendum; code review R6b-18): the lock-free read is proven live, not
// by a unit test that can only pass.
//
// Recovery reads the change's marker row FOR SHARE (which waits out the apply's own transaction),
// then reads the change's rows with no row lock (ruling R3-4). That is only sound if a commit is
// visible to a plain read made right after the marker's FOR SHARE read returns. Three cases:
//
//   MY-R4-RACE-01  the direct probe, on this server (MySQL itself, no Chopmark): an "apply" holds an
//                  uncommitted marker row and row write; a "recovery" session, in recovery's own
//                  statement order and isolation level (read from fix3's general log, pinned by
//                  MY-R4-RACE-02), waits on the marker row FOR SHARE; the apply commits; recovery
//                  reads the row the instant the FOR SHARE returns. 2,000 times in recovery's order,
//                  1,000 times with the two statements in one packet (no round trip between them):
//                  never the old value. And the counter-fact: under REPEATABLE READ with a plain
//                  read earlier in the transaction, the row read is stale every time.
//   MY-R4-RACE-02  recovery's round, read from the writer's general log: READ COMMITTED set before
//                  its transaction and never another level; the marker's FOR SHARE read before the
//                  rows' read, in one transaction.
//   MY-R4-RACE-03  the lost-reply history many times, recovery (a round every 100 ms) racing the
//                  release of COMMIT, in both worlds. The COMMIT is held at the proxy with the
//                  client's side closed (Chopmark: unknown at once); then, by turns:
//                    forward-at-once            COMMIT reaches MySQL in the same instant;
//                    forward-at-marker-read     ... the moment a recovery round's FOR SHARE read of
//                                               this change's marker row passes the proxy (plus 0 to
//                                               3 ms), so the round is waiting on the row when the
//                                               commit lands;
//                    forward-random             ... after 0 to 30 ms;
//                    drop                       COMMIT is never delivered (the session is closed
//                                               after 0 to 150 ms).
//                  Which world an iteration ended in is read from the database (the marker row and
//                  the row's value), never assumed: a build that ends the apply's session after an
//                  unknown COMMIT (ruling R4-4) can turn a late "forward" into "never delivered".
//                  Every iteration: the final verdict is the true one, and the status history never
//                  holds a false one ("not applied" for a change that committed, "applied" for one
//                  that did not). At the end every row and marker is read once more against the
//                  verdicts (a commit that landed after a verdict would show there).
//
// Ruling R12 of the owner's decisions (21 December 2026; audit M7): on MySQL a marker row is no
// proof after an unknown COMMIT, so the true outcome of the committed world is now "cannot decide"
// (unknown, saying so), never "applied"; before R12 it was "applied". The world where COMMIT never
// arrived is "not applied", as before. RACE-02 settles "cannot decide" for the same reason.
//
// Measured by the helper of T7 before writing (scratchpad engines/T7/h/probe-b6.mjs, .out and
// -20000.out, MySQL 26.10, binary log on, sync at commit): READ COMMITTED 0 stale reads in
// 2,500 + 20,000 (recovery's order), 0 in 2,500 + 20,000 (one packet), 0 in 2,500 with a plain read
// of the row itself earlier; REPEATABLE READ with a plain read first: 2,500 stale of 2,500;
// REPEATABLE READ with no earlier plain read: 0 of 2,500.
//
// Assumptions: A32, A-R3-12, A-R7-W9, A-R7-W10 (ASSUMPTIONS.md, "Seventh round").

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { sleep, waitFor } from '../helpers/chopmark.ts';
import { generalLogOf, markers } from './helpers/inspect.ts';
import { within } from './helpers/narrow.ts';
import { carriesId, isMarkerRead, isRowRead, threadsOf } from './helpers/round4-write.ts';
import { CANNOT, NO_PROOF, SEALED } from './helpers/no-witness.ts';
import { PASSPHRASE, startMysqlScenario, statuses, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const ROWS = 900;
const SCHEMA = `
CREATE TABLE race (id INT PRIMARY KEY, v VARCHAR(20) NOT NULL) ENGINE=InnoDB;
CREATE TABLE b6_applied (change_id VARCHAR(64) PRIMARY KEY, digest CHAR(64) NOT NULL) ENGINE=InnoDB;
CREATE TABLE b6_installation (only_row INT PRIMARY KEY, id CHAR(36) NOT NULL) ENGINE=InnoDB;
CREATE TABLE b6_m (id INT PRIMARY KEY, v VARCHAR(60) NOT NULL) ENGINE=InnoDB;
INSERT INTO b6_installation VALUES (1, 'inst');
INSERT INTO b6_applied VALUES ('mark-1', 'markdigest');
INSERT INTO b6_m VALUES (1, 'start');
SET SESSION cte_max_recursion_depth = 10000;
INSERT INTO race WITH RECURSIVE r (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < ${ROWS}) SELECT n, 'o' FROM r;
`;
const ENV = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '100', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '1000' };

let s: MysqlScenario;

before(async () => {
  // Addendum 2, C6: the server's own default is REPEATABLE READ (MySQL's, set here in words): recovery must set READ COMMITTED itself.
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.race'], viaProxy: true, serveEnv: ENV, serverArgs: ['--transaction-isolation=REPEATABLE-READ'] });
  assert.equal(await s.db.value('SELECT @@global.transaction_isolation'), 'REPEATABLE-READ');
});

after(async () => {
  if (s?.proxy?.holding()) s.proxy.release('drop');
  await s?.stop();
});

interface ProbeCount {
  fresh: number;
  stale: number;
  noMarker: number;
}

/**
 * The probe: `n` times, an apply session inserts a marker row and updates the row (uncommitted);
 * a recovery session, under `isolation`, optionally after a plain read earlier in its transaction,
 * reads the marker row FOR SHARE (it waits); the apply commits after 0 to 3 ms (every fourth time
 * with no wait); the row is then read with no lock. `tight`: the FOR SHARE read and the row read
 * travel in one packet.
 */
async function probe(n: number, isolation: 'READ COMMITTED' | 'REPEATABLE READ', options: { exact?: boolean; earlier?: boolean; tight?: boolean }): Promise<ProbeCount> {
  const apply = await s.mysql.root('app');
  const rec = await s.mysql.root('app');
  const count: ProbeCount = { fresh: 0, stale: 0, noMarker: 0 };
  const tag = `${isolation === 'READ COMMITTED' ? 'rc' : 'rr'}${options.tight ? 't' : ''}${options.earlier ? 'e' : ''}-${Date.now()}`;
  try {
    await rec.exec('SET SESSION innodb_lock_wait_timeout = 10');
    let last = (await rec.value('SELECT v FROM b6_m WHERE id = 1'))!;
    for (let i = 0; i < n; i++) {
      const id = `${tag}-${i}`;
      const next = `${tag}-v${i}`.slice(-58);
      await apply.exec('START TRANSACTION');
      await apply.exec(`INSERT INTO b6_applied (change_id, digest) VALUES ('${id}', 'd')`);
      await apply.exec(`UPDATE b6_m SET v = '${next}' WHERE id = 1`);
      // Recovery's own order (MY-R4-RACE-02): the level, the transaction, the touches, a plain
      // read of another table, the mark FOR SHARE, the marker FOR SHARE, the touch, the rows.
      await rec.exec(`SET TRANSACTION ISOLATION LEVEL ${isolation}`);
      await rec.exec('START TRANSACTION READ ONLY');
      if (options.exact) {
        await rec.rows('SELECT 1 FROM b6_applied WHERE FALSE');
        await rec.rows('SELECT 1 FROM b6_installation WHERE FALSE');
      }
      if (options.exact || options.earlier) await rec.rows('SELECT id FROM b6_installation WHERE only_row = 1');
      if (options.exact) await rec.rows("SELECT digest FROM b6_applied WHERE change_id = 'mark-1' FOR SHARE");
      let markerRows: number;
      let seen: string;
      if (options.tight) {
        const both = rec.raw.query({ sql: `SELECT digest FROM b6_applied WHERE change_id = '${id}' FOR SHARE; SELECT v FROM b6_m WHERE id = 1`, rowsAsArray: true }) as unknown as Promise<[Buffer[][][]]>;
        if (i % 4 !== 0) await sleep(Math.random() * 3);
        const committed = apply.exec('COMMIT');
        const [sets] = await within(20_000, 'the probe\'s two reads', both);
        await committed;
        markerRows = sets[0]!.length;
        seen = sets[1]![0]![0]!.toString();
      } else {
        const marker = rec.rows(`SELECT digest FROM b6_applied WHERE change_id = '${id}' FOR SHARE`);
        if (i % 4 !== 0) await sleep(Math.random() * 3);
        const committed = apply.exec('COMMIT');
        markerRows = (await within(20_000, 'the probe\'s FOR SHARE read', marker)).length;
        if (options.exact) await rec.rows('SELECT 1 FROM b6_m WHERE FALSE');
        seen = (await rec.value('SELECT v FROM b6_m WHERE id = 1'))!;
        await committed;
      }
      await rec.exec('ROLLBACK');
      if (markerRows === 0) count.noMarker++;
      else if (seen === next) count.fresh++;
      else if (seen === last) count.stale++;
      else assert.fail(`the row held ${seen}, neither the value before (${last}) nor after (${next})`);
      last = next;
    }
  } finally {
    await apply.end();
    await rec.end();
  }
  return count;
}

// Fails when: on this MySQL a plain read made right after the marker's FOR SHARE read returns can still see the row as it was before the commit (then recovery's lock-free read can give a false verdict, and R3-4 must go back to a locking read).
test('MY-R4-RACE-01 (the probe, MySQL itself): under READ COMMITTED a plain read made right after the marker row\'s FOR SHARE read returns always sees the commit that read waited for; under REPEATABLE READ with a plain read first it never does', async () => {
  assert.equal(await s.db.value('SELECT @@global.transaction_isolation'), 'REPEATABLE-READ', 'the server\'s own default is REPEATABLE READ, so the level recovery sets matters');
  assert.equal(await s.db.value('SELECT @@global.log_bin'), '1', 'the binary log is on (a commit goes through the two-phase path)');
  const exact = await probe(2000, 'READ COMMITTED', { exact: true });
  assert.deepEqual(exact, { fresh: 2000, stale: 0, noMarker: 0 }, `READ COMMITTED, recovery's order: ${JSON.stringify(exact)}`);
  const tight = await probe(1000, 'READ COMMITTED', { tight: true });
  assert.deepEqual(tight, { fresh: 1000, stale: 0, noMarker: 0 }, `READ COMMITTED, both reads in one packet: ${JSON.stringify(tight)}`);
  // The counter-fact that makes the level matter: a snapshot taken by an earlier plain read hides the commit.
  const repeatable = await probe(300, 'REPEATABLE READ', { earlier: true });
  assert.deepEqual(repeatable, { fresh: 0, stale: 300, noMarker: 0 }, `REPEATABLE READ with a plain read first: ${JSON.stringify(repeatable)}`);
});

/** Proposes an update of one row of app.race and returns the change id. */
async function proposeRow(row: number): Promise<string> {
  const p = await s.agent.call('propose', { table: 'app.race', reason: 'Race.', operations: [{ key: { id: String(row) }, set: { v: `n${row}` } }] });
  assert.equal(p.status, 'pending');
  return p.change_id;
}

// Fails when: recovery reads the rows under REPEATABLE READ (a snapshot from an earlier plain read: MY-R4-RACE-01's counter-fact), reads them before the marker row, or in another transaction than the marker's FOR SHARE read.
// Ruling R12: before it, this case expected the change to settle "applied".
test('MY-R4-RACE-02 (R12): recovery\'s round in the general log: READ COMMITTED set before its transaction and no other level; the marker row read FOR SHARE before the rows, in one transaction; the change "cannot decide", never applied', async () => {
  const id = await proposeRow(ROWS);
  const mark = (await generalLogOf(s.db, WRITER)).length;
  const fired = s.proxy!.arm('COMMIT', 'drop-after');
  assert.equal((await within(20_000, 'the approve response', s.browser.decide(id, 'approve', PASSPHRASE))).status, 303);
  assert.match(await within(5000, 'the fault', fired), /dropped the reply to COMMIT/);
  const settled = await waitFor('recovery to say it cannot decide the change, or to settle it', async () => {
    const x = await s.agent.call('status', { change_id: id });
    if (x.status === 'unknown' && String(x.status_reason).includes(CANNOT)) return x;
    return x.status === 'unknown' || x.status === 'approved' ? undefined : x;
  }, 30_000, 20);
  assert.equal(settled.status, 'unknown', `R12: never "applied" after an unknown COMMIT: ${settled.status}: ${settled.status_reason}`);
  assert.deepEqual(statuses(settled), ['pending', 'approved', 'unknown']);
  assert.ok(String(settled.status_reason).includes(SEALED) && String(settled.status_reason).includes(NO_PROOF), `what Chopmark found, as R12 says it: ${settled.status_reason}`);
  const window = (await generalLogOf(s.db, WRITER)).slice(mark);
  const rounds = [...threadsOf(window).values()].filter((own) => own.some((e) => isMarkerRead(e.argument, id)) && !own.some((e) => /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(e.argument)));
  assert.ok(rounds.length >= 1, 'a recovery round for the change is in the writer\'s general log');
  for (const own of rounds) {
    const sql = own.map((e) => e.argument);
    const shown = sql.map((q) => q.replace(/\s+/g, ' ').slice(0, 80)).join(' | ');
    const level = sql.findIndex((q) => /^\s*SET\s+(SESSION\s+)?TRANSACTION\s+ISOLATION\s+LEVEL\s+READ\s+COMMITTED\b/i.test(q));
    const begin = sql.findIndex((q) => /^\s*(START\s+TRANSACTION|BEGIN)\b/i.test(q));
    const marker = sql.findIndex((q) => isMarkerRead(q, id));
    const rows = sql.findIndex((q) => isRowRead(q, 'race'));
    assert.ok(level >= 0 && begin > level, `READ COMMITTED is set before the transaction starts: ${shown}`);
    assert.ok(!sql.some((q) => /ISOLATION\s+LEVEL\s+(REPEATABLE\s+READ|SERIALIZABLE|READ\s+UNCOMMITTED)/i.test(q) || /transaction_isolation\s*=/i.test(q)), `no other isolation level in the round: ${shown}`);
    assert.ok(marker > begin, `the marker row is read FOR SHARE inside the transaction: ${shown}`);
    if (rows >= 0) {
      assert.ok(rows > marker, `the rows are read after the marker row: ${shown}`);
      assert.ok(!sql.slice(begin + 1, rows).some((q) => /^\s*(COMMIT|ROLLBACK|START\s+TRANSACTION|BEGIN)\b/i.test(q)), `one transaction from the marker read to the rows: ${shown}`);
      assert.doesNotMatch(sql[rows]!, /\bFOR\s+(SHARE|UPDATE)\b|LOCK\s+IN\s+SHARE\s+MODE/i, 'the rows are read with no row lock (R3-4)');
    }
  }
  assert.ok(rounds.some((own) => own.some((e) => isRowRead(e.argument, 'race'))), 'a round read the change\'s rows');
});

type Kind = 'forward-at-once' | 'forward-at-marker-read' | 'forward-random' | 'drop';
const KINDS: Kind[] = ['forward-at-once', 'forward-at-marker-read', 'forward-random', 'drop'];
const PER_KIND = 100;
/** No new iteration is started after this long. */
const BUDGET_MS = 400_000;
/** The least iterations each world must have had for the case to count as run. */
const LEAST_PER_WORLD = 60;

interface Iteration {
  n: number;
  kind: Kind;
  row: number;
  id: string;
  /** ms from the hold to the release. */
  releasedAfter: number;
  committed: boolean;
  status: string;
  history: string[];
}

// Fails when: recovery, racing a COMMIT whose reply was lost, gives a verdict the database does not bear out: "not applied" (final, the agent proposes again and the row is written twice) for a change that committed, or "applied" for one that never did; or a change never settles.
// Ruling R12: before it, the true outcome of the committed world was "applied".
test('MY-R4-RACE-03 (R12): the lost-reply history 400 times, recovery racing the release of COMMIT, in both worlds (committed: "cannot decide"; never delivered: "not applied"): the true outcome every time, never a false verdict in the history', { timeout: 590_000 }, async () => {
  const started = Date.now();
  const done: Iteration[] = [];
  const failures: string[] = [];
  const traces: string[] = [];
  /** forward-at-marker-read iterations in which a round's marker read had passed the proxy before the release. */
  let sawMarkerRead = 0;
  const fail = async (it: Partial<Iteration> & { n: number; kind: Kind; id: string }, what: string, proxyMark: number, logMark: number) => {
    failures.push(`iteration ${it.n} (${it.kind}, row ${it.row}, released after ${it.releasedAfter?.toFixed(1)} ms): ${what}`);
    if (traces.length < 3) {
      const proxied = s.proxy!.statements.slice(proxyMark).filter((q) => !/information_schema|@@session\.|^SET SESSION sql_mode/i.test(q.text)).map((q) => `#${q.connection} ${q.text.replace(/\s+/g, ' ').slice(0, 110)}`);
      const logged = (await generalLogOf(s.db, WRITER)).slice(logMark).filter((e) => e.command !== 'Query' || !/information_schema|@@session\.|^SET SESSION sql_mode/i.test(e.argument)).map((e) => `${e.at.slice(11)} t${e.thread} ${e.command} ${e.argument.replace(/\s+/g, ' ').slice(0, 110)}`);
      traces.push(`--- iteration ${it.n} (${it.kind}), change ${it.id}\nproxy:\n  ${proxied.join('\n  ')}\ngeneral log (writer):\n  ${logged.slice(0, 120).join('\n  ')}`);
    }
  };
  for (let n = 0; n < PER_KIND * KINDS.length; n++) {
    if (Date.now() - started > BUDGET_MS) break;
    const kind = KINDS[n % KINDS.length]!;
    const row = n + 1;
    const id = await proposeRow(row);
    const proxyMark = s.proxy!.statements.length;
    const logMark = failures.length < 3 ? (await generalLogOf(s.db, WRITER)).length : 0;
    let heldAt = 0;
    let releasedAfter = -1;
    const release = (how: 'forward' | 'drop') => {
      if (releasedAfter < 0 && s.proxy!.holding()) {
        releasedAfter = performance.now() - heldAt;
        s.proxy!.release(how);
      }
    };
    // The hold closes Chopmark's side at once; for forward-at-once the COMMIT goes on in the same turn.
    const held = s.proxy!.arm('COMMIT', 'hold').then(() => {
      heldAt = performance.now();
      if (kind === 'forward-at-once') release('forward');
    });
    const decided = s.browser.decide(id, 'approve', PASSPHRASE);
    decided.catch(() => {});
    try {
      await within(20_000, 'the COMMIT to be held at the proxy', held);
      if (kind === 'forward-at-marker-read') {
        // Until a recovery round's FOR SHARE read of this change's marker row has passed the proxy
        // (it now waits on the apply's uncommitted row), or 400 ms.
        const until = performance.now() + 400;
        let at = proxyMark;
        let seen = false;
        while (!seen && performance.now() < until) {
          const all = s.proxy!.statements;
          for (; at < all.length; at++) if (isMarkerRead(all[at]!.text, id)) seen = true;
          if (!seen) await new Promise((r) => setImmediate(r));
        }
        if (seen) sawMarkerRead++;
        await sleep(Math.random() * 3);
        release('forward');
      } else if (kind === 'forward-random') {
        await sleep(Math.random() * 30);
        release('forward');
      } else if (kind === 'drop') {
        await sleep(Math.random() * 150);
        release('drop');
      }
      const response = await within(30_000, 'the approve response', decided);
      assert.equal(response.status, 303, `approving gave ${response.status}`);
    } catch (error) {
      if (s.proxy!.holding()) s.proxy!.release('drop');
      await fail({ n, kind, id, row, releasedAfter }, `the history could not be built: ${(error as Error).message}`, proxyMark, logMark);
      break;
    }
    // The verdict, or "cannot decide" (R12: a sealed marker row is no proof after an unknown COMMIT).
    let final: any = null;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const x = await s.agent.call('status', { change_id: id });
      if ((x.status !== 'unknown' && x.status !== 'approved') || (x.status === 'unknown' && String(x.status_reason).includes(CANNOT))) {
        final = x;
        break;
      }
      await sleep(15);
    }
    // The truth, from the database.
    const marker = (await markers(s.db, id)).length;
    const v = await s.db.value(`SELECT v FROM app.race WHERE id = ${row}`);
    const committed = marker === 1 && v === `n${row}`;
    const never = marker === 0 && v === 'o';
    const it: Iteration = { n, kind, row, id, releasedAfter, committed, status: final?.status ?? 'unknown', history: final ? statuses(final) : [] };
    if (!committed && !never) {
      await fail(it, `the database holds ${marker} marker row(s) and the row at ${v}: neither world`, proxyMark, logMark);
      break;
    }
    if (!final) {
      const now = await s.agent.call('status', { change_id: id });
      await fail(it, `not settled 30 s after the approval (the database: ${committed ? 'committed' : 'never committed'}): ${now.status}: ${now.status_reason}`, proxyMark, logMark);
      break;
    }
    // R12: the committed world is "cannot decide" (unknown, saying so, with what Chopmark found).
    const truth = committed ? 'unknown' : 'not applied';
    if (final.status !== truth) await fail(it, `the outcome is "${final.status}" (${final.status_reason}); the database says ${committed ? 'committed (one marker row, the row at its after value): "cannot decide" under R12' : 'never committed (no marker row, the row at its before value)'}`, proxyMark, logMark);
    else if (committed && !(String(final.status_reason).includes(SEALED) && String(final.status_reason).includes(NO_PROOF))) await fail(it, `"cannot decide" without what R12 says was found: ${final.status_reason}`, proxyMark, logMark);
    const falseInHistory = it.history.filter((h) => h === 'applied' || (committed && h === 'not applied') || h === 'stale');
    if (falseInHistory.length > 0 && final.status === truth) await fail(it, `the status history holds a false verdict: ${it.history.join(', ')}`, proxyMark, logMark);
    done.push(it);
    if (failures.length >= 5) break;
  }
  // Once more, every change against the database as it is now: a commit that landed after its verdict shows here.
  const table = new Map((await s.db.rows('SELECT id, v FROM app.race')).map((r) => [Number(r[0]), r[1]!]));
  const marked = new Set((await markers(s.db)).map((m) => m.change_id));
  for (const it of done) {
    const committedNow = marked.has(it.id) && table.get(it.row) === `n${it.row}`;
    const neverNow = !marked.has(it.id) && table.get(it.row) === 'o';
    if (committedNow !== it.committed || (!committedNow && !neverNow)) failures.push(`iteration ${it.n} (${it.kind}): at its verdict the database said ${it.committed ? 'committed' : 'never committed'}; now marker ${marked.has(it.id)}, row ${table.get(it.row)}`);
    const after = await s.agent.call('status', { change_id: it.id });
    if (after.status !== it.status) failures.push(`iteration ${it.n} (${it.kind}): the verdict changed from ${it.status} to ${after.status}`);
  }
  const committed = done.filter((d) => d.committed);
  const never = done.filter((d) => !d.committed);
  const byKind = KINDS.map((k) => `${k}: ${done.filter((d) => d.kind === k && d.committed).length} committed, ${done.filter((d) => d.kind === k && !d.committed).length} never delivered`).join('; ');
  console.log(`MY-R4-RACE-03: ${done.length} iterations in ${Math.round((Date.now() - started) / 1000)} s; ${committed.length} committed, ${never.length} never delivered (${byKind}); in ${sawMarkerRead} of the forward-at-marker-read iterations a recovery round was waiting on the marker row at the release; ${failures.length} failure(s)`);
  assert.deepEqual(failures, [], `false or missing verdicts (${done.length} iterations; ${byKind}):\n${failures.join('\n')}\n${traces.join('\n')}`);
  assert.ok(committed.length >= LEAST_PER_WORLD, `the world "COMMIT reached MySQL and committed" was run ${committed.length} times (at least ${LEAST_PER_WORLD}); ${byKind}`);
  assert.ok(never.length >= LEAST_PER_WORLD, `the world "COMMIT never delivered" was run ${never.length} times (at least ${LEAST_PER_WORLD}); ${byKind}`);
  // The race was real: in the committed world, some releases came while a round waited on the marker row.
  const raced = done.filter((d) => d.kind !== 'drop').length;
  assert.ok(raced >= LEAST_PER_WORLD, `${raced} iterations released the COMMIT against recovery`);
  assert.ok(carriesId(s.proxy!.statements.map((q) => q.text).join('\n'), done[0]?.id ?? 'none'), 'the proxy saw the changes\' statements');
});
