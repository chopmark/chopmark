// Ruling R1 of the owner's decisions (21 December 2026, R1-rulings-owner-decisions.md), on
// Postgres: a person closes a change Chopmark cannot decide ("cannot decide"), with "It was
// written", "It was not written" or "Dismiss". Written by the test author before the build. The
// MySQL side is in mysql/close-unknown.test.ts; that a change Chopmark is still settling
// ("Checking") offers none of the three is in review-pages.test.ts and mysql/page-states.test.ts.
//
//   PG-R1-01  the three actions are offered on a change Chopmark cannot decide, and on no pending
//             or applied change
//   PG-R1-02  each is taken like a decision: without the anti-forgery token, or without the
//             passphrase, it is refused as a decision is; a wrong passphrase counts against the
//             decisions' limit; nothing is recorded
//   PG-R1-03  "It was written": the change leaves Needs a look; its page and History say both that
//             Chopmark could not decide and what the person recorded, with a date; it stays
//             "cannot decide" (never applied or not applied, no receipt, in neither of History's
//             Applied and Not applied filters); the record holds the person's act and nothing
//             that says Chopmark applied it; the agent's status says Chopmark could not decide and
//             what the person recorded, and not to propose it again; propose_undo is refused
//             because Chopmark has no proof that it was written
//   PG-R1-04  "It was not written": the same, and the agent may propose it again only if the person asks
//   PG-R1-05  "Dismiss": the same, closed without an outcome
//   PG-R1-06  before the passphrase, the page says that closing cannot be reopened; before "It was
//             not written", that a second proposal would write it twice if it was written after all
//   PG-R1-07  a second close of a closed change (another tab) is refused, and the first stands
//   PG-R1-08  recovery sends no statement for a closed change after it is closed, and stops
//             counting rounds for it, while it goes on reading the change left open
//   PG-R30-01 (ruling R30, Addendum 8) the submit buttons of the two recording actions read
//             "Record: it was written" and "Record: it was not written"
//   PG-R40-01 (ruling R40, Addendum 10) after each close the answer leads to the change in History
//             (History's list, the change selected); the Inbox list holds no closed change; its
//             Inbox address shows it in History
//   PG-R42-01 (ruling R42) History's note for a closed change reads exactly "Recorded: written",
//             "Recorded: not written" or "Dismissed"; the change's own page keeps the full sentence
//             (ruling R47 changed that sentence: it was "a person recorded that it was written." and
//             the two others, from "On <date> a person recorded ..."; now the banner's lead, "A person
//             recorded that it was written", "... that it was not written", "A person dismissed it
//             without recording whether it was written")
//
// Addendum 11 of the owner's decisions (four reviews of the new screens, 22 December 2026), written
// by the test author before the build:
//
//   PG-R47-01 a closed change's page, for each act: the banner's first sentence is the act with its
//             date ("A person recorded that it was written on 22 Dec 2026, 03:55:31."), then "Chopmark
//             could not decide this from the database, so it has no receipt and counts as neither
//             applied nor not applied.", then one sentence of what the agent is told, true to its
//             next step; the Timeline says "A person ...", not "You ..."; the title and the words said
//             on load say ", closed: recorded as written" (", closed: recorded as not written",
//             ", closed: dismissed")
//   PG-R49-01 the "cannot decide" bar reads "<b>Cannot decide.</b> Look at the rows, then record what
//             you found."; the banner holds "Do not ask the agent to propose it again, or the change may
//             be made twice." in a <p> with no class (not p.b-sm) and no "Reload" link
//   PG-R52-05 the three closing forms carry data-writing="Recording…" and data-say-writing="Recording."
//   PG-R54-01 the submit classes: "Record: it was not written" Reject's ("btn lg danger"), "Record: it
//             was written" "btn lg primary", "Dismiss" "btn lg"
//   PG-R55-01 a closed change's chip, in History's list and on its page, is class "chip" (as
//             "Checking") and reads "Cannot decide"
//   PG-R48-01 one verb: the bar's "Dismiss", the step's submit "Dismiss", the step says what dismissing
//             does and what the agent is told, no "Close it" on those pages; after the dismissal the
//             page says on load "Dismissed. ..."
//   PG-R50-01 the Inbox header: "1 waiting", "· 1 needs a look", and "· 1 being checked" while a change
//             is being checked (absent before); the badge says 1
//   PG-R46-01 while that change is being checked, History keeps one order over five loads, and it never
//             contradicts the time each item shows, newest first (the order is by the exact time behind
//             it, then id; within one shown second any order, the same on every load); the change
//             dismissed a moment ago (PG-R48-01) is where its time puts it on every load
//
// The change being checked (PG-R50-01, PG-R46-01): another change's reply to COMMIT is lost and
// recovery's next look is held at the fault proxy (as in cannotDecide), so the change stays
// "Checking" while the pages are read; its marker row stays, and once let go recovery finds it applied.
//
// How "cannot decide" is reached (as PG-E1-05 in two-witnesses.test.ts): the change commits and
// the reply to COMMIT is lost (the fault proxy), recovery's first look is paused, the change's
// row in chopmark.applied is removed, and recovery goes on: Postgres reports the attempt's
// transaction as committed, but no marker row is there, so Chopmark cannot decide.
//
// What is left open for the builder: how each action reaches its passphrase step (helpers/closing.ts
// says what is accepted), the words around them, and the names of the record's new fields (the
// cases read what changed in the record, not a field's name). Not tested: R1's last point, which
// of the three waits while deciding is off; the builder says which and why.

import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { sleep, waitFor } from './helpers/chopmark.ts';
import * as C from './helpers/closing.ts';
import { PASSPHRASE, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id integer PRIMARY KEY, v text NOT NULL);
INSERT INTO t SELECT g, 'before ' || g FROM pg_catalog.generate_series(1, 40) g;
`;
// Recovery every 0.3 s, as two-witnesses.test.ts; tries enough for every wrong one of this file.
const SERVE_ENV = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200', CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '60000', CHOPMARK_LIMIT_PASSPHRASE_MAX_FAILURES: '12' };
const CANNOT_DECIDE = 'Chopmark cannot decide this from the database';
const MARKER_ROW_REMOVED = 'chopmark.applied holds no row for this change';

let s: Scenario;
const ids = {} as Record<'written' | 'notWritten' | 'dismissed' | 'twice' | 'open' | 'recent' | 'pending' | 'applied', string>;
/** The changes closed (PG-R1-03 to PG-R1-05, PG-R1-07), and when, for PG-R1-08. */
const closedAt = new Map<string, number>();

const recordOf = (id: string) => JSON.parse(readFileSync(join(s.dataDir, 'changes', `${id}.json`), 'utf8'));
const statusOf = (id: string) => s.agent.call('status', { change_id: id });

/** Approves a change of `row`, loses the reply to its COMMIT, and removes its marker row before recovery reads it: "cannot decide". */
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

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.t'], viaProxy: true, logStatements: true, serveEnv: SERVE_ENV });
  ids.written = await cannotDecide(2);
  ids.notWritten = await cannotDecide(3);
  ids.dismissed = await cannotDecide(4);
  ids.twice = await cannotDecide(5);
  ids.open = await cannotDecide(6);
  ids.recent = await cannotDecide(7);
  for (const id of [ids.written, ids.open]) assert.ok(String(recordOf(id).statusReason).includes(MARKER_ROW_REMOVED), `the state: ${recordOf(id).statusReason}`);
  ids.applied = (await s.agent.call('propose', { table: 'public.t', reason: 'Change v of row 11.', operations: [{ key: { id: '11' }, set: { v: 'after 11' } }] })).change_id;
  assert.equal((await s.browser.decide(ids.applied, 'approve', PASSPHRASE)).status, 303);
  assert.equal(recordOf(ids.applied).status, 'applied');
  ids.pending = (await s.agent.call('propose', { table: 'public.t', reason: 'Change v of row 12.', operations: [{ key: { id: '12' }, set: { v: 'after 12' } }] })).change_id;
});

after(async () => {
  if (s?.proxy?.holding()) s.proxy.release('forward');
  await s?.stop();
});

const world: C.World = { browser: () => s.browser, agent: () => s.agent, record: recordOf, cannot: CANNOT_DECIDE };

// ---- R1-01, R1-02: where the actions are, and how they are taken -----------------------------------

test('PG-R1-01 (R1): "It was written", "It was not written" and "Dismiss" are offered on a change Chopmark cannot decide, and on no pending or applied change', async () => {
  const others = [
    ['a pending change', ids.pending, ['', '?decide=approve', '?decide=reject']],
    ['an applied change', ids.applied, ['', '?in=history']],
  ] as const;
  assert.deepEqual(await C.offeredProblems(world, ids.open, [...others]), []);
});

test('PG-R1-02 (R1): each action is taken like a decision: refused without the anti-forgery token or without the passphrase, as a decision is; a wrong passphrase counts against the decisions\' limit; nothing is recorded', async () => {
  assert.deepEqual(await C.takenLikeADecision(world, ids.open, ids.pending, PASSPHRASE), []);
});

// ---- R1-03 to R1-05: each action, and what follows ------------------------------------------------

/** The answer to each close and where its form was posted, for ruling R40. */
const answers = new Map<string, { act: C.Act; response?: import('./helpers/chopmark.ts').HttpResponse; action?: string }>();

async function closeAndCheck(id: string, act: C.Act): Promise<string[]> {
  const { closed, problems, response, action } = await C.closeAndCheck(world, id, act, PASSPHRASE);
  if (closed) closedAt.set(id, Date.now());
  answers.set(id, { act, response, action });
  return problems;
}

test('PG-R1-03 (R1): "It was written": out of Needs a look; the page and History say that Chopmark could not decide and that a person recorded it was written, with a date; still "cannot decide", no receipt, in neither filter; the record holds the act; the agent is told; propose_undo is refused (no proof it was written)', async () => {
  assert.deepEqual(await closeAndCheck(ids.written, 'written'), []);
});

test('PG-R1-04 (R1): "It was not written": as PG-R1-03, and the agent may propose the change again only if the person asks', async () => {
  assert.deepEqual(await closeAndCheck(ids.notWritten, 'not written'), []);
});

test('PG-R1-05 (R1): "Dismiss": as PG-R1-03, closed without an outcome', async () => {
  assert.deepEqual(await closeAndCheck(ids.dismissed, 'dismiss'), []);
});

// ---- R40, R42 (Addendum 10, the capture of the final build): where a close leads, History's note ----

test('PG-R40-01 (R40): after each of the three closes, the answer leads to that change in History (History\'s list, the change selected), the Inbox list holds no closed change, and the change\'s Inbox address shows it in History', async () => {
  const problems: string[] = [];
  for (const id of [ids.written, ids.notWritten, ids.dismissed]) {
    const a = answers.get(id);
    if (!a) problems.push(`${id} was not closed (PG-R1-03 to PG-R1-05)`);
    else problems.push(...(await C.closedInHistoryProblems(world, id, a.act, a.response, a.action)));
  }
  assert.deepEqual(problems, []);
});

test('PG-R42-01 (R42): History\'s note for a closed change reads exactly "Recorded: written", "Recorded: not written" or "Dismissed"; the change\'s own page keeps the full sentence', async () => {
  const problems: string[] = [];
  for (const [id, act] of [[ids.written, 'written'], [ids.notWritten, 'not written'], [ids.dismissed, 'dismiss']] as const) problems.push(...(await C.historyNoteProblems(world, id, act)));
  assert.deepEqual(problems, []);
});

// ---- R1-06, R1-07: what the page says first, and no second close ----------------------------------

test('PG-R1-06 (R1): before the passphrase, the page says that closing cannot be reopened; before "It was not written", that if it was written after all and the agent proposes it again, it is written twice', async () => {
  const problems = await C.warningProblems(world, ids.open);
  assert.equal(recordOf(ids.open).status, 'unknown', 'nothing was posted');
  assert.deepEqual(problems, []);
});

test('PG-R1-07 (R1): a second close of a closed change, sent from another tab, is refused, and the first stands', async () => {
  const { closed, problems } = await C.secondCloseProblems(world, ids.twice, PASSPHRASE);
  if (closed) closedAt.set(ids.twice, Date.now());
  assert.deepEqual(problems, []);
});

// ---- R1-08: recovery stops looking -------------------------------------------------------------------

/** The server log's entries (a line with its prefix and the lines that continue it) from a byte offset. */
function logEntries(from = 0): string[] {
  return readFileSync(s.cluster.logFile).subarray(from).toString('utf8').split(/\n(?=\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)/);
}

/** The entries that are a statement for a change: one that carries its id, or a pg_xact_status of its attempt's transaction (whose parameter is the next entry). */
function statementsFor(entries: string[], id: string, xid: string): string[] {
  const out: string[] = [];
  entries.forEach((e, i) => {
    if (e.includes(id)) out.push(e);
    else if (xid && /pg_xact_status/.test(e) && new RegExp(`\\$1 = '${xid}'`).test(entries[i + 1] ?? '')) out.push(`${e} ${entries[i + 1]}`);
  });
  return out;
}

test('PG-R1-08 (R1): recovery sends no statement for a closed change after it was closed, and counts no more rounds for it, while it goes on reading the change left open', async () => {
  const closed = [ids.written, ids.notWritten, ids.dismissed, ids.twice];
  const problems: string[] = [];
  const xid = (id: string) => String(recordOf(id).attempt?.transactionId ?? '');
  // The method sees recovery's statements: before the closes, each change was read.
  const all = logEntries();
  for (const id of [...closed, ids.open]) if (statementsFor(all, id, xid(id)).length === 0) problems.push(`the server log holds no statement of recovery for ${id}: this case cannot see them`);
  for (const id of closed) if (!closedAt.has(id)) problems.push(`${id} was not closed (PG-R1-03 to PG-R1-05, PG-R1-07)`);
  // A round that began before the last close may still end: look from a moment later.
  await sleep(1500);
  const from = statSync(s.cluster.logFile).size;
  const rounds = Object.fromEntries([...closed, ids.open].map((id) => [id, Number(recordOf(id).recovery?.attempts ?? 0)]));
  await waitFor('recovery to read the change left open in two more rounds', async () => Number(recordOf(ids.open).recovery?.attempts ?? 0) >= rounds[ids.open]! + 2, 30_000, 200);
  const since = logEntries(from);
  if (statementsFor(since, ids.open, xid(ids.open)).length === 0) problems.push('recovery read the change left open in two rounds, but the log holds no statement for it');
  for (const id of closed) {
    const sent = statementsFor(since, id, xid(id));
    if (sent.length > 0) problems.push(`${id}: after it was closed, recovery sent ${sent.length} statements for it, the first: ${sent[0]!.slice(0, 300)}`);
    const now = Number(recordOf(id).recovery?.attempts ?? 0);
    if (now !== rounds[id]) problems.push(`${id}: after it was closed, its rounds of recovery went from ${rounds[id]} to ${now}`);
  }
  assert.deepEqual(problems, []);
});

// ---- R30 (Addendum 8, 22 December 2026; audit A16-9): the two recording buttons say what they record ----

test('PG-R30-01 (R30): the submit buttons of "It was written" and "It was not written" read exactly "Record: it was written" and "Record: it was not written"', async () => {
  assert.deepEqual(await C.submitProblems(world, ids.open), []);
  assert.equal(recordOf(ids.open).status, 'unknown', 'opening the forms posts nothing');
});

// ---- Addendum 11 (R46 to R55, four reviews of the new screens) --------------------------------------
// After PG-R1-08: the change being checked below holds recovery's round at the proxy.

const acts = () => [[ids.written, 'written'], [ids.notWritten, 'not written'], [ids.dismissed, 'dismiss']] as const;

test('PG-R47-01 (R47): a closed change\'s banner leads with the act and its date, then that Chopmark could not decide it (no receipt, neither applied nor not applied), then one sentence of what the agent is told, true to its next step; the Timeline says "A person ..."; the title and the words said on load say closed and how', async () => {
  const problems: string[] = [];
  for (const [id, act] of acts()) problems.push(...(await C.closedPageProblems(world, id, act)));
  assert.deepEqual(problems, []);
});

test('PG-R49-01 (R49): the "cannot decide" bar reads "Cannot decide." in bold, then "Look at the rows, then record what you found."; the banner holds "Do not ask the agent to propose it again, or the change may be made twice." as body text, and no "Reload" link', async () => {
  assert.deepEqual(await C.cannotBarProblems(world, ids.open), []);
});

test('PG-R52-05 (R52): the three closing forms carry data-writing="Recording…" and data-say-writing="Recording.", as the approve form carries its own', async () => {
  assert.deepEqual(await C.closingFormWorkingProblems(world, ids.open), []);
  assert.equal(recordOf(ids.open).status, 'unknown', 'opening the forms posts nothing');
});

test('PG-R54-01 (R54): "Record: it was not written" has the class of Reject\'s submit, "Record: it was written" the primary class, "Dismiss" the neutral "btn lg"', async () => {
  assert.deepEqual(await C.submitClassProblems(world, ids.open, ids.pending), []);
});

test('PG-R55-01 (R55): a closed change\'s chip, in History\'s list and on its page, has the neutral class "chip" and reads "Cannot decide"', async () => {
  const problems: string[] = [];
  for (const [id] of acts()) problems.push(...(await C.closedChipProblems(world, id)));
  assert.deepEqual(problems, []);
});

test('PG-R48-01 (R48): "Dismiss" is one verb: on the bar, on its step\'s submit, in what its step says (what dismissing does, what the agent is told), never "Close it"; what is announced after it starts "Dismissed."', async () => {
  const { closed, problems } = await C.dismissProblems(world, ids.recent, PASSPHRASE);
  if (closed) closedAt.set(ids.recent, Date.now());
  assert.ok(closed, 'the dismissal was taken');
  assert.deepEqual(problems, []);
});

/** A change being checked: its reply to COMMIT lost, recovery's next look held at the proxy. Made once. */
let checking: Promise<string> | undefined;
function beingChecked(): Promise<string> {
  checking ??= (async () => {
    const id = (await s.agent.call('propose', { table: 'public.t', reason: 'Change v of row 13.', operations: [{ key: { id: '13' }, set: { v: 'after 13' } }] })).change_id as string;
    const committed = s.proxy!.arm('COMMIT', 'drop-after');
    const decided = s.browser.decide(id, 'approve', PASSPHRASE);
    await committed;
    const paused = s.proxy!.arm('LOCK TABLE chopmark.applied IN ACCESS SHARE MODE', 'pause');
    assert.equal((await decided).status, 303);
    await paused;
    const st = await statusOf(id);
    assert.ok(st.status === 'unknown' && !String(st.status_reason ?? '').includes(CANNOT_DECIDE), `the state: a change being checked: ${st.status} ${st.status_reason}`);
    return id;
  })();
  return checking;
}

test('PG-R50-01 (R50): the Inbox header reads "1 waiting", "· 1 needs a look" and, while a change is being checked, "· 1 being checked" (no third part before); the sidebar\'s badge says 1', async () => {
  const problems: string[] = [];
  const before = (await s.browser.get(s.browser.path('/'))).text;
  problems.push(...C.headerProblems(before, { waiting: 1, look: 1, checking: 0 }).map((p) => `with none being checked: ${p}`));
  await beingChecked();
  const during = (await s.browser.get(s.browser.path('/'))).text;
  problems.push(...C.headerProblems(during, { waiting: 1, look: 1, checking: 1 }).map((p) => `with one being checked: ${p}`));
  assert.deepEqual(problems, []);
});

test('PG-R46-01 (R46): while a change is being checked, History keeps one order over five loads that never contradicts the time shown on each item, newest first (any order within one shown second, the same on every load); the change dismissed a moment ago is where its time puts it on every load', async () => {
  const id = await beingChecked();
  try {
    const loads: { id: string; time?: string }[][] = [];
    for (let i = 0; i < 5; i++) {
      if (i > 0) await sleep(400);
      loads.push(C.historyItems((await s.browser.get(s.browser.path('/history'))).text));
    }
    assert.ok(loads[0]!.some((x) => x.id === ids.applied), `not built: History lists the applied change: ${JSON.stringify(loads[0])}`);
    assert.deepEqual(C.historyOrderProblems(loads, ids.recent), [], `the change being checked: ${id}`);
  } finally {
    if (s.proxy!.holding()) s.proxy!.release('forward');
  }
});
