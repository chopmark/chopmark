// Ruling R33 of the owner's decisions (Addendum 9, 22 December 2026; audit A17-2 in
// M8-audit-r12-build.md), on Postgres: holding a change's lock does not take "cannot decide" away.
// For a change whose record already says Chopmark cannot decide it, a recovery round that could not
// read the change (another session holds the change's advisory lock) gives no verdict and saves no
// reason. The change stays under "Needs a look" and can be closed. The MySQL side is
// mysql/close-lock-held.test.ts; the same for an outage is close-outage.test.ts (R27).
//
//   PG-R33-01  a change Chopmark cannot decide (as in close-unknown.test.ts); a session of a role with
//              no privilege learns the change's advisory lock key from pg_locks while a recovery round
//              holds it, takes it with pg_advisory_lock, and holds it through at least two recovery
//              rounds that waited for it and gave up: the saved reason is as it was, byte for byte;
//              the change is under Needs a look; its page offers the three closing actions; the
//              agent's status still says Chopmark cannot decide, and its next step does not say that
//              status will settle it; a close posted while the lock is held is answered 303 and
//              recorded, and Chopmark's own status and reason stay as they were
//   PG-R33-02  the control: a change still being checked (its reply to COMMIT lost) whose key the same
//              role learned from pg_locks while the apply held it, and holds from the moment the apply's
//              session ended: no closing action, not under Needs a look, a close posted for it is
//              refused and records nothing
//
// Why Postgres has this state: recovery takes the change's key with pg_advisory_xact_lock under
// recovery's lock_timeout, and when another session holds it the round says "The original
// transaction may still be open: its lock is held. Chopmark will try again." (apply.rs, `recover_in`),
// a RecoveryOutcome::Unknown that the service saves over the reason. The key is an HMAC of a secret
// the agent never sees (design section 17), but pg_locks, which every role can read, shows it
// (classid, objid) while an apply or a recovery round holds it. Recovery's round is held at the fault
// proxy before its ROLLBACK, so that it holds the key while the role reads pg_locks; the apply of the
// control is held before its COMMIT. Rounds are counted in pg_locks too: each round that waits for the
// key shows there as a request not granted, from a session of its own.
//
// This fails on the build of R12 (B19): within one round the saved reason becomes "Unknown. The
// original transaction may still be open: its lock is held. Chopmark will try again.", which is no
// "cannot decide", so the change leaves Needs a look, offers no close, and its close is refused.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { waitFor } from './helpers/chopmark.ts';
import * as C from './helpers/closing.ts';
import * as P from './helpers/page-states.ts';
import { PASSPHRASE, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id integer PRIMARY KEY, v text NOT NULL);
INSERT INTO t SELECT g, 'before ' || g FROM pg_catalog.generate_series(1, 20) g;
`;
const SERVE_ENV = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200', CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '60000', CHOPMARK_LIMIT_PASSPHRASE_MAX_FAILURES: '12' };
const CANNOT_DECIDE = 'Chopmark cannot decide this from the database';
/** What a next step says only of a change that will settle by itself (view.rs, next_step; UNKNOWN_WHILE_READING_NEXT_STEP). */
const SETTLES = /status will settle it|once it can tell|status shows the outcome/i;
const STILL_FINDING_OUT = /still finding out/i;
/** The role with no privilege: it can log in, and reads only what every role reads. */
const NOBODY = 'nobody';
const NOBODY_PASSWORD = 'pw-nobody-for-tests';

/** Advisory locks on one int8 key, as pg_locks shows them, with that key. */
const ADVISORY = `SELECT ((l.classid::pg_catalog.int8 << 32) | l.objid::pg_catalog.int8)::pg_catalog.text AS key, l.pid::pg_catalog.text AS pid, l.granted::pg_catalog.text AS granted
  FROM pg_catalog.pg_locks l WHERE l.locktype = 'advisory' AND l.objsubid = 1`;

type Name = 'cannot' | 'checking';
let s: Scenario;
let watcher: pg.Client;
const ids = {} as Record<Name, string>;
const keys = {} as Record<Name, string>;
const holders = {} as Record<Name, pg.Client>;
/** The holder's own session (pid), per change. */
const holderPid = {} as Record<Name, string>;
/** Sessions seen waiting for each key while it was held (each round of recovery connects anew). */
const waited = { cannot: new Set<string>(), checking: new Set<string>() } as Record<Name, Set<string>>;
let reasonBefore = '';
let formBefore: C.CloseForm | string = 'not drawn';
let closedOk = false;

const recordOf = (id: string) => JSON.parse(readFileSync(join(s.dataDir, 'changes', `${id}.json`), 'utf8'));
const statusOf = (id: string) => s.agent.call('status', { change_id: id });
const nobody = () => s.cluster.connect('app', NOBODY, NOBODY_PASSWORD);

async function advisory(): Promise<{ key: string; pid: string; granted: string }[]> {
  return (await watcher.query(ADVISORY)).rows;
}

/** As close-unknown.test.ts: approves a change of `row`, loses the reply to its COMMIT, and removes its marker row before recovery reads it. */
async function cannotDecide(row: number): Promise<string> {
  const proposal = await s.agent.call('propose', { table: 'public.t', reason: `Change v of row ${row}.`, operations: [{ key: { id: String(row) }, set: { v: `after ${row}` } }] });
  const id = proposal.change_id as string;
  const committed = s.proxy!.arm('COMMIT', 'drop-after');
  const decided = s.browser.decide(id, 'approve', PASSPHRASE);
  await within(30_000, `the reply to COMMIT of ${id} to be lost`, committed);
  const paused = s.proxy!.arm('LOCK TABLE chopmark.applied IN ACCESS SHARE MODE', 'pause');
  try {
    assert.equal((await within(30_000, `the approval of ${id} to be answered`, decided)).status, 303);
    await within(30_000, "recovery's first look to reach the proxy", paused);
    await s.db.query('DELETE FROM chopmark.applied WHERE change_id = $1', [id]);
  } finally {
    if (s.proxy!.holding()) s.proxy!.release('forward');
  }
  await waitFor(`change ${id} to say "${CANNOT_DECIDE}"`, async () => String(recordOf(id).statusReason ?? '').startsWith(`Unknown. ${CANNOT_DECIDE}: `), 60_000, 100);
  return id;
}

/** The advisory locks granted now, as "key pid", so that a later look can tell which are new. */
async function grantedNow(): Promise<Set<string>> {
  return new Set((await advisory()).filter((l) => l.granted === 'true').map((l) => `${l.key} ${l.pid}`));
}

/**
 * The key a session of Chopmark took since `before` (a look at pg_locks with grantedNow) and holds
 * now, while the proxy holds that session's next statement, as the role with no privilege reads it
 * in pg_locks: the one advisory lock granted since then to a session that is not the role's own.
 */
async function keyHeldByChopmark(before: Set<string>): Promise<string | undefined> {
  const own = new Set(Object.values(holderPid));
  const mine = (await watcher.query('SELECT pg_catalog.pg_backend_pid()::pg_catalog.text AS pid')).rows[0].pid as string;
  const held = (await advisory()).filter((l) => l.granted === 'true' && l.pid !== mine && !own.has(l.pid) && !before.has(`${l.key} ${l.pid}`));
  return held.length === 1 ? held[0]!.key : undefined;
}

/**
 * A session of the role with no privilege that asks for `key` now; `taking` settles once it gets
 * it, when Chopmark's session lets it go (in an object, so that this function does not wait for it).
 */
async function ask(name: Name, key: string): Promise<{ taking: Promise<unknown> }> {
  const c = await within(10_000, 'a session of the role to log in', nobody());
  holders[name] = c;
  holderPid[name] = (await within(10_000, 'the holder\'s pid', c.query('SELECT pg_catalog.pg_backend_pid()::pg_catalog.text AS pid'))).rows[0].pid;
  const taking = c.query('SELECT pg_catalog.pg_advisory_lock($1::pg_catalog.int8)', [key]);
  taking.catch(() => {});
  await waitFor(`the role's request for key ${key} to wait in pg_locks`, async () => (await advisory()).some((l) => l.key === key && l.pid === holderPid[name] && l.granted === 'false'), 10_000, 20);
  return { taking };
}

/** Collects the recovery sessions that wait for each held key, until each was seen from `n` sessions. */
async function roundsWaited(n: number, names: Name[]): Promise<void> {
  await waitFor(
    `${n} recovery sessions to wait for each held key`,
    async () => {
      for (const l of await advisory()) {
        for (const name of names) if (l.key === keys[name] && l.granted === 'false' && l.pid !== holderPid[name]) waited[name].add(l.pid);
      }
      return names.every((name) => waited[name].size >= n);
    },
    60_000,
    20,
  );
}

/** `promise`, or a failure naming `what` once `ms` have passed. */
async function within<T>(ms: number, what: string, promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what}: not within ${ms} ms`)), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

before(async () => {
  const steps: string[] = [];
  try {
    s = await startScenario({ schema: SCHEMA, tables: ['public.t'], viaProxy: true, serveEnv: SERVE_ENV });
    await within(10_000, 'CREATE ROLE', s.db.query(`CREATE ROLE ${NOBODY} LOGIN PASSWORD '${NOBODY_PASSWORD}'`));
    watcher = await within(10_000, 'the role to log in', nobody());
    ids.cannot = await cannotDecide(2);
    reasonBefore = String(recordOf(ids.cannot).statusReason);
    formBefore = await C.openClose(s.browser, ids.cannot, 'written');
    // A round of recovery of the change, held at the proxy before its ROLLBACK, holds the key: the
    // role reads it in pg_locks, asks for it, and gets it once the round lets it go.
    let key: string | undefined;
    for (let tries = 0; tries < 10 && !key; tries++) {
      const baseline = await grantedNow();
      const paused = s.proxy!.arm('ROLLBACK', 'pause');
      await within(15_000, 'a round of recovery to send ROLLBACK', paused);
      key = await keyHeldByChopmark(baseline);
      if (key) {
        keys.cannot = key;
        const { taking } = await ask('cannot', key);
        s.proxy!.release('forward');
        await within(15_000, 'the role to get the key once the round let it go', taking);
      } else {
        s.proxy!.release('forward');
      }
    }
    assert.ok(key, 'not built: the role read no advisory key held by a round of recovery in pg_locks');
    // The control: a change whose reply to COMMIT is lost, and whose key the role reads while its
    // apply holds it (COMMIT held at the proxy), asks for, and gets as the apply's session ends.
    const proposal = await s.agent.call('propose', { table: 'public.t', reason: 'Change v of row 5.', operations: [{ key: { id: '5' }, set: { v: 'after 5' } }] });
    ids.checking = proposal.change_id;
    const baseline = await grantedNow();
    const held = s.proxy!.arm('COMMIT', 'pause');
    const decided = s.browser.decide(ids.checking, 'approve', PASSPHRASE);
    await within(30_000, "the apply's COMMIT to reach the proxy", held);
    const second = await keyHeldByChopmark(baseline);
    assert.ok(second && second !== keys.cannot, `not built: the role read the apply's key in pg_locks (${second})`);
    keys.checking = second!;
    const { taking } = await ask('checking', keys.checking);
    s.proxy!.release('drop');
    assert.equal((await within(30_000, 'the approval to be answered', decided)).status, 303);
    await within(15_000, "the role to get the apply's key once its session ended", taking);
    await roundsWaited(3, ['cannot', 'checking']);
  } catch (error) {
    throw new Error(`${(error as Error).message} (steps done: ${steps.join(' > ') || 'none'})`);
  }
});

after(async () => {
  // A holder may still wait for a key (a setup that failed): its session is ended from outside, and
  // the proxy lets go of what it holds, so that nothing waits on anything here.
  if (s?.proxy?.holding()) s.proxy.release('forward');
  const pids = Object.values(holderPid);
  if (s && pids.length > 0) await s.db.query('SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity WHERE pid::pg_catalog.text = ANY($1)', [pids]).catch(() => {});
  for (const c of Object.values(holders)) await within(5_000, 'a holder to end', c.end()).catch(() => {});
  await within(5_000, 'the role\'s session to end', watcher?.end() ?? Promise.resolve()).catch(() => {});
  await within(30_000, 'the scenario to stop', s?.stop() ?? Promise.resolve()).catch(() => {});
});

test('PG-R33-01 (R33, A17-2): a role with no privilege holds the change\'s advisory lock through recovery rounds: a change Chopmark cannot decide keeps its reason, stays under Needs a look, offers the three closing actions, its next step does not say status will settle it, and a close posted then is accepted and recorded', async () => {
  const id = ids.cannot;
  const problems: string[] = [];
  if (!(await advisory()).some((l) => l.key === keys.cannot && l.pid === holderPid.cannot && l.granted === 'true')) problems.push('not built: the role no longer holds the change\'s key');
  const now = recordOf(id);
  if (now.status !== 'unknown') problems.push(`the change is ${now.status}`);
  if (now.statusReason !== reasonBefore) problems.push(`the reason was rewritten while the lock was held: ${JSON.stringify(now.statusReason)} (it was ${JSON.stringify(reasonBefore)})`);
  if (!C.needsALook((await s.browser.get(s.browser.path('/'))).text).ids.includes(id)) problems.push('the change is not under Needs a look');
  const offered = C.offered((await s.browser.open(id)).html);
  if (JSON.stringify(offered) !== JSON.stringify(C.ACTS)) problems.push(`its page offers ${JSON.stringify(offered)}, not the three closing actions`);
  const st = await statusOf(id);
  if (st.status !== 'unknown' || !String(st.status_reason ?? '').startsWith(`Unknown. ${CANNOT_DECIDE}`)) problems.push(`the agent's status: ${st.status}: ${st.status_reason}`);
  if (SETTLES.test(String(st.next_step))) problems.push(`the agent's next step says the outcome will show by itself: ${st.next_step}`);
  const keysBefore = Object.keys(recordOf(id));
  const form = await C.openClose(s.browser, id, 'written');
  if (typeof form === 'string') problems.push(`with the lock held, the close cannot be opened: ${form}`);
  const posting = typeof form === 'string' ? formBefore : form;
  if (typeof posting === 'string') problems.push(`no close form to post: ${posting}`);
  else {
    const r = await C.postClose(s.browser, posting, PASSPHRASE);
    if (r.status !== 303) {
      problems.push(`a close posted while the lock was held was answered ${r.status}: ${JSON.stringify(P.text(r.text).match(/Only a change[^.]*\.[^.]*\./)?.[0] ?? P.text(r.text).slice(0, 300))}`);
      if (STILL_FINDING_OUT.test(P.text(r.text))) problems.push('the refusal says Chopmark is still finding out, though recovery could read nothing');
    }
    const after = recordOf(id);
    if (after.closed?.recorded !== 'written') problems.push(`nothing was recorded: closed is ${JSON.stringify(after.closed ?? null)} (fields added: ${JSON.stringify(Object.keys(after).filter((k) => !keysBefore.includes(k)))})`);
    if (after.status !== 'unknown' || after.statusReason !== reasonBefore) problems.push(`the close changed Chopmark's own status or reason: ${after.status}: ${after.statusReason}`);
    closedOk = after.closed?.recorded === 'written';
  }
  assert.deepEqual(problems, []);
});

test('PG-R33-02 (R33, the control): a change still being checked whose advisory lock the same role holds is not closable: no closing action, not under Needs a look, a posted close refused and not recorded', async () => {
  const id = ids.checking;
  const problems: string[] = [];
  if (!(await advisory()).some((l) => l.key === keys.checking && l.pid === holderPid.checking && l.granted === 'true')) problems.push('not built: the role no longer holds the change\'s key');
  const now = recordOf(id);
  if (now.status !== 'unknown' || String(now.statusReason ?? '').startsWith(`Unknown. ${CANNOT_DECIDE}`) || now.closed) problems.push(`the state: the change is ${now.status}: ${now.statusReason}`);
  const page = await s.browser.open(id);
  if (C.offered(page.html).length > 0) problems.push(`a change still being checked offers ${JSON.stringify(C.offered(page.html))}`);
  if (C.needsALook((await s.browser.get(s.browser.path('/'))).text).ids.includes(id)) problems.push('a change still being checked is under Needs a look');
  const keysBefore = Object.keys(recordOf(id));
  const r = await s.browser.post(s.browser.path(`/changes/${id}/close`), { csrf: page.csrf, digest: String(now.digest), recorded: 'dismiss', passphrase: PASSPHRASE });
  if (r.status < 400 || r.status >= 500) problems.push(`the close was answered ${r.status}, not refused: ${JSON.stringify(P.text(r.text).slice(0, 300))}`);
  const added = Object.keys(recordOf(id)).filter((k) => !keysBefore.includes(k));
  if (added.length > 0 || recordOf(id).closed) problems.push(`the refused close was recorded (${JSON.stringify(added)})`);
  assert.deepEqual(problems, []);
});

test('PG-R33-03 (R33): once the lock is let go, the change closed while it was held stays closed, with its reason as it was', async () => {
  await holders.cannot.query('SELECT pg_catalog.pg_advisory_unlock_all()');
  await new Promise((r) => setTimeout(r, 1_500));
  const problems: string[] = [];
  const back = recordOf(ids.cannot);
  if (back.status !== 'unknown') problems.push(`after the lock was let go the change is ${back.status}`);
  if (back.statusReason !== reasonBefore) problems.push(`after the lock was let go the reason is ${JSON.stringify(back.statusReason)}`);
  if (!closedOk) problems.push('PG-R33-01 did not close the change (see its failure)');
  else if (back.closed?.recorded !== 'written') problems.push(`after the lock was let go the record holds no close: ${JSON.stringify(back.closed ?? null)}`);
  assert.deepEqual(problems, []);
});
