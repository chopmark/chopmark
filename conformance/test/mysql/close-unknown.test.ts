// Ruling R1 of the owner's decisions (21 December 2026, R1-rulings-owner-decisions.md), on a
// MySQL install: a person closes a change Chopmark cannot decide ("cannot decide"), with "It was
// written", "It was not written" or "Dismiss". Written by the test author before the build. The
// cases are those of ../close-unknown.test.ts (the Postgres side), and read the pages and the
// record through the same helpers (../helpers/closing.ts). That a change Chopmark is still
// settling ("Checking") offers none of the three is in MY-R6-01 (page-states.test.ts).
//
//   MY-R1-01  the three actions are offered on a change Chopmark cannot decide, and on no pending
//             or applied change
//   MY-R1-02  each is taken like a decision: without the anti-forgery token, or without the
//             passphrase, it is refused as a decision is; a wrong passphrase counts against the
//             decisions' limit; nothing is recorded
//   MY-R1-03  "It was written": the change leaves Needs a look; its page and History say both that
//             Chopmark could not decide and what the person recorded, with a date; it stays
//             "cannot decide" (never applied or not applied, no receipt, in neither of History's
//             Applied and Not applied filters); the record holds the person's act and nothing
//             that says Chopmark applied it; the agent's status says Chopmark could not decide and
//             what the person recorded, and not to propose it again; propose_undo is refused
//             because Chopmark has no proof that it was written
//   MY-R1-04  "It was not written": the same, and the agent may propose it again only if the person asks
//   MY-R1-05  "Dismiss": the same, closed without an outcome
//   MY-R1-06  before the passphrase, the page says that closing cannot be reopened; before "It was
//             not written", that a second proposal would write it twice if it was written after all
//   MY-R1-07  a second close of a closed change (another tab) is refused, and the first stands
//   MY-R1-08  serve started again: recovery's first round reads the change left open and sends
//             no statement for a closed one (neither its marker row nor its lock)
//   MY-R30-01 (ruling R30, Addendum 8) the submit buttons of the two recording actions read
//             "Record: it was written" and "Record: it was not written"
//   MY-R40-01 (ruling R40, Addendum 10) after each close the answer leads to the change in History
//             (History's list, the change selected); the Inbox list holds no closed change; its
//             Inbox address shows it in History
//   MY-R42-01 (ruling R42) History's note for a closed change reads exactly "Recorded: written",
//             "Recorded: not written" or "Dismissed"; the change's own page keeps the full sentence
//
// How "cannot decide" is reached (as page-states.test.ts and the capture of 20 December): the
// change commits and the reply to COMMIT is lost (the fault proxy), the application changes the
// row, and recovery reads it three rounds in a row. MySQL's recovery looks at such a change less
// and less often, so MY-R1-08 starts serve again: a new process reads every unknown change in its
// first round.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { waitFor } from '../helpers/chopmark.ts';
import * as C from '../helpers/closing.ts';
import { generalLogOf, type LogEntry } from './helpers/inspect.ts';
import { carriesId, isMarkerRead, lockCall } from './helpers/round4-write.ts';
import { PASSPHRASE, restartServe, startMysqlScenario, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE payouts (id INT PRIMARY KEY, status VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO payouts VALUES (1, 'queued'), (2, 'queued'), (3, 'queued'), (4, 'queued'), (5, 'queued'), (6, 'queued'), (7, 'queued'), (8, 'queued'), (9, 'queued');
`;
const BASE = { CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '1500', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200', CHOPMARK_LIMIT_PASSPHRASE_MAX_FAILURES: '12' };
/** Recovery waits 10 minutes: an unknown change stays as it is. */
const SLOW = { ...BASE, CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '600000' };
/** Recovery every 0.3 s. */
const FAST = { ...BASE, CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300' };
const CANNOT = 'cannot decide this from the database';

let s: MysqlScenario;
const ids = {} as Record<'written' | 'notWritten' | 'dismissed' | 'twice' | 'open' | 'pending' | 'applied', string>;
const closed = new Set<string>();

const recordOf = (id: string) => JSON.parse(readFileSync(join(s.dataDir, 'changes', `${id}.json`), 'utf8'));
const statusOf = (id: string) => s.agent.call('status', { change_id: id });
const world: C.World = { browser: () => s.browser, agent: () => s.agent, record: recordOf, cannot: CANNOT };

/** Proposes a payout set to sent and approves it while the proxy loses the reply to COMMIT; then the application holds the row. */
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
  ids.written = await lostThenHeld(1);
  ids.notWritten = await lostThenHeld(2);
  ids.dismissed = await lostThenHeld(3);
  ids.twice = await lostThenHeld(4);
  ids.open = await lostThenHeld(5);
  const unknown = [ids.written, ids.notWritten, ids.dismissed, ids.twice, ids.open];
  await restartServe(s, FAST);
  await waitFor(`the five changes to say "${CANNOT}"`, async () => (await Promise.all(unknown.map(statusOf))).every((x) => x.status === 'unknown' && String(x.status_reason).includes(CANNOT)), 120_000, 300);
  ids.applied = (await s.agent.call('propose', { table: 'app.payouts', reason: 'Mark payout 8 as sent.', operations: [{ key: { id: '8' }, set: { status: 'sent' } }] })).change_id;
  assert.equal((await s.browser.decide(ids.applied, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await statusOf(ids.applied)).status, 'applied');
  ids.pending = (await s.agent.call('propose', { table: 'app.payouts', reason: 'Mark payout 9 as sent.', operations: [{ key: { id: '9' }, set: { status: 'sent' } }] })).change_id;
});

after(async () => {
  await s?.stop();
});

test('MY-R1-01 (R1): "It was written", "It was not written" and "Dismiss" are offered on a change Chopmark cannot decide, and on no pending or applied change', async () => {
  const others = [
    ['a pending change', ids.pending, ['', '?decide=approve', '?decide=reject']],
    ['an applied change', ids.applied, ['', '?in=history']],
  ] as const;
  assert.deepEqual(await C.offeredProblems(world, ids.open, [...others]), []);
});

test('MY-R1-02 (R1): each action is taken like a decision: refused without the anti-forgery token or without the passphrase, as a decision is; a wrong passphrase counts against the decisions\' limit; nothing is recorded', async () => {
  assert.deepEqual(await C.takenLikeADecision(world, ids.open, ids.pending, PASSPHRASE), []);
});

/** The answer to each close and where its form was posted, for ruling R40. */
const answers = new Map<string, { act: C.Act; response?: import('../helpers/chopmark.ts').HttpResponse; action?: string }>();

async function closeAndCheck(id: string, act: C.Act): Promise<string[]> {
  const r = await C.closeAndCheck(world, id, act, PASSPHRASE);
  if (r.closed) closed.add(id);
  answers.set(id, { act, response: r.response, action: r.action });
  return r.problems;
}

test('MY-R1-03 (R1): "It was written": out of Needs a look; the page and History say that Chopmark could not decide and that a person recorded it was written, with a date; still "cannot decide", no receipt, in neither filter; the record holds the act; the agent is told; propose_undo is refused (no proof it was written)', async () => {
  assert.deepEqual(await closeAndCheck(ids.written, 'written'), []);
});

test('MY-R1-04 (R1): "It was not written": as MY-R1-03, and the agent may propose the change again only if the person asks', async () => {
  assert.deepEqual(await closeAndCheck(ids.notWritten, 'not written'), []);
});

test('MY-R1-05 (R1): "Dismiss": as MY-R1-03, closed without an outcome', async () => {
  assert.deepEqual(await closeAndCheck(ids.dismissed, 'dismiss'), []);
});

// ---- R40, R42 (Addendum 10, the capture of the final build): where a close leads, History's note ----
// Before MY-R1-08, which starts serve again: each answer's address is under this session's own path.

test('MY-R40-01 (R40): after each of the three closes, the answer leads to that change in History (History\'s list, the change selected), the Inbox list holds no closed change, and the change\'s Inbox address shows it in History', async () => {
  const problems: string[] = [];
  for (const id of [ids.written, ids.notWritten, ids.dismissed]) {
    const a = answers.get(id);
    if (!a) problems.push(`${id} was not closed (MY-R1-03 to MY-R1-05)`);
    else problems.push(...(await C.closedInHistoryProblems(world, id, a.act, a.response, a.action)));
  }
  assert.deepEqual(problems, []);
});

test('MY-R42-01 (R42): History\'s note for a closed change reads exactly "Recorded: written", "Recorded: not written" or "Dismissed"; the change\'s own page keeps the full sentence', async () => {
  const problems: string[] = [];
  for (const [id, act] of [[ids.written, 'written'], [ids.notWritten, 'not written'], [ids.dismissed, 'dismiss']] as const) problems.push(...(await C.historyNoteProblems(world, id, act)));
  assert.deepEqual(problems, []);
});

test('MY-R1-06 (R1): before the passphrase, the page says that closing cannot be reopened; before "It was not written", that if it was written after all and the agent proposes it again, it is written twice', async () => {
  const problems = await C.warningProblems(world, ids.open);
  assert.equal(recordOf(ids.open).status, 'unknown', 'nothing was posted');
  assert.deepEqual(problems, []);
});

test('MY-R1-07 (R1): a second close of a closed change, sent from another tab, is refused, and the first stands', async () => {
  const r = await C.secondCloseProblems(world, ids.twice, PASSPHRASE);
  if (r.closed) closed.add(ids.twice);
  assert.deepEqual(r.problems, []);
});

/** The names of the change locks in the writer's log, each with the change it was taken for: the next statement of the same connection that carries one of `changes`. */
function lockNames(log: LogEntry[], changes: string[]): Map<string, string> {
  const out = new Map<string, string>();
  const queries = log.filter((e) => e.command === 'Query' || e.command === 'Execute');
  queries.forEach((e, i) => {
    const call = /GET_LOCK/i.test(e.argument) ? lockCall(e.argument) : null;
    if (!call) return;
    const next = queries.slice(i + 1).find((x) => x.thread === e.thread && changes.some((id) => carriesId(x.argument, id)));
    const id = next && changes.find((c) => carriesId(next.argument, c));
    if (id && !out.has(call.name)) out.set(call.name, id);
  });
  return out;
}

test('MY-R1-08 (R1): serve started again: recovery\'s first round reads the change left open and sends no statement for a closed change, neither of its marker row nor of its lock', async () => {
  const shut = [ids.written, ids.notWritten, ids.dismissed, ids.twice];
  const problems: string[] = [];
  for (const id of shut) if (!closed.has(id)) problems.push(`${id} was not closed (MY-R1-03 to MY-R1-05, MY-R1-07)`);
  const earlier = await generalLogOf(s.db, WRITER);
  const locks = lockNames(earlier, [...shut, ids.open]);
  for (const id of [...shut, ids.open]) {
    if (!earlier.some((e) => isMarkerRead(e.argument, id))) problems.push(`the writer's log holds no read of the marker row of ${id} before: this case cannot see them`);
  }
  const mark = earlier.length;
  await restartServe(s, FAST);
  await waitFor('recovery\'s first round to read the marker row of the change left open', async () => (await generalLogOf(s.db, WRITER)).slice(mark).some((e) => isMarkerRead(e.argument, ids.open)), 30_000, 200);
  // The round goes on past the change left open: wait for it to end (a second read of that change).
  await waitFor('a second round', async () => (await generalLogOf(s.db, WRITER)).slice(mark).filter((e) => isMarkerRead(e.argument, ids.open)).length >= 2, 30_000, 200).catch(() => {});
  const since = (await generalLogOf(s.db, WRITER)).slice(mark).filter((e) => e.command === 'Query' || e.command === 'Execute');
  for (const id of shut) {
    const names = [...locks].filter(([, of]) => of === id).map(([name]) => name);
    const sent = since.filter((e) => carriesId(e.argument, id) || names.some((name) => (lockCall(e.argument)?.name ?? '') === name));
    if (sent.length > 0) problems.push(`${id}: after it was closed, recovery sent ${sent.length} statements for it, the first: ${sent[0]!.argument.slice(0, 300)}`);
  }
  assert.deepEqual(problems, []);
});

// ---- R30 (Addendum 8, 22 December 2026; audit A16-9): the two recording buttons say what they record ----

test('MY-R30-01 (R30): the submit buttons of "It was written" and "It was not written" read exactly "Record: it was written" and "Record: it was not written"', async () => {
  assert.deepEqual(await C.submitProblems(world, ids.open), []);
  assert.equal(recordOf(ids.open).status, 'unknown', 'opening the forms posts nothing');
});
