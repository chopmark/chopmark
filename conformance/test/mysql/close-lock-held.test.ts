// Ruling R33 of the owner's decisions (Addendum 9, 22 December 2026; audit A17-2 in
// M8-audit-r12-build.md), on a MySQL install: holding a change's lock does not take "cannot decide"
// away. For a change whose record already says Chopmark cannot decide it, a recovery round that could
// not read the change (another session holds the change's named lock) gives no verdict and saves no
// reason. The change stays under "Needs a look" and can be closed. The Postgres side is
// ../close-lock-held.test.ts; the same for an outage is close-outage.test.ts (R27).
//
//   MY-R33-01  a change "cannot decide" under ruling R12 (a lost reply to a COMMIT that committed: the
//              sealed marker row is there, from the first round); a session of an account with no
//              privilege takes the change's named lock (GET_LOCK, as the audit's P1 does) and holds it
//              through at least two recovery rounds that asked for it: the saved reason is as it was,
//              byte for byte; the change is under Needs a look; its page offers the three closing
//              actions; the agent's status still says Chopmark cannot decide, and its next step does
//              not say that status shows the outcome once Chopmark can tell; a close posted while the
//              lock is held is answered 303 and recorded, and Chopmark's own status and reason stay
//              as they were
//   MY-R33-02  the control: a change still being checked (its reply to COMMIT lost, never "cannot
//              decide") whose lock the same account holds from before recovery's first round: no
//              closing action, not under Needs a look, a close posted for it is refused and records
//              nothing
//   MY-R33-03  once the lock is let go, the change closed while it was held stays closed, its reason as
//              it was
//
// The lock's name is SHA-256 of the mark's token and the change id (apply.rs, `lock_name`); the
// token is the digest of init's row in chopmark.applied, which ruling R13 states can be read (SELECT
// on chopmark.applied, and the server's logs from init on). The test reads it as root and checks that
// the apply took a lock of that name. Rounds are counted at the fault proxy: each round of recovery
// sends `SELECT GET_LOCK('<name>', 0)` first, so three of them after the lock was taken mean that two
// rounds under it have ended.
//
// This fails on the build of R12 (B19): within one round the saved reason becomes "Unknown. Recovery
// cannot read this change yet: a session of another account ... holds the change's lock ... Before this
// round, Chopmark could not decide this change ...", the change leaves Needs a look, offers no close,
// a close posted with the form drawn before is answered 409 ("Only a change Chopmark cannot decide can
// be closed, and Chopmark is still finding out whether it was written."), and the next step says
// "status shows the outcome once it can tell" (audit A17-2, shown live).

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { sleep, waitFor } from '../helpers/chopmark.ts';
import * as C from '../helpers/closing.ts';
import * as P from '../helpers/page-states.ts';
import { markers } from './helpers/inspect.ts';
import { literal, type TextConnection } from './helpers/mysql-server.ts';
import { CANNOT, SEALED } from './helpers/no-witness.ts';
import { PASSPHRASE, restartServe, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE payouts (id INT PRIMARY KEY, status VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO payouts VALUES (1, 'queued'), (2, 'queued'), (3, 'queued');
`;
const BASE = {
  CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '1500',
  CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200',
  CHOPMARK_LIMIT_PASSPHRASE_MAX_FAILURES: '12',
  CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '3600000',
};
const SLOW = { ...BASE, CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '600000' };
const FAST = { ...BASE, CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300' };
/** The account with no privilege at all. */
const NOBODY = 'nobody';
const NOBODY_PASSWORD = 'pw-nobody-for-tests';
/** What a next step says only of a change that will settle by itself (view.rs, UNKNOWN_WHILE_READING_NEXT_STEP; next_step). */
const SETTLES = /once it can tell|status shows the outcome|status will settle it/i;
const STILL_FINDING_OUT = /still finding out/i;

type Name = 'cannot' | 'checking';
let s: MysqlScenario;
const ids = {} as Record<Name, string>;
const names = {} as Record<Name, string>;
const holders = {} as Record<Name, TextConnection>;
let reasonBefore = '';
/** The close form of the "cannot decide" change, drawn before the lock was taken. */
let formBefore: C.CloseForm | string = 'not drawn';
/** Where the proxy's statement list stood when each lock was taken (the control's: serve's restart). */
const heldFrom = {} as Record<Name, number>;
let closedKeys: string[] | undefined;

const recordOf = (id: string) => JSON.parse(readFileSync(join(s.dataDir, 'changes', `${id}.json`), 'utf8'));
const statusOf = (id: string) => s.agent.call('status', { change_id: id });
const getLock = (name: string) => `SELECT GET_LOCK('${name}', 0)`;
/** How many times Chopmark asked MySQL for this lock since `from` (each apply and each recovery round asks once, first). */
const asked = (name: Name, from: number) => s.proxy!.statements.slice(from).filter((x) => x.text === getLock(names[name])).length;

/** The change's lock name, as apply.rs `lock_name` makes it from the mark's token and the change id. */
function lockName(token: string, id: string): string {
  return `chopmark_apply_${createHash('sha256').update(`${token}\n${id}`).digest('hex').slice(0, 40)}`;
}

/** Approves a payout set to sent while the proxy loses the reply to COMMIT; MySQL commits it. */
async function lostReply(row: number): Promise<string> {
  const p = await s.agent.call('propose', { table: 'app.payouts', reason: `Mark payout ${row} as sent.`, operations: [{ key: { id: String(row) }, set: { status: 'sent' } }] });
  const fired = s.proxy!.arm('COMMIT', 'drop-after');
  const r = await s.browser.decide(p.change_id, 'approve', PASSPHRASE);
  assert.equal(r.status, 303, `approving ${p.change_id} gave ${r.status}`);
  assert.match(await fired, /dropped the reply to COMMIT/);
  assert.equal(await s.db.value(`SELECT status FROM app.payouts WHERE id = ${row}`), 'sent', 'not built: the server committed');
  assert.equal((await markers(s.db, p.change_id)).length, 1, 'not built: the marker row is there');
  return p.change_id;
}

/** A session of the account with no privilege that takes `name` (waiting up to 10 s for a session of Chopmark's to let it go). */
async function hold(name: string): Promise<TextConnection> {
  const c = await s.mysql.connect({ user: NOBODY, password: NOBODY_PASSWORD });
  assert.equal(await c.value(`SELECT GET_LOCK(${literal(name)}, 10)`), '1', `not built: the account with no privilege takes ${name}`);
  return c;
}

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.payouts'], viaProxy: true, serveEnv: SLOW });
  await s.db.exec(`CREATE USER ${NOBODY}@localhost IDENTIFIED BY '${NOBODY_PASSWORD}'`);
  const token = String(await s.db.value("SELECT digest FROM chopmark.applied WHERE approver = 'chopmark init'"));
  // The control: its reply to COMMIT lost; the lock taken before any round of recovery reads it
  // (recovery runs every 10 minutes until serve is started again below).
  ids.checking = await lostReply(2);
  names.checking = lockName(token, ids.checking);
  assert.ok(s.proxy!.statements.some((x) => x.text === getLock(names.checking)), `not built: the apply asked for the lock the test works out (${names.checking})`);
  holders.checking = await hold(names.checking);
  // The change Chopmark will not be able to decide (R12): its reply to COMMIT lost.
  ids.cannot = await lostReply(1);
  names.cannot = lockName(token, ids.cannot);
  assert.ok(s.proxy!.statements.some((x) => x.text === getLock(names.cannot)), `not built: the apply asked for the lock the test works out (${names.cannot})`);
  heldFrom.checking = s.proxy!.statements.length;
  await restartServe(s, FAST);
  await waitFor(
    `the change to say "${CANNOT}" under R12`,
    async () => {
      const reason = String(recordOf(ids.cannot).statusReason ?? '');
      return reason.startsWith(`Unknown. ${CANNOT}`) && reason.includes(SEALED);
    },
    60_000,
    50,
  );
  reasonBefore = String(recordOf(ids.cannot).statusReason);
  formBefore = await C.openClose(s.browser, ids.cannot, 'written');
  // A session of the account with no privilege takes the change's lock, and holds it.
  holders.cannot = await hold(names.cannot);
  heldFrom.cannot = s.proxy!.statements.length;
  await waitFor(
    'two recovery rounds of each change under its held lock (a third begun)',
    async () => asked('cannot', heldFrom.cannot) >= 3 && asked('checking', heldFrom.checking) >= 3,
    60_000,
    100,
  );
});

after(async () => {
  for (const c of Object.values(holders)) {
    await c?.value('SELECT RELEASE_ALL_LOCKS()').catch(() => null);
    await c?.end().catch(() => {});
  }
  s?.proxy?.disarm();
  await s?.stop();
});

test('MY-R33-01 (R33, A17-2): a session with no privilege holds the change\'s lock through recovery rounds: a change Chopmark cannot decide keeps its reason, stays under Needs a look, offers the three closing actions, its next step does not say status will show the outcome, and a close posted then is accepted and recorded', async () => {
  const id = ids.cannot;
  const problems: string[] = [];
  if ((await holders.cannot.value(`SELECT IS_USED_LOCK(${literal(names.cannot)}) = CONNECTION_ID()`)) !== '1') problems.push('not built: the account with no privilege no longer holds the change\'s lock');
  const rounds = asked('cannot', heldFrom.cannot);
  if (rounds < 3) problems.push(`not built: recovery asked for the lock ${rounds} times since it was taken`);
  const now = recordOf(id);
  if (now.status !== 'unknown') problems.push(`the change is ${now.status}`);
  if (now.statusReason !== reasonBefore) problems.push(`the reason was rewritten while the lock was held: ${JSON.stringify(now.statusReason)} (it was ${JSON.stringify(reasonBefore)})`);
  if (!C.needsALook((await s.browser.get(s.browser.path('/'))).text).ids.includes(id)) problems.push('the change is not under Needs a look');
  const offered = C.offered((await s.browser.open(id)).html);
  if (JSON.stringify(offered) !== JSON.stringify(C.ACTS)) problems.push(`its page offers ${JSON.stringify(offered)}, not the three closing actions`);
  const st = await statusOf(id);
  if (st.status !== 'unknown' || !String(st.status_reason ?? '').startsWith(`Unknown. ${CANNOT}`)) problems.push(`the agent's status: ${st.status}: ${st.status_reason}`);
  if (SETTLES.test(String(st.next_step))) problems.push(`the agent's next step says the outcome will show by itself: ${st.next_step}`);
  if (!/cannot decide/i.test(String(st.next_step))) problems.push(`the agent's next step does not say that Chopmark cannot decide: ${st.next_step}`);
  // The close, posted while the lock is held: the form the page offers now, or, when it offers
  // none, the one drawn before the lock was taken (as the audit posted it).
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
    if (after.closed?.recorded !== 'written') problems.push(`nothing was recorded: closed is ${JSON.stringify(after.closed ?? null)}`);
    if (after.status !== 'unknown' || after.statusReason !== reasonBefore) problems.push(`the close changed Chopmark's own status or reason: ${after.status}: ${after.statusReason}`);
    if (C.offered((await s.browser.open(id)).html).length > 0) problems.push('the closed change still offers the closing actions');
    if (after.closed) closedKeys = keysBefore;
  }
  assert.deepEqual(problems, []);
});

test('MY-R33-02 (R33, the control): a change still being checked whose lock the same account holds is not closable: no closing action, not under Needs a look, a posted close refused and not recorded', async () => {
  const id = ids.checking;
  const problems: string[] = [];
  const rounds = asked('checking', heldFrom.checking);
  if (rounds < 3) problems.push(`not built: recovery asked for the lock ${rounds} times since serve started again`);
  const now = recordOf(id);
  if (now.status !== 'unknown' || String(now.statusReason ?? '').startsWith(`Unknown. ${CANNOT}`) || now.closed) problems.push(`the state: the change is ${now.status}: ${now.statusReason}`);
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

test('MY-R33-03 (R33): once the lock is let go, the change closed while it was held stays closed, with its reason as it was', async () => {
  await holders.cannot.value(`SELECT RELEASE_LOCK(${literal(names.cannot)})`);
  const from = s.proxy!.statements.length;
  // A few recovery rounds with the lock free (a closed change is not read again, so none may ask for its lock).
  await sleep(1_500);
  const problems: string[] = [];
  const back = recordOf(ids.cannot);
  if (back.status !== 'unknown') problems.push(`after the lock was let go the change is ${back.status}`);
  if (back.statusReason !== reasonBefore) problems.push(`after the lock was let go the reason is ${JSON.stringify(back.statusReason)}`);
  if (closedKeys === undefined) problems.push('MY-R33-01 did not close the change (see its failure)');
  else if (back.closed?.recorded !== 'written') problems.push(`after the lock was let go the record holds no close: ${JSON.stringify(back.closed ?? null)}`);
  if (closedKeys !== undefined && asked('cannot', from) > 0) problems.push(`recovery asked for the closed change's lock ${asked('cannot', from)} times after the close`);
  assert.deepEqual(problems, []);
});
