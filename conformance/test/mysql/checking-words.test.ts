// Ruling R34 of the owner's decisions (Addendum 9, 22 December 2026; audit A17-3 in
// M8-audit-r12-build.md), on a MySQL install: no sentence promises what ruling R12 took away. On
// MySQL a marker row never shows that a change committed: a COMMIT that took effect ends "cannot
// decide", and a person closes it. So while a change is still being checked, neither the agent's
// status (its reason and its next step) nor the change's page says that Chopmark "will find out
// whether it committed" (from its marker row, or as recovery), that it "will find out from the marker
// table", that status shows the outcome "once it can tell", or that Chopmark "marks this change
// Applied". They say what can happen instead, in these words (R34_NONE, R34_ONE, R34_NEXT_STEP below):
// with no marker row and the rows as they were, "not applied"; with one, a person looks.
//
//   MY-R34-01  a lost reply to COMMIT (apply.rs `commit_unknown`): the reason, the next step and the
//              page, before any round of recovery
//   MY-R34-02  an error in reply to COMMIT (an ERR packet instead of the OK; the server committed): the
//              same
//   MY-R34-03  chopmark.applied could not be read before anything was written (apply.rs `unreadable`:
//              the connection lost at the apply's first read of the table): the same
//   MY-R34-04  serve stopped while applying (service.rs `mark_interrupted`): serve killed while its
//              COMMIT was held at the proxy, MySQL rolled back, serve started again; read while the
//              first round of recovery waits at the proxy before its GET_LOCK: the same
//
// Postgres keeps its own sentences (PG-R34-01 in ../close-outage.test.ts pins the one after a lost
// reply). Recovery runs every 10 minutes here, so no round reads a change before the case does,
// except in MY-R34-04, where serve starts again and its first round is held at the proxy.
//
// These fail on the build of R12 (B19), which says "Chopmark will find out whether it committed from
// its marker row in chopmark.applied." (apply.rs:1017), "Recovery will find out whether it
// committed." (service.rs:714), "Chopmark will find out from the marker table" (apply.rs:120), "status
// shows the outcome once it can tell" (view.rs:506), and on the page "marks this change Applied or Not
// applied once what it reads shows which" (detail.rs, the MySQL "Checking whether this was written."
// banner).

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Browser, connectAgent, startServer, waitFor } from '../helpers/chopmark.ts';
import * as C from '../helpers/closing.ts';
import * as P from '../helpers/page-states.ts';
import { markers, openTransactions } from './helpers/inspect.ts';
import { literal } from './helpers/mysql-server.ts';
import { CANNOT } from './helpers/no-witness.ts';
import { packets } from './helpers/proxy.ts';
import { PASSPHRASE, startMysqlScenario, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE payouts (id INT PRIMARY KEY, status VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO payouts VALUES (1, 'queued'), (2, 'queued'), (3, 'queued'), (4, 'queued');
`;
const SLOW = {
  CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '1500',
  CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200',
  CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '3600000',
  CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '600000',
};

/** R34: what can happen on MySQL with no marker row, said in the reason (and on the page). */
const R34_NONE = 'If chopmark.applied holds no marker row for this change and its rows are as they were before it, Chopmark marks it not applied.';
/** R34: what can happen with one. */
const R34_ONE = 'If it holds one, a person must look.';
/** R34: the agent's next step for a MySQL change still being checked (view.rs, UNKNOWN_WHILE_READING_NEXT_STEP). */
const R34_NEXT_STEP =
  'Do not propose this change again. Tell the person what status_reason says. Chopmark keeps reading the database. If chopmark.applied holds no marker row for this change and its rows are as they were before it, status will say not applied. If it holds one, a person must look.';
/** What R12 took away, said anywhere in the reason, the next step or the page: never on MySQL. */
const PROMISES: [RegExp, string][] = [
  [/will find out whether it committed/i, 'that Chopmark (or recovery) will find out whether it committed'],
  [/will find out from the marker table/i, 'that Chopmark will find out from the marker table'],
  [/once it can tell/i, 'that status shows the outcome once Chopmark can tell'],
  [/marks this change Applied/, 'that Chopmark marks this change Applied'],
];

let s: MysqlScenario;

const recordOf = (id: string) => JSON.parse(readFileSync(join(s.dataDir, 'changes', `${id}.json`), 'utf8'));
const propose = async (row: number): Promise<string> =>
  (await s.agent.call('propose', { table: 'app.payouts', reason: `Mark payout ${row} as sent.`, operations: [{ key: { id: String(row) }, set: { status: 'sent' } }] })).change_id;

/**
 * What R34 asks of a change still being checked whose reason begins `lead`: the agent's status
 * (reason and next step) and the page's pane say none of PROMISES; the reason holds R34_NONE then
 * R34_ONE; the next step is R34_NEXT_STEP; the pane holds both sentences (in any capitals, so that
 * the page may name the status "Not applied").
 */
async function r34Problems(id: string, lead: string): Promise<string[]> {
  const out: string[] = [];
  const st = await s.agent.call('status', { change_id: id });
  const reason = String(st.status_reason ?? '');
  const step = String(st.next_step ?? '');
  const pane = P.text(C.paneOf((await s.browser.open(id)).html));
  if (st.status !== 'unknown' || reason.startsWith(`Unknown. ${CANNOT}`) || !reason.startsWith(lead)) {
    out.push(`not built: the change is not still being checked with the reason the case makes (it should begin ${JSON.stringify(lead)}): ${st.status}: ${reason}`);
  }
  for (const [where, text] of [["the agent's status_reason", reason], ["the agent's next_step", step], ['the page', pane]] as const) {
    for (const [promise, what] of PROMISES) {
      const at = text.search(promise);
      if (at >= 0) out.push(`${where} says ${what}: ${JSON.stringify(text.slice(Math.max(0, at - 120), at + 80))}`);
    }
  }
  if (!reason.includes(`${R34_NONE} ${R34_ONE}`)) out.push(`the reason does not say, word for word, ${JSON.stringify(`${R34_NONE} ${R34_ONE}`)}: ${reason}`);
  if (step !== R34_NEXT_STEP) out.push(`the next step is not, word for word, ${JSON.stringify(R34_NEXT_STEP)}: ${step}`);
  const lower = pane.toLowerCase();
  for (const sentence of [R34_NONE, R34_ONE]) if (!lower.includes(sentence.toLowerCase())) out.push(`the page does not say ${JSON.stringify(sentence)}`);
  return out;
}

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.payouts'], viaProxy: true, serveEnv: SLOW });
});

after(async () => {
  s?.proxy?.disarm();
  if (s?.proxy?.holding()) s.proxy.release('drop');
  await s?.stop();
});

test('MY-R34-01 (R34, A17-3): after a lost reply to COMMIT, while the change is still being checked, neither the agent\'s status nor the page says Chopmark will find out whether it committed; they say what can happen on MySQL', async () => {
  const id = await propose(1);
  const fired = s.proxy!.arm('COMMIT', 'drop-after');
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  assert.match(await fired, /dropped the reply to COMMIT/);
  assert.deepEqual(await r34Problems(id, 'The reply to COMMIT was lost ('), []);
});

test('MY-R34-02 (R34, A17-3): after an error in reply to COMMIT (the server committed), the same', async () => {
  const id = await propose(2);
  const fired = s.proxy!.arm('COMMIT', 'replace-reply', { payloads: [packets.err(1180, 'HY000', 'Got error 1 - Operation not permitted during COMMIT (injected)')] });
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  assert.match(await fired, /replaced the reply to COMMIT/);
  assert.deepEqual(await r34Problems(id, "MySQL replied to COMMIT, but not with a reply Chopmark can trust ("), []);
});

test('MY-R34-03 (R34, A17-3): when chopmark.applied could not be read before anything was written, the same: never that Chopmark will find out from the marker table', async () => {
  const id = await propose(3);
  // The apply's first read of chopmark.applied, in its transaction: the connection is lost there.
  const fired = s.proxy!.arm('SELECT 1 FROM `chopmark`.`applied` WHERE FALSE', 'drop-before');
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  assert.match(await fired, /dropped before forwarding/);
  assert.equal(await s.db.value('SELECT status FROM app.payouts WHERE id = 3'), 'queued', 'not built: nothing was written');
  assert.deepEqual(await markers(s.db, id), [], 'not built: no marker row');
  assert.deepEqual(await r34Problems(id, 'Chopmark could not read chopmark.applied to see whether an earlier attempt applied this change ('), []);
});

test('MY-R34-04 (R34, A17-3): a change serve stopped while applying, read when serve has started again and before recovery reads it: the same, never that recovery will find out whether it committed', async () => {
  const id = await propose(4);
  const token = String(await s.db.value("SELECT digest FROM chopmark.applied WHERE approver = 'chopmark init'"));
  const name = `chopmark_apply_${createHash('sha256').update(`${token}\n${id}`).digest('hex').slice(0, 40)}`;
  // COMMIT held at the proxy; serve killed there. The proxy then closes the server's side, so MySQL
  // rolls the transaction back: COMMIT never reached it.
  const paused = s.proxy!.arm('COMMIT', 'pause');
  const approval = s.browser.decide(id, 'approve', PASSPHRASE).catch(() => null);
  await paused;
  await s.server.kill();
  await approval;
  await waitFor("the apply's transaction to end in MySQL", async () => (await openTransactions(s.db, WRITER)).length === 0, 30_000, 100);
  await waitFor("the change's lock to be free", async () => (await s.db.value(`SELECT IS_FREE_LOCK(${literal(name)})`)) === '1', 30_000, 100);
  assert.equal(await s.db.value('SELECT status FROM app.payouts WHERE id = 4'), 'queued', 'not built: nothing committed');
  assert.deepEqual(await markers(s.db, id), [], 'not built: no marker row');
  const record = recordOf(id);
  assert.equal(record.status, 'approved', 'not built: the outcome was never recorded');
  assert.ok(record.attempt, 'not built: the attempt is on record');
  // serve again; its first round of recovery for this change is held at its first statement.
  const held = s.proxy!.arm(`SELECT GET_LOCK('${name}', 0)`, 'pause');
  await s.agent.close().catch(() => {});
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port, env: SLOW });
  s.agent = await connectAgent(s.server.base, s.token);
  s.browser = await Browser.unlocked(s.port, PASSPHRASE);
  try {
    await Promise.race([held, new Promise((_, reject) => setTimeout(() => reject(new Error('recovery never asked for the change\'s lock')), 30_000))]);
    assert.deepEqual(await r34Problems(id, 'Chopmark stopped while applying this change.'), []);
  } finally {
    s.proxy!.disarm();
    if (s.proxy!.holding()) s.proxy!.release('forward');
  }
});
