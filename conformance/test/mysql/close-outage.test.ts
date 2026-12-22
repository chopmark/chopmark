// Ruling R27 of the owner's decisions (Addendum 8, 22 December 2026; audit A16-1 in
// R2-audit-close-and-reject.md), on a MySQL install: an outage does not take "cannot decide" away.
// A recovery round that could not reach the database gives no verdict and saves no reason, so a
// change Chopmark had given up settling stays "cannot decide", stays under "Needs a look", and can be
// closed while the database is away. A refused close never says that Chopmark "is still finding
// out" when it could not reach the database. The Postgres side is ../close-outage.test.ts.
//
//   MY-R27-01  a change Chopmark cannot decide; the database becomes unreachable; after at least two
//              recovery rounds that tried to reach it, the change's reason is as it was, byte for
//              byte (B18 adds "Before this round, Chopmark could not decide ..." to the reason of a
//              round that could not read, which no longer counts as "cannot decide"); it is under
//              Needs a look; its page offers the three closing actions; a close posted then is
//              accepted and recorded, and Chopmark's own status and reason stay as they were
//   MY-R27-02  a change Chopmark is still settling ("Checking") when the outage begins: a close posted
//              for it is refused, nothing is recorded, and the refusal does not say that Chopmark is
//              still finding out
//   MY-R27-03  the database back: the change closed in the outage stays closed, its reason as it was
//
// How the outage is made: serve reaches MySQL through the fault proxy (helpers/proxy.ts), a Unix
// socket in the test's directory. The proxy is sent to a socket of this file (the dead end) that
// takes each connection and closes it at once, and counts them: so the test knows that serve tried to
// reach the server. MySQL's recovery reads a change it cannot decide less and less often, so the
// outage starts right after the change says so (its next rounds are due within seconds), and the
// case waits at least 6 s and at least three tries at the dead end (a health check takes at most one
// in 5 s, so two of them or more are recovery's). "Cannot decide" is reached as in close-unknown.test.ts.

import assert from 'node:assert/strict';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { waitFor } from '../helpers/chopmark.ts';
import * as C from '../helpers/closing.ts';
import * as P from '../helpers/page-states.ts';
import { PASSPHRASE, restartServe, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE payouts (id INT PRIMARY KEY, status VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO payouts VALUES (1, 'queued'), (2, 'queued'), (3, 'queued');
`;
const BASE = { CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '1500', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200', CHOPMARK_LIMIT_PASSPHRASE_MAX_FAILURES: '12' };
const SLOW = { ...BASE, CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '600000' };
const FAST = { ...BASE, CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300' };
const CANNOT = 'Chopmark cannot decide this from the database';
const STILL_FINDING_OUT = /still finding out/i;

/** A Unix socket that takes each connection and closes it at once, and counts them. */
class DeadEnd {
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();
  connections = 0;
  readonly path: string;
  constructor(path: string) {
    this.path = path;
  }

  async start(): Promise<void> {
    if (existsSync(this.path)) unlinkSync(this.path);
    this.server = createServer((socket) => {
      this.connections++;
      this.sockets.add(socket);
      socket.on('error', () => {});
      socket.destroy();
    });
    await new Promise<void>((resolveListen) => this.server!.listen(this.path, () => resolveListen()));
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    const server = this.server;
    this.server = null;
    if (server) await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    if (existsSync(this.path)) unlinkSync(this.path);
  }
}

let s: MysqlScenario;
let dead: DeadEnd;
const ids = {} as Record<'cannot' | 'checking', string>;
let reasonBefore = '';
let closedKeys: string[] | undefined;

const recordOf = (id: string) => JSON.parse(readFileSync(join(s.dataDir, 'changes', `${id}.json`), 'utf8'));
const statusOf = (id: string) => s.agent.call('status', { change_id: id });

async function health(): Promise<{ reachable?: boolean }> {
  return JSON.parse((await s.browser.get(s.browser.path('/health'))).text);
}

/** As close-unknown.test.ts: approves a payout set to sent while the proxy loses the reply to COMMIT; then the application holds the row. */
async function lostThenHeld(row: number): Promise<string> {
  const p = await s.agent.call('propose', { table: 'app.payouts', reason: `Mark payout ${row} as sent.`, operations: [{ key: { id: String(row) }, set: { status: 'sent' } }] });
  const fired = s.proxy!.arm('COMMIT', 'drop-after');
  const r = await s.browser.decide(p.change_id, 'approve', PASSPHRASE);
  assert.equal(r.status, 303, `approving ${p.change_id} gave ${r.status}`);
  await fired;
  await s.db.exec(`UPDATE app.payouts SET status = 'held' WHERE id = ${row}`);
  return p.change_id;
}

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.payouts'], viaProxy: true, serveEnv: SLOW });
  dead = new DeadEnd(join(s.mysql.dir, 'dead.sock'));
  await dead.start();
  ids.cannot = await lostThenHeld(1);
  await restartServe(s, FAST);
  await waitFor(`the change to say "${CANNOT}"`, async () => String(recordOf(ids.cannot).statusReason ?? '').startsWith(`Unknown. ${CANNOT}`), 120_000, 100);
  reasonBefore = String(recordOf(ids.cannot).statusReason);
  // A change Chopmark is still settling when the outage begins: its COMMIT's reply is lost, and every
  // connection after that goes to the dead end.
  const p = await s.agent.call('propose', { table: 'app.payouts', reason: 'Mark payout 2 as sent.', operations: [{ key: { id: '2' }, set: { status: 'sent' } }] });
  ids.checking = p.change_id;
  const fired = s.proxy!.arm('COMMIT', 'drop-after');
  const decided = s.browser.decide(ids.checking, 'approve', PASSPHRASE);
  await fired;
  // No connection made before stays open to the server: the proxy is stopped (which closes them
  // all) and started again in front of the dead end.
  await s.proxy!.stop();
  s.proxy!.retarget(dead.path);
  await s.proxy!.start();
  const tried = dead.connections;
  const since = Date.now();
  assert.equal((await decided).status, 303);
  await waitFor('serve to find the database unreachable', async () => (await health()).reachable === false, 30_000, 300);
  await waitFor('recovery rounds into the outage', async () => dead.connections - tried >= 3 && Date.now() - since >= 6_000, 60_000, 200);
});

after(async () => {
  await s?.stop();
  await dead?.stop();
});

test('MY-R27-01 (R27): recovery rounds into an outage, a change Chopmark cannot decide keeps its reason, stays under Needs a look, offers the three closing actions, and a close posted then is accepted and recorded', async () => {
  const id = ids.cannot;
  const problems: string[] = [];
  const now = recordOf(id);
  if (now.status !== 'unknown') problems.push(`the change is ${now.status}`);
  if (now.statusReason !== reasonBefore) problems.push(`the reason was rewritten in the outage: ${JSON.stringify(now.statusReason)} (it was ${JSON.stringify(reasonBefore)})`);
  if (!C.needsALook((await s.browser.get(s.browser.path('/'))).text).ids.includes(id)) problems.push('the change is not under Needs a look');
  const offered = C.offered((await s.browser.open(id)).html);
  if (JSON.stringify(offered) !== JSON.stringify(C.ACTS)) problems.push(`its page offers ${JSON.stringify(offered)}, not the three closing actions`);
  const st = await statusOf(id);
  if (st.status !== 'unknown' || !String(st.status_reason ?? '').includes(CANNOT)) problems.push(`the agent's status: ${st.status}: ${st.status_reason}`);
  const keysBefore = Object.keys(recordOf(id));
  const form = await C.openClose(s.browser, id, 'dismiss');
  if (typeof form === 'string') problems.push(`the close cannot be opened in the outage: ${form}`);
  else {
    const r = await C.postClose(s.browser, form, PASSPHRASE);
    if (r.status !== 303) {
      problems.push(`a close posted in the outage was answered ${r.status}: ${JSON.stringify(P.text(r.text).slice(0, 300))}`);
      if (STILL_FINDING_OUT.test(P.text(r.text))) problems.push('the refusal says Chopmark is still finding out, though it could not reach the database');
    }
    const after = recordOf(id);
    if (!Object.keys(after).some((k) => !keysBefore.includes(k))) problems.push('nothing was recorded');
    if (after.status !== 'unknown' || after.statusReason !== reasonBefore) problems.push(`the close changed Chopmark's own status or reason: ${after.status}: ${after.statusReason}`);
  }
  closedKeys = keysBefore;
  assert.deepEqual(problems, []);
});

test('MY-R27-02 (R27): in the outage, a close of a change Chopmark is still settling is refused, records nothing, and does not say that Chopmark is still finding out', async () => {
  const id = ids.checking;
  const problems: string[] = [];
  const now = recordOf(id);
  if (now.status !== 'unknown' || String(now.statusReason).startsWith(`Unknown. ${CANNOT}`)) problems.push(`the state: the change is ${now.status}: ${now.statusReason}`);
  const page = await s.browser.open(id);
  if (C.offered(page.html).length > 0) problems.push(`a change Chopmark is still settling offers ${JSON.stringify(C.offered(page.html))}`);
  const keysBefore = Object.keys(recordOf(id)).sort();
  const r = await s.browser.post(s.browser.path(`/changes/${id}/close`), { csrf: page.csrf, digest: String(now.digest), recorded: 'dismiss', passphrase: PASSPHRASE });
  if (r.status < 400 || r.status >= 500) problems.push(`the close was answered ${r.status}, not refused: ${JSON.stringify(P.text(r.text).slice(0, 300))}`);
  if (STILL_FINDING_OUT.test(P.text(r.text))) problems.push(`the refusal says Chopmark is still finding out, though it could not reach the database: ${JSON.stringify(P.text(r.text).slice(0, 400))}`);
  const added = Object.keys(recordOf(id)).filter((k) => !keysBefore.includes(k));
  if (added.length > 0) problems.push(`the refused close added ${JSON.stringify(added)} to the record`);
  assert.deepEqual(problems, []);
});

test('MY-R27-03 (R27): once the database answers again, the change closed in the outage stays closed, with its reason as it was', async () => {
  s.proxy!.retarget(s.mysql.socket);
  await waitFor('the database to answer again', async () => (await health()).reachable === true, 30_000, 300);
  await new Promise((r) => setTimeout(r, 1_500));
  const problems: string[] = [];
  const back = recordOf(ids.cannot);
  if (back.status !== 'unknown') problems.push(`after the outage the change is ${back.status}`);
  if (back.statusReason !== reasonBefore) problems.push(`after the outage the reason is ${JSON.stringify(back.statusReason)}`);
  if (closedKeys === undefined || !Object.keys(back).some((k) => !closedKeys!.includes(k))) problems.push('after the outage the record holds no close');
  assert.deepEqual(problems, []);
});
