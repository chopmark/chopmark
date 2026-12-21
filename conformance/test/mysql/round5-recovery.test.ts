// M6-rulings.md, Addendum 4 (after fix round 4): the small items E2 and E3, two sentences the
// eighth round found false in a live state (PD-7, PD-8), and E1's guard from outside.
//
//   MY-R5-WORDS-02  (PD-8) COMMIT answered with an ERR packet, the server committed: the change is
//                   "cannot decide" (ruling R12 of the owner's decisions, 21 December 2026: a marker
//                   row is no proof on MySQL after an unknown COMMIT; before R12, "applied"), and the
//                   reason does not say "The reply to COMMIT was lost" (a reply arrived; Chopmark did
//                   not trust it);
//   MY-R5-WORDS-01  (PD-7) a record restored from a copy (no attempt on record), the change applied
//                   by the installation before, its marker row's seal broken, the row moved on: the
//                   copy's apply does not say "Chopmark never tried to apply this change before, so
//                   someone else wrote that row";
//   MY-R5-E2-01     (E2) MySQL out of reach for 70 s under an unknown change (long enough that an
//                   interval doubling from 1 s has passed 35 s), then back: recovery's rounds were
//                   never more than 30 s apart, the change never said "cannot decide" while MySQL
//                   was away, and it is judged within 35 s of MySQL's return: "cannot decide" from
//                   its sealed marker row (R12; before R12, "applied");
//   MY-R5-E3-01     (E3) under a "cannot decide" change the page holds no promise that it settles
//                   (fix4: "Approve and Reject are off until this settles.");
//   MY-R5-E1-01     (E1, from outside) the server did not restart: while a read's thread lives,
//                   its slot is not freed, however often the control connection is made again
//                   (every KILL dropped with its connection); once the thread is gone the slot is free.
//
// E1 itself (a stepped wall clock changes nothing) and E6 (every MCP tool call answers a panic as an
// internal error) cannot be built from outside: they are for unit tests. E1's restart half is
// MY-R4-WATCH-01 and -02, which stay as they are.
//
// Assumptions: A-R8-3 to A-R8-6 (ASSUMPTIONS.md, "Eighth round").
//
// On chopmark-fix4: WORDS-02, E3-01, WORDS-01 and E2-01 are red; E1-01 is green.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { sleep, waitFor } from '../helpers/chopmark.ts';
import { generalLogOf, hexText, markers, sessionsOf } from './helpers/inspect.ts';
import { within } from './helpers/narrow.ts';
import { packets } from './helpers/proxy.ts';
import { pageText, serveCopy, type Copy } from './helpers/round4-write.ts';
import { noWitnessProblems, untilCannotDecide } from './helpers/no-witness.ts';
import { PASSPHRASE, READER, restartServe, startMysqlScenario, statuses, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id INT PRIMARY KEY, v VARCHAR(60) NOT NULL) ENGINE=InnoDB;
INSERT INTO t VALUES (1, 'a'), (2, 'a'), (3, 'a'), (4, 'a'), (5, 'a'), (6, 'a');
`;
const QUIET = { CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '3600000' };
/** Recovery every second at first (the base the rulings' arithmetic is written for). */
const PACED = { ...QUIET, CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '1000', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200' };
const CANNOT = 'Chopmark cannot decide this from the database';

let s: MysqlScenario;
let nowhere = '';
const copies: Copy[] = [];

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.t'], viaProxy: true, serveEnv: PACED });
  nowhere = join(s.mysql.dir, 'nowhere.sock');
});

after(async () => {
  s?.proxy?.disarm();
  s?.proxy?.retarget(s.mysql.socket);
  if (s?.proxy?.holding()) s.proxy.release('drop');
  for (const c of copies) await c.stop();
  await s?.stop();
});

const status = (id: string, who: { agent: MysqlScenario['agent'] } = s): Promise<any> => who.agent.call('status', { change_id: id });
const propose = (n: number, v: string): Promise<any> => s.agent.call('propose', { table: 'app.t', reason: 'Change v.', operations: [{ key: { id: String(n) }, set: { v } }] });
const settled = (id: string, ms: number, who: { agent: MysqlScenario['agent'] } = s) =>
  waitFor('a final status', async () => {
    const x = await status(id, who);
    return x.status === 'unknown' || x.status === 'approved' ? undefined : x;
  }, ms, 100);

// Fails when: recovery's "applied" says the reply to COMMIT was lost where MySQL's reply arrived and Chopmark did not trust it (service.rs:617 says "lost" for every unknown that had an attempt).
// Ruling R12: before it, this case expected "applied", the history ending unknown, applied.
test('MY-R5-WORDS-02 (PD-8, R12): COMMIT answered with an ERR packet after the server committed: "cannot decide", never applied, and not that "The reply to COMMIT was lost"', async () => {
  const p = await propose(1, 'x1');
  const fired = s.proxy!.arm('COMMIT', 'replace-reply', { payloads: [packets.err(1180, 'HY000', 'Got error 1 - Operation not permitted during COMMIT (injected)')] });
  assert.equal((await within(30_000, 'the approve response', s.browser.decide(p.change_id, 'approve', PASSPHRASE))).status, 303);
  await within(5000, 'the fault', fired);
  const watched = await untilCannotDecide(s, p.change_id, 30_000);
  const end = watched.last;
  assert.deepEqual(await noWitnessProblems(s, p.change_id, watched, { table: 'app.t', keys: ['["1"]'] }), [], 'Chopmark did not trust the ERR reply, and the sealed marker row is no proof');
  const lost = /reply (to COMMIT )?was lost(?! or (it )?could not be trusted)/i;
  assert.doesNotMatch(end.status_reason, lost, `a reply to COMMIT did arrive (an error packet); it was not lost: ${end.status_reason}`);
  assert.doesNotMatch(await pageText(s.browser, p.change_id), lost, 'the page says the reply was lost');
});

// Fails when: the apply's reading of a marker row that is not proof states what the record cannot show: that Chopmark never tried to apply the change, and so that someone else wrote the row (marker.rs:504, :520). A record with no attempt may have been restored from a copy made before its attempt was saved (audit M5-2, ruling R3-3).
test('MY-R5-WORDS-01 (PD-7): a restored record, the change applied before, the marker row\'s seal broken and the row moved on: the copy\'s apply does not say Chopmark never tried, nor that someone else wrote the row', async () => {
  const p = await propose(3, 'x3');
  const copy = await serveCopy(s, 'restored', PACED, false);
  copies.push(copy);
  assert.equal((await status(p.change_id, copy)).status, 'pending', 'the copy holds the change, pending, with no attempt');
  assert.equal((await within(30_000, 'the approve response', s.browser.decide(p.change_id, 'approve', PASSPHRASE))).status, 303);
  assert.equal((await status(p.change_id)).status, 'applied', 'this installation applied the change: it wrote the marker row');
  assert.equal((await markers(s.db, p.change_id)).length, 1);
  await s.db.exec(`UPDATE chopmark.applied SET mac = REPEAT('0', 64) WHERE change_id = ${hexText(p.change_id)}`);
  await s.db.exec("UPDATE app.t SET v = 'third' WHERE id = 3");
  assert.equal((await within(30_000, 'the copy\'s approve response', copy.browser.decide(p.change_id, 'approve', PASSPHRASE))).status, 303);
  const st = await settled(p.change_id, 10_000, copy).catch(() => status(p.change_id, copy));
  const page = await pageText(copy.browser, p.change_id);
  assert.notEqual(st.status, 'applied', st.status_reason);
  assert.equal(await s.db.value('SELECT v FROM app.t WHERE id = 3'), 'third', 'the copy wrote nothing');
  for (const [where, text] of [['the reason', `${st.status_reason}`], ['the page', page]] as const) {
    assert.doesNotMatch(text, /never tried to apply/i, `${where} says Chopmark never tried to apply a change this installation applied (the record shows no attempt; that is all it shows): ${st.status_reason}`);
    assert.doesNotMatch(text, /so someone else wrote that row/i, `${where} says someone else wrote a row Chopmark's own apply wrote (its seal was changed since): ${st.status_reason}`);
  }
  assert.match(`${st.status_reason}`, /seal/i, `the reason says what was read: a row without Chopmark's seal: ${st.status_reason}`);
  // Tenth round (ruling H2): what this process knows, and nothing of who wrote the row.
  assertH2(st.status_reason, page);
  // The copy is stopped here, so that the next case counts only this installation's connections.
  await copy.stop();
});

/**
 * Ruling H2 (M6-rulings.md, Addendum 8): the first apply's sentence beside a marker row that does not
 * carry Chopmark's seal says what this process knows: this Chopmark process has not tried to apply the
 * change before, this attempt wrote nothing, the marker row found does not carry Chopmark's seal. It
 * never says who wrote the row (A-R10-8).
 */
function assertH2(reason: string, page: string): void {
  if (/\bthis Chopmark process\b/i.test(reason) || /never tried|not tried|has not tried/i.test(reason)) {
    assert.match(reason, /\bthis Chopmark process\b/i, `a sentence about what was tried speaks of this Chopmark process: ${reason}`);
    assert.match(reason, /\bthis attempt\b/i, `and of this attempt: ${reason}`);
  }
  for (const [where, text] of [['the reason', reason], ['the page', page]] as const) {
    assert.doesNotMatch(text, /someone else|another account wrote|written by (someone|another)|Chopmark never tried/i, `${where} says who wrote the row, or that Chopmark (any copy) never tried: ${text.slice(0, 400)}`);
    assert.doesNotMatch(text, /(^|\. )Nothing was written\./, `${where}: "Nothing was written" is not known with two copies: ${text.slice(0, 400)}`);
  }
  assert.match(reason, /\b(does not carry|without|not)\b[^.]*\bseal/i, `the marker row found does not carry Chopmark's seal: ${reason}`);
}

// Fails when: the first apply of this process, beside a marker row that another copy of the installation wrote and an account then unsealed (the row moved on since), says that Chopmark never tried to apply the change, that someone else wrote the row, or that nothing was written (fix5: the weak rule's sentence, as in M2-3); or says "applied" (the row is not Chopmark's proof).
test('MY-R5-WORDS-03 (H2): this process proposes, a copy applies, an account removes the seal and the row moves on, this process applies: no false word', async () => {
  const p = await propose(5, 'x5');
  const copy = await serveCopy(s, 'twocopies', PACED, false);
  copies.push(copy);
  try {
    assert.equal((await status(p.change_id, copy)).status, 'pending', 'the copy holds the change, pending');
    assert.equal((await within(30_000, 'the copy\'s approve response', copy.browser.decide(p.change_id, 'approve', PASSPHRASE))).status, 303);
    assert.equal((await status(p.change_id, copy)).status, 'applied', 'the copy applied the change');
    assert.equal(await s.db.value('SELECT v FROM app.t WHERE id = 5'), 'x5');
    await s.db.exec(`UPDATE chopmark.applied SET mac = REPEAT('0', 64) WHERE change_id = ${hexText(p.change_id)}`);
    // The row moves on, so that this process's apply meets neither image (what makes the weak rule speak).
    await s.db.exec("UPDATE app.t SET v = 'moved' WHERE id = 5");
    assert.equal((await status(p.change_id)).status, 'pending', 'this process holds the change, pending, with no attempt');
    assert.equal((await within(30_000, 'the approve response', s.browser.decide(p.change_id, 'approve', PASSPHRASE))).status, 303);
    const st = await status(p.change_id);
    const page = await pageText(s.browser, p.change_id);
    assert.notEqual(st.status, 'applied', `the row is not Chopmark's proof: ${st.status_reason}`);
    assert.equal(await s.db.value('SELECT v FROM app.t WHERE id = 5'), 'moved', 'this process wrote nothing');
    assert.equal((await markers(s.db, p.change_id)).length, 1, 'the one marker row is left as it is');
    assertH2(st.status_reason, page);
  } finally {
    await copy.stop();
  }
});

// Fails when: rounds that could not reach the database grow their interval like rounds that could not decide (fix4: doubling to 5 minutes), so a change waits up to 5 minutes after MySQL is back.
// Ruling R12: before it, the change was judged "applied" once MySQL was back.
test('MY-R5-E2-01 (E2, R12): MySQL out of reach for 70 s under an unknown change: rounds at most 30 s apart, never "cannot decide" while MySQL is away, and the change is judged within 35 s of MySQL\'s return: "cannot decide", never applied', async (t) => {
  await restartServe(s, PACED);
  const p = await propose(4, 'x4');
  let outageAt = 0;
  // The server commits; the reply is lost; from that moment Chopmark's new connections lead nowhere.
  const fired = s.proxy!.arm('COMMIT', 'drop-after').then(() => {
    s.proxy!.retarget(nowhere);
    outageAt = Date.now();
  });
  const rounds: number[] = [];
  const dials: number[] = [];
  let sawCannot = '';
  let lastReason = '';
  let backAt = 0;
  try {
    assert.equal((await within(30_000, 'the approve response', s.browser.decide(p.change_id, 'approve', PASSPHRASE))).status, 303);
    await within(5000, 'the fault', fired);
    let attempts = (await status(p.change_id)).recovery?.attempts ?? 0;
    let connections = s.proxy!.connections;
    while (Date.now() - outageAt < 70_000) {
      const st = await status(p.change_id);
      assert.equal(st.status, 'unknown', `with MySQL out of reach the change is ${st.status}: ${st.status_reason}`);
      const text = JSON.stringify(st);
      if (text.includes(CANNOT) && !sawCannot) sawCannot = `${Math.round((Date.now() - outageAt) / 1000)} s into the outage: ${st.status_reason}`;
      lastReason = `${st.status_reason} / ${st.next_step}`;
      const now = Date.now() - outageAt;
      if ((st.recovery?.attempts ?? 0) !== attempts) {
        attempts = st.recovery?.attempts ?? 0;
        rounds.push(now);
      }
      if (s.proxy!.connections !== connections) {
        connections = s.proxy!.connections;
        if (dials.length === 0 || now - dials[dials.length - 1]! > 500) dials.push(now);
      }
      await sleep(100);
    }
  } finally {
    s.proxy!.retarget(s.mysql.socket);
    backAt = Date.now();
  }
  // What recovery did while MySQL was away: by Chopmark's own count of rounds, or, if it does not count these, by its connections.
  const seen = rounds.length >= 3 ? rounds : dials;
  t.diagnostic(`rounds at (s into the outage): ${seen.map((x) => (x / 1000).toFixed(1)).join(', ')}`);
  assert.ok(seen.length >= 4, `recovery kept trying while MySQL was out of reach: ${seen.length} rounds in 70 s`);
  // Judged: R12 makes the committed change "cannot decide" from its sealed marker row (before R12, "applied").
  const judged = await untilCannotDecide(s, p.change_id, 35_000);
  const end = judged.last.status !== 'unknown' || String(judged.last.status_reason).includes(CANNOT) ? judged.last : null;
  const judgedAfter = Date.now() - backAt;
  const gaps = seen.slice(1).map((x, i) => x - seen[i]!);
  const now = await status(p.change_id);
  assert.ok(end, `MySQL was back ${Math.round(judgedAfter / 1000)} s ago and the change is still ${now.status}, not judged (E2: judged within 35 s); rounds during the outage at ${seen.map((x) => (x / 1000).toFixed(1)).join(', ')} s: ${now.status_reason}`);
  assert.deepEqual(await noWitnessProblems(s, p.change_id, judged, { table: 'app.t', keys: ['["4"]'] }), []);
  assert.equal(sawCannot, '', `rounds that could not reach the database are not judgements (M6-16), however many: the change said "${CANNOT}" ${sawCannot}`);
  assert.match(lastReason, /could not (connect|reach)|cannot (connect|reach)/i, `after 70 s it still says it could not reach the database: ${lastReason}`);
  assert.ok(Math.max(...gaps) <= 31_500, `E2: rounds that could not reach the database are at most 30 s apart; the longest gap was ${(Math.max(...gaps) / 1000).toFixed(1)} s (rounds at ${seen.map((x) => (x / 1000).toFixed(1)).join(', ')} s)`);
  assert.equal(await s.db.value('SELECT v FROM app.t WHERE id = 4'), 'x4');
});

// Fails when: the bar under an unknown change promises that it settles also where the page above says Chopmark cannot decide it (detail.rs:1906).
test('MY-R5-E3-01 (E3): under a "cannot decide" change the page holds no promise that it settles', async () => {
  await restartServe(s, PACED);
  const p = await propose(2, 'x2');
  // The change commits, its reply is lost, and recovery is kept away until the row has moved on:
  // the sealed marker row is there and the row holds neither image, in every round.
  const fired = s.proxy!.arm('COMMIT', 'drop-after').then(() => s.proxy!.retarget(nowhere));
  try {
    assert.equal((await within(30_000, 'the approve response', s.browser.decide(p.change_id, 'approve', PASSPHRASE))).status, 303);
    await within(5000, 'the fault', fired);
    await s.db.exec("UPDATE app.t SET v = 'other' WHERE id = 2");
  } finally {
    s.proxy!.retarget(s.mysql.socket);
  }
  await waitFor(`the change to say "${CANNOT}"`, async () => JSON.stringify(await status(p.change_id)).includes(CANNOT), 60_000, 200);
  const promise = /until (this|it|the change) (settles|is settled)|(will|once it|once this|when it|when this) settles?\b|status will settle it|There is nothing to do|marks this change Applied or Not applied/i;
  for (const when of ['at once', 'after a restart of serve']) {
    if (when !== 'at once') await restartServe(s, PACED);
    for (let i = 0; i < 5; i++) {
      const page = await pageText(s.browser, p.change_id);
      assert.ok(page.includes(CANNOT), `${when}: the page says "${CANNOT}"`);
      const found = promise.exec(page);
      assert.equal(found, null, `${when}: under "${CANNOT}" the page says "${page.slice(Math.max(0, (found?.index ?? 0) - 80), (found?.index ?? 0) + 60)}"`);
      await sleep(200);
    }
  }
  assert.equal((await status(p.change_id)).status, 'unknown');
});

// ---- E1, from outside ---------------------------------------------------------------------------

const READ_MS = 1000;

// Fails when: a reconnect of the control connection is taken for a restart of the server (E1 decides that from the server's Uptime against Chopmark's own clock): every slot of a living thread would be released.
test('MY-R5-E1-01 (E1, R4-5): the server did not restart: a read\'s slot is not freed while its thread lives, across reconnects of the control connection; when the thread is gone the slot is free', async () => {
  await restartServe(s, { ...QUIET, CHOPMARK_LIMIT_READ_TIMEOUT_MS: String(READ_MS), CHOPMARK_LIMIT_MAX_CONCURRENT_DATABASE_WORK: '1', CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '600000' });
  const uptime = Number(await s.db.value("SELECT VARIABLE_VALUE FROM performance_schema.global_status WHERE VARIABLE_NAME = 'Uptime'"));
  const before = new Set((await sessionsOf(s.db, READER)).map((x) => x.id));
  let on = true;
  let dropped = 0;
  // The read's statement is kept at the proxy: its thread stays on the server when Chopmark closes its side.
  const kept = s.proxy!.arm(/e1_probe_77|65315f70726f62655f3737/i, 'keep').then(() => {
    const held = (s.proxy as unknown as { held: { server: { destroy(): void } } }).held;
    // From this turn on, every KILL is dropped with its connection: the control connection is made again each time.
    void (async () => {
      while (on) {
        await s.proxy!.arm(/^\s*KILL\b/i, 'drop-before');
        if (on) dropped++;
      }
    })();
    return held;
  });
  const reply = s.agent.raw('read', { sql: "SELECT id FROM t WHERE v <> 'e1_probe_77'" });
  reply.catch(() => {});
  const held = await within(10_000, 'the proxy to keep the read', kept);
  try {
    await sleep(300);
    const fresh = (await sessionsOf(s.db, READER)).filter((x) => !before.has(x.id));
    assert.equal(fresh.length, 1, `one new reader connection for the read: ${JSON.stringify(fresh)}`);
    const thread = fresh[0]!.id;
    const alive = async () => (await sessionsOf(s.db, READER)).some((x) => x.id === thread);
    const first = await within(READ_MS + 20_000, 'the reply to the read', reply);
    assert.ok(first.isError, first.text.slice(0, 200));
    const until = Date.now() + 8000;
    const atMost = Date.now() + 25_000;
    let looks = 0;
    // For 8 s, and on until the control connection has been dropped twice (25 s at most).
    while (Date.now() < until || (dropped < 2 && Date.now() < atMost)) {
      assert.ok(await alive(), 'the read\'s thread is on the server: no KILL arrived');
      const next = await within(15_000, 'an answer to the next read', s.agent.raw('read', { sql: 'SELECT id FROM t WHERE id = 1' }));
      assert.ok(next.isError && /already doing 1 things/.test(next.text), `the slot was given back while MySQL still listed the read's thread ${thread} (the server did not restart; ${dropped} KILLs dropped so far): ${next.text.slice(0, 200)}`);
      looks++;
      await sleep(700);
    }
    assert.ok(looks >= 4);
    assert.ok(dropped >= 2, `the control connection was dropped with its KILL ${dropped} times in 25 s (B2: the KILL is sent again while the thread is listed)`);
    assert.ok(Number(await s.db.value("SELECT VARIABLE_VALUE FROM performance_schema.global_status WHERE VARIABLE_NAME = 'Uptime'")) >= uptime, 'the server did not restart');
    // The KILL goes through now: the thread ends and the slot is free.
    on = false;
    s.proxy!.disarm();
    await waitFor('the read\'s thread to be gone', async () => !(await alive()), 15_000, 100);
    const ok = await waitFor('a slot for the next read', async () => {
      const r = await s.agent.raw('read', { sql: 'SELECT id FROM t WHERE id = 1' });
      return r.isError ? undefined : r;
    }, 10_000, 100);
    assert.deepEqual(JSON.parse(ok.text).rows, [['1']]);
    const log = (await generalLogOf(s.db, READER)).filter((e) => e.command === 'Query' && new RegExp(`^\\s*KILL\\s+(CONNECTION\\s+)?${thread}\\s*$`, 'i').test(e.argument));
    assert.ok(log.length >= 1, `the KILL that ended the thread is in MySQL's log, naming thread ${thread}`);
  } finally {
    on = false;
    s.proxy!.disarm();
    held.server.destroy();
  }
});
