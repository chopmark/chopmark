// Ruling R27 of the owner's decisions (Addendum 8, 22 December 2026; audit A16-1 in
// R2-audit-close-and-reject.md), on Postgres: an outage does not take "cannot decide" away. A
// recovery round that could not reach the database gives no verdict and saves no reason, so a change
// Chopmark had given up settling stays "cannot decide", stays under "Needs a look", and can be closed
// while the database is away, as NOTES, DESIGN section 30 and INTERFACE say. And a refused close
// never says that Chopmark "is still finding out" when it could not reach the database. The MySQL
// side is mysql/close-outage.test.ts.
//
//   PG-R27-01  a change Chopmark cannot decide; the database becomes unreachable; after at least two
//              recovery rounds that tried to reach it, the change's reason is as it was, byte for
//              byte; it is under Needs a look; its page offers the three closing actions; the agent's
//              status still says Chopmark cannot decide; a close posted then is accepted and
//              recorded, and Chopmark's own status and reason stay as they were
//   PG-R27-02  a change Chopmark is still settling ("Checking") when the outage begins: a close posted
//              for it is refused, nothing is recorded, and the refusal does not say that Chopmark is
//              still finding out
//   PG-R27-03  the database back: the change closed in the outage stays closed, its reason as it was
//   PG-R34-01  (ruling R34, Addendum 9) the change still being checked keeps Postgres's own sentence
//              after a lost reply to COMMIT: "Chopmark will find out whether it committed once it can
//              take this change's lock." (R34 changes MySQL's words only)
//
// How the outage is made: serve reaches Postgres through the fault proxy (helpers/proxy.ts). The
// proxy is sent to a listener of this file (DeadEnd), which reads each session's startup packet,
// keeps its application_name, and closes it, as a database that is going down would. So the test
// knows that recovery tried ("chopmark recovery" sessions), and how many times. "Cannot decide" is
// reached as in close-unknown.test.ts: the reply to COMMIT is lost, recovery's first look is paused,
// the change's marker row is removed, and recovery goes on.
//
// This fails on B18's build: within one round of the outage the reason becomes "Unknown. Recovery
// could not connect: ...", the change leaves Needs a look, offers no close, and its close is refused
// with "... and Chopmark is still finding out whether it was written." (audit A16-1, shown live).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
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
const STILL_FINDING_OUT = /still finding out/i;

/**
 * Where the database was: a TCP listener that reads each session's startup packet (answering "N"
 * to a request for TLS or GSS encryption first), keeps its application_name, and closes it.
 */
class DeadEnd {
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();
  readonly names: string[] = [];
  port = 0;

  async start(): Promise<number> {
    this.server = createServer((socket) => this.accept(socket));
    await new Promise<void>((resolveListen) => this.server!.listen(0, '127.0.0.1', () => resolveListen()));
    this.port = (this.server.address() as AddressInfo).port;
    return this.port;
  }

  private accept(socket: Socket): void {
    this.sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => this.sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (buffer.length < 8) return;
        const length = buffer.readInt32BE(0);
        const code = buffer.readInt32BE(4);
        if (length === 8 && (code === 80877103 || code === 80877104)) {
          buffer = buffer.subarray(8);
          socket.write('N');
          continue;
        }
        if (buffer.length < length) return;
        const fields = buffer.subarray(8, length).toString('utf8').split('\0');
        const at = fields.indexOf('application_name');
        this.names.push(at >= 0 ? (fields[at + 1] ?? '') : '(no name)');
        socket.destroy();
        return;
      }
    });
  }

  count(name: string): number {
    return this.names.filter((n) => n === name).length;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    const server = this.server;
    this.server = null;
    if (server) await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
}

let s: Scenario;
const dead = new DeadEnd();
const ids = {} as Record<'cannot' | 'checking', string>;
let reasonBefore = '';
/** The record's fields before the close of PG-R27-01, once it was accepted. */
let closedKeys: string[] | undefined;

const recordOf = (id: string) => JSON.parse(readFileSync(join(s.dataDir, 'changes', `${id}.json`), 'utf8'));
const statusOf = (id: string) => s.agent.call('status', { change_id: id });

/** As close-unknown.test.ts: approves a change of `row`, loses the reply to its COMMIT, and removes its marker row before recovery reads it. */
async function cannotDecide(row: number): Promise<string> {
  const proposal = await s.agent.call('propose', { table: 'public.t', reason: `Change v of row ${row}.`, operations: [{ key: { id: String(row) }, set: { v: `after ${row}` } }] });
  const id = proposal.change_id as string;
  const committed = s.proxy!.arm('COMMIT', 'drop-after');
  const decided = s.browser.decide(id, 'approve', PASSPHRASE);
  await committed;
  const paused = s.proxy!.arm('LOCK TABLE chopmark.applied IN ACCESS SHARE MODE', 'pause');
  try {
    assert.equal((await decided).status, 303);
    await paused;
    await s.db.query('DELETE FROM chopmark.applied WHERE change_id = $1', [id]);
  } finally {
    if (s.proxy!.holding()) s.proxy!.release('forward');
  }
  await waitFor(`change ${id} to say "${CANNOT_DECIDE}"`, async () => String((await statusOf(id)).status_reason ?? '').includes(CANNOT_DECIDE), 60_000, 200);
  return id;
}

async function health(): Promise<{ reachable?: boolean }> {
  return JSON.parse((await s.browser.get(s.browser.path('/health'))).text);
}

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.t'], viaProxy: true, serveEnv: SERVE_ENV });
  await dead.start();
  ids.cannot = await cannotDecide(2);
  reasonBefore = String(recordOf(ids.cannot).statusReason);
  assert.ok(reasonBefore.startsWith(`Unknown. ${CANNOT_DECIDE}: `), `the state: ${reasonBefore}`);
  // A change Chopmark is still settling when the outage begins: its COMMIT's reply is lost, and
  // every connection after that goes to the dead end, so recovery never gets an answer for it.
  const proposal = await s.agent.call('propose', { table: 'public.t', reason: 'Change v of row 5.', operations: [{ key: { id: '5' }, set: { v: 'after 5' } }] });
  ids.checking = proposal.change_id;
  const committed = s.proxy!.arm('COMMIT', 'drop-after');
  const decided = s.browser.decide(ids.checking, 'approve', PASSPHRASE);
  await committed;
  s.proxy!.retarget(dead.port);
  assert.equal((await decided).status, 303);
  const since = Date.now();
  await waitFor('serve to find the database unreachable', async () => (await health()).reachable === false, 30_000, 300);
  // At least two recovery rounds that tried to reach the database, and a second at least.
  await waitFor('two recovery rounds into the outage', async () => dead.count('chopmark recovery') >= 2 && Date.now() - since >= 1_000, 30_000, 100);
});

after(async () => {
  await s?.stop();
  await dead.stop();
});

test('PG-R27-01 (R27): two recovery rounds into an outage, a change Chopmark cannot decide keeps its reason, stays under Needs a look, offers the three closing actions, and a close posted then is accepted and recorded', async () => {
  const id = ids.cannot;
  const problems: string[] = [];
  const now = recordOf(id);
  if (now.status !== 'unknown') problems.push(`the change is ${now.status}`);
  if (now.statusReason !== reasonBefore) problems.push(`the reason was rewritten in the outage: ${JSON.stringify(now.statusReason)} (it was ${JSON.stringify(reasonBefore)})`);
  if (!C.needsALook(await s.browser.get(s.browser.path('/')).then((r) => r.text)).ids.includes(id)) problems.push('the change is not under Needs a look');
  const offered = C.offered((await s.browser.open(id)).html);
  if (JSON.stringify(offered) !== JSON.stringify(C.ACTS)) problems.push(`its page offers ${JSON.stringify(offered)}, not the three closing actions`);
  const st = await statusOf(id);
  if (st.status !== 'unknown' || !String(st.status_reason ?? '').includes(CANNOT_DECIDE)) problems.push(`the agent's status: ${st.status}: ${st.status_reason}`);
  // The close, posted during the outage. Recovery may write its own fields; a close adds one.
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
    if (C.offered((await s.browser.open(id)).html).length > 0) problems.push('the closed change still offers the closing actions');
  }
  closedKeys = keysBefore;
  assert.deepEqual(problems, []);
});

test('PG-R27-02 (R27): in the outage, a close of a change Chopmark is still settling is refused, records nothing, and does not say that Chopmark is still finding out', async () => {
  const id = ids.checking;
  const problems: string[] = [];
  const now = recordOf(id);
  if (now.status !== 'unknown' || String(now.statusReason).startsWith(`Unknown. ${CANNOT_DECIDE}`)) problems.push(`the state: the change is ${now.status}: ${now.statusReason}`);
  const page = await s.browser.open(id);
  if (C.offered(page.html).length > 0) problems.push(`a change Chopmark is still settling offers ${JSON.stringify(C.offered(page.html))}`);
  // Recovery may write its own fields meanwhile; a close would add a field of its own.
  const keysBefore = Object.keys(recordOf(id)).sort();
  const r = await s.browser.post(s.browser.path(`/changes/${id}/close`), { csrf: page.csrf, digest: String(now.digest), recorded: 'dismiss', passphrase: PASSPHRASE });
  if (r.status < 400 || r.status >= 500) problems.push(`the close was answered ${r.status}, not refused: ${JSON.stringify(P.text(r.text).slice(0, 300))}`);
  if (STILL_FINDING_OUT.test(P.text(r.text))) problems.push(`the refusal says Chopmark is still finding out, though it could not reach the database: ${JSON.stringify(P.text(r.text).slice(0, 400))}`);
  const added = Object.keys(recordOf(id)).filter((k) => !keysBefore.includes(k));
  if (added.length > 0) problems.push(`the refused close added ${JSON.stringify(added)} to the record`);
  assert.deepEqual(problems, []);
});

// Ruling R34 (Addendum 9, audit A17-3) changes MySQL's words only: on Postgres recovery does find out
// whether a COMMIT whose reply was lost took effect (Postgres reports the attempt's transaction), so
// the sentence the apply saved stays Postgres's own. The change still being checked here has kept it
// through the outage (no round could reach the database, so none saved a reason).
test('PG-R34-01 (R34, Postgres unchanged): a change whose reply to COMMIT was lost still says Postgres\'s own sentence: Chopmark will find out whether it committed once it can take this change\'s lock', () => {
  const reason = String(recordOf(ids.checking).statusReason);
  assert.match(reason, /^The reply to COMMIT was lost or could not be trusted \(.+\)\. Chopmark will find out whether it committed once it can take this change's lock\.$/s);
});

test('PG-R27-03 (R27): once the database answers again, the change closed in the outage stays closed, with its reason as it was', async () => {
  s.proxy!.retarget(s.cluster.port);
  await waitFor('the database to answer again', async () => (await health()).reachable === true, 30_000, 300);
  // A few recovery rounds with the database back.
  await new Promise((r) => setTimeout(r, 1_500));
  const problems: string[] = [];
  const back = recordOf(ids.cannot);
  if (back.status !== 'unknown') problems.push(`after the outage the change is ${back.status}`);
  if (back.statusReason !== reasonBefore) problems.push(`after the outage the reason is ${JSON.stringify(back.statusReason)}`);
  if (closedKeys === undefined) problems.push('PG-R27-01 did not close the change (see its failure)');
  else if (!Object.keys(back).some((k) => !closedKeys!.includes(k))) problems.push('after the outage the record holds no close');
  assert.deepEqual(problems, []);
});
