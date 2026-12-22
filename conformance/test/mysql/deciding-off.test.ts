// Ruling R2 of the owner's decisions (21 December 2026, R1-rulings-owner-decisions.md) on a MySQL
// install: Reject works while deciding is off; Approve waits. The builder of R1 to R6 reported that
// the MySQL build has a state in which deciding is off, "not reachable" (the writer's own health
// check gets no answer), and that Reject works there by the same code as on Postgres (Addendum 3
// asked for this test if it has). The Postgres side is PG-U2-01 to PG-U2-04 in ../page-states.test.ts.
//
//   MY-R2-01  not reachable: a pending change asked with ?decide=approve shows the off bar and no
//             passphrase form, Approve greyed with its reason and Reject live; with ?decide=reject,
//             the rejection's form with its passphrase field; the bar across the app and the decision
//             bar say the person can read and reject and that approving waits (each at most 160
//             characters); (R26) the bar carries no socket path and names the database as the
//             sidebar does (the engine and the word "socket")
//   MY-R2-02  not reachable: an approval posted anyway (its form opened before the state began) is
//             answered "nothing was decided", why (not reachable) and that nothing was written; the
//             change stays pending with no approval and no attempt; a rejection posted then is
//             recorded as one made while deciding is on (the record, History's Rejected filter, the
//             agent's status)
//   MY-R2-03  once the database answers again: the approval that waited applies as usual, a change
//             proposed after the state is approved as usual, the rejected change stays rejected and
//             its row unwritten, and the database holds no marker row for the rejected change nor for
//             the approval of the state
//
// How the state is made: Chopmark reaches the server through the fault proxy (helpers/proxy.ts),
// a Unix socket in the test's directory. Stopping the proxy removes that socket, so every
// connection serve opens is refused as by a server that is down; starting it again brings the
// server back. The server itself is never stopped, so the test's own root session can look at the
// rows and the marker table at any time. serve checks the database at most once every 5 s, and an
// approval makes serve check it itself (ruling X1 of the page states); each case waits until the
// health answer says the state.
//
// While the proxy is stopped nothing can reach the server, so "no statement for a rejection" is
// shown by what the server holds afterwards (MY-R2-03) and by the record (no attempt): not by a
// statement log, which cannot see a statement that never had a way to the server.

import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import { after, before, test } from 'node:test';
import { waitFor, type HttpResponse } from '../helpers/chopmark.ts';
import * as P from '../helpers/page-states.ts';
import { hexText } from './helpers/inspect.ts';
import { PASSPHRASE, changeFiles, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE customers (id INT PRIMARY KEY, plan VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO customers VALUES (1, 'free'), (2, 'free'), (3, 'free'), (4, 'free'), (5, 'free'), (6, 'free');
`;

/** The most text the bar across the app, or the decision bar's sentence, may hold (as PG-U2-03). */
const BAR_MAX = 160;

let s: MysqlScenario;
/** The changes of this file: approved while off (row 1), rejected while off (row 2), rejected while on (row 3), opened in the state (row 4), proposed after it (row 5). */
const ids: Record<'approve' | 'reject' | 'reference' | 'shown' | 'later', string> = {} as never;
/** The forms opened while deciding was on, sent while it is off. */
let approving: { csrf: string; digest: string };
let rejecting: { csrf: string; digest: string };
/** A rejection made while deciding is on: what any rejection records. */
let reference: unknown;
/** Filled by MY-R2-02 for MY-R2-03: whether the decisions of the state were made as that case expects. */
let decidedInState = false;

async function propose(id: number, plan: string): Promise<string> {
  return (await s.agent.call('propose', { table: 'app.customers', reason: `Move customer ${id} to ${plan}.`, operations: [{ key: { id: String(id) }, set: { plan } }] })).change_id;
}

async function health(): Promise<{ reachable?: boolean; refused?: unknown }> {
  const r = await s.browser.get(s.browser.path('/health'));
  assert.equal(r.status, 200, r.text.slice(0, 200));
  return JSON.parse(r.text);
}

/** Waits until serve's health answer says the database does not answer (down) or answers (up). */
async function reach(state: 'down' | 'up'): Promise<void> {
  await waitFor(
    `serve's health answer to say ${state === 'down' ? 'not reachable' : 'reachable'}`,
    async () => {
      const h = await health();
      return state === 'up' ? h.reachable === true : h.reachable === false && typeof h.refused !== 'string';
    },
    30_000,
    500,
  );
}

let down = false;
async function goDown(): Promise<void> {
  if (!down) await s.proxy!.stop();
  down = true;
  await reach('down');
}
async function comeBack(): Promise<void> {
  if (down) await s.proxy!.start();
  down = false;
  await reach('up');
}

async function page(path: string): Promise<string> {
  const r = await s.browser.get(s.browser.path(path));
  assert.equal(r.status, 200, `${path}: ${r.status} ${r.text.slice(0, 200)}`);
  return r.text;
}

function recordOf(id: string): any {
  const record = changeFiles(s.dataDir).find((c) => c.id === id);
  assert.ok(record, `the record of ${id}`);
  return record;
}

async function planOf(id: number): Promise<string | null> {
  return s.db.value(`SELECT plan FROM app.customers WHERE id = ${id}`);
}

/** Marker rows the database holds for a change. */
async function markers(id: string): Promise<string | null> {
  return s.db.value(`SELECT COUNT(*) FROM chopmark.applied WHERE change_id = ${hexText(id)}`);
}

/** Says the person can read and reject changes and that approving waits; not that deciding, or rejecting, waits (as PG-U2-03). */
const saysReadAndReject = (text: string) =>
  /\bread\b/i.test(text) && /\breject/i.test(text) && /\bapprov\w*\b[^.;]*\bwaits?\b/i.test(text) && !/\b(?:deciding|rejecting)\b[^.;]*\bwaits?\b|\bapproving and rejecting\b/i.test(text);
const downReason = (text: string) => /not reachable/i.test(text);
/** Where a text says that nothing was decided, or -1. */
const notDecidedAt = (text: string) => text.search(/\bnothing\b[^.]{0,30}\bdecided\b|\bnot\b[^.]{0,30}\bdecided\b/i);
const around = (text: string, at: number) => text.slice(Math.max(0, at - 300), at + 300);

/** The greyed buttons of a decision bar. */
function greyed(bar: string): string[] {
  return [...bar.matchAll(/<button\b[^>]*\baria-disabled="true"[^>]*>/g)].map((m) => P.outer(bar, m.index!));
}

/** The live Reject of a decision bar: a link to the rejection's form, or a button that is not greyed. */
function liveReject(bar: string): string | undefined {
  for (const m of bar.matchAll(/<(a|button)\b[^>]*>/g)) {
    const el = P.outer(bar, m.index!);
    if (!/^Reject\b/.test(P.text(el))) continue;
    const a = P.attrsOfElement(el);
    if (a['aria-disabled'] === 'true' || 'disabled' in a) continue;
    if (m[1] === 'a' && !/[?&]decide=reject\b/.test(a.href ?? '')) continue;
    return el;
  }
  return undefined;
}

/** The sentence the greyed Approve names as its reason (aria-describedby), as text. */
function approveReason(bar: string): string {
  const approve = greyed(bar).find((b) => /^Approve/.test(P.text(b)));
  const why = approve ? P.attrsOfElement(approve)['aria-describedby'] : undefined;
  const sentence = why ? P.byId(bar, why) : undefined;
  return sentence ? P.text(sentence) : '';
}

/** Problems with a pending change's page asked with ?decide=approve while deciding is off: the off bar, no form; Approve greyed with its reason, Reject live. */
function approveOffProblems(html: string, what: string): string[] {
  const problems: string[] = [];
  if (/type="password"/.test(html)) problems.push(`${what}: the page holds a passphrase field`);
  if (/<form\b[^>]*\saction="[^"]*\/(?:approve|reject)"/.test(html)) problems.push(`${what}: the page holds a decision form`);
  const bar = P.byClass(html, 'decide')[0];
  if (!bar) return [...problems, `${what}: the page has no decision bar`];
  const named = greyed(bar).map((b) => P.text(b));
  if (!named.some((t) => /^Approve/.test(t))) problems.push(`${what}: the bar has no greyed Approve: ${JSON.stringify(named)}`);
  if (named.some((t) => /^Reject/.test(t))) problems.push(`${what}: Reject is greyed; it works while deciding is off (R2)`);
  if (!liveReject(bar)) problems.push(`${what}: the bar has no live Reject (a link to ?decide=reject, or a button that is not greyed)`);
  if (!downReason(P.text(bar))) problems.push(`${what}: the bar does not say why approving waits (not reachable): ${JSON.stringify(P.text(bar))}`);
  return problems;
}

/** Problems with a pending change's page asked with ?decide=reject while deciding is off: the rejection's form, as at any other time. */
function rejectFormProblems(html: string, id: string, what: string): string[] {
  const forms = [...html.matchAll(/<form\b[^>]*\saction="([^"]*)\/(approve|reject)"[^>]*>/g)].map((m) => ({ action: m[1]!, mode: m[2]!, html: P.outer(html, m.index!) }));
  const reject = forms.find((f) => f.mode === 'reject');
  if (!reject) return [`${what}: the page holds no rejection form (R2: Reject works while deciding is off): ${JSON.stringify(P.text(P.byClass(html, 'decide')[0] ?? '').slice(0, 300))}`];
  const problems: string[] = [];
  if (!reject.action.endsWith(`/changes/${id}`)) problems.push(`${what}: the rejection form is for ${reject.action}`);
  if (!/<input\b[^>]*\btype="password"/.test(reject.html)) problems.push(`${what}: the rejection form has no passphrase field`);
  if (!/\bname="digest"/.test(reject.html) || !/\bname="message"/.test(reject.html)) problems.push(`${what}: the rejection form has no digest or no message field`);
  if (forms.some((f) => f.mode === 'approve')) problems.push(`${what}: the page also holds an approval form`);
  return problems;
}

/** Problems with a change that must still be waiting, untouched: no decision, no attempt. */
function stillWaiting(id: string, what: string): string[] {
  const r = recordOf(id);
  const problems: string[] = [];
  if (r.status !== 'pending') problems.push(`${what}: the change is ${r.status}, not pending: ${r.statusReason ?? ''}`);
  if (r.authorisation !== undefined && r.authorisation !== null) problems.push(`${what}: the record holds an approval`);
  if (r.attempt !== undefined && r.attempt !== null) problems.push(`${what}: the record holds an attempt`);
  if (r.execution !== undefined && r.execution !== null) problems.push(`${what}: the record holds an execution`);
  const decided = (r.history ?? []).filter((h: { status: string }) => ['approved', 'applied', 'not applied', 'rejected', 'unknown', 'stale'].includes(h.status));
  if (decided.length > 0) problems.push(`${what}: its history holds ${JSON.stringify(decided)}`);
  return problems;
}

/** What a rejection leaves in its record. */
function recordShape(id: string): unknown {
  const r = recordOf(id);
  return {
    status: r.status,
    statusReason: r.statusReason ?? null,
    rejectMessage: r.rejectMessage ?? null,
    authorisation: r.authorisation ?? null,
    attempt: r.attempt ?? null,
    execution: r.execution ?? null,
    history: (r.history ?? []).map((h: { status: string }) => h.status),
  };
}

/** What a rejection leaves behind: its record, and what the agent's status says. */
async function rejectionShape(id: string): Promise<unknown> {
  const st = await s.agent.call('status', { change_id: id });
  return { record: recordShape(id), agent: { status: st.status, person_message: st.person_message ?? null, next_step: st.next_step ?? null } };
}

/** What a person reads after posting a form: the answer, and the page it leads to when it is a redirect. */
async function answerTo(r: HttpResponse, path: string): Promise<string> {
  const location = r.headers.location;
  if (r.status >= 300 && r.status < 400 && location) {
    const to = new URL(String(location), `http://localhost:${s.port}${path}`);
    const next = await s.browser.get(to.pathname + to.search);
    return `${P.text(r.text)} ${P.text(next.text)}`;
  }
  return P.text(r.text);
}

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.customers'], viaProxy: true });
  ids.reference = await propose(3, 'pro');
  const r = await s.browser.decide(ids.reference, 'reject', PASSPHRASE, { message: 'Not now.' });
  assert.equal(r.status, 303, `the state: a rejection while deciding is on: ${r.status}`);
  reference = await rejectionShape(ids.reference);
  ids.approve = await propose(1, 'pro');
  ids.reject = await propose(2, 'pro');
  ids.shown = await propose(4, 'pro');
  // The person opened the forms before the state began, and sends them in it.
  const a = await s.browser.open(ids.approve, '?decide=approve');
  const b = await s.browser.open(ids.reject, '?decide=reject');
  assert.ok(a.digest && b.digest, 'the state: the forms, opened while deciding was on');
  approving = { csrf: a.csrf, digest: a.digest };
  rejecting = { csrf: b.csrf, digest: b.digest };
  await goDown();
});

after(async () => {
  await s?.stop();
});

test(`MY-R2-01 (R2): not reachable: ?decide=approve shows the off bar, Approve greyed with its reason and Reject live; ?decide=reject shows the rejection's form; the bars say the person can read and reject and that approving waits (each at most ${BAR_MAX} characters); the bar carries no socket path (R26)`, async () => {
  await goDown();
  const problems: string[] = [];
  const id = ids.shown;
  problems.push(...approveOffProblems((await s.browser.open(id, '?decide=approve')).html, '?decide=approve'));
  problems.push(...rejectFormProblems((await s.browser.open(id, '?decide=reject')).html, id, '?decide=reject'));
  const html = await page(`/changes/${id}`);
  problems.push(...approveOffProblems(html, 'the change\'s own page'));
  const sysbar = P.byId(html, 'sysbar');
  const top = sysbar && !('hidden' in P.attrsOfElement(sysbar)) ? P.text(sysbar) : '';
  if (!top) problems.push('no bar across the app');
  else {
    // Ruling R26 (Addendum 7, 22 December 2026): the bar does not carry the socket's path; it names
    // the database as the sidebar does (the engine and the word "socket", as MY-U4-01 reads the
    // sidebar card), the path stands on the Database page, and the bar's whole text keeps the
    // Postgres bar's bound. (Until R26 this case bounded only the text besides the path.)
    const path = s.proxy!.path;
    if (sysbar!.includes(path) || top.includes(path) || sysbar!.includes(dirname(path)) || top.includes(dirname(path))) problems.push(`the bar across the app carries the socket's path (${path}): ${JSON.stringify(top)}`);
    if (!/MySQL/.test(top) || !/\bsocket\b/i.test(top)) problems.push(`the bar across the app does not name the database as the sidebar does (the engine and the word "socket"): ${JSON.stringify(top)}`);
    if (top.length > BAR_MAX) problems.push(`the bar across the app holds ${top.length} characters, more than ${BAR_MAX}: ${JSON.stringify(top)}`);
    if (!downReason(top)) problems.push(`the bar across the app does not say the database is not reachable: ${JSON.stringify(top)}`);
    if (!saysReadAndReject(top)) problems.push(`the bar across the app does not say that the person can read and reject changes and that approving waits: ${JSON.stringify(top)}`);
  }
  const bar = P.byClass(html, 'decide')[0] ?? '';
  const sentence = approveReason(bar);
  if (!sentence) problems.push('the greyed Approve is not described by a sentence in the decision bar');
  else {
    if (sentence.length > BAR_MAX) problems.push(`the decision bar's sentence is ${sentence.length} characters, more than ${BAR_MAX}: ${JSON.stringify(sentence)}`);
    if (!saysReadAndReject(sentence)) problems.push(`the decision bar does not say that the person can read and reject changes and that approving waits: ${JSON.stringify(sentence)}`);
  }
  // Nothing of the change was touched by showing it.
  problems.push(...stillWaiting(id, 'the change shown'));
  assert.deepEqual(problems, []);
});

test('MY-R2-02 (R2, R6): not reachable: an approval posted anyway is answered "nothing was decided", why and that nothing was written, and the change stays pending with no approval and no attempt; a rejection posted then is recorded as one made while deciding is on', async () => {
  await goDown();
  const problems: string[] = [];
  const path = s.browser.path(`/changes/${ids.approve}/approve`);
  const answered = await s.browser.post(path, { csrf: approving.csrf, digest: approving.digest, passphrase: PASSPHRASE });
  if (answered.status >= 300 && answered.status < 400) problems.push(`approve: answered ${answered.status} to ${String(answered.headers.location ?? '')}, as an approval taken in`);
  const said = await answerTo(answered, path);
  const at = notDecidedAt(said);
  if (at < 0) problems.push(`approve: the answer does not say that nothing was decided: ${JSON.stringify(said.slice(0, 600))}`);
  else {
    if (!downReason(around(said, at))) problems.push(`approve: the answer does not say why beside it (the database is not reachable): ${JSON.stringify(around(said, at))}`);
    if (!/\bnothing was written\b/i.test(around(said, at))) problems.push(`approve: the answer does not say that nothing was written (R6): ${JSON.stringify(around(said, at))}`);
  }
  if (/type="password"/.test(answered.text)) problems.push('approve: the answer asks for the passphrase again');
  problems.push(...stillWaiting(ids.approve, 'approve'));
  // The rejection, its form opened before the state began.
  const r = await s.browser.post(s.browser.path(`/changes/${ids.reject}/reject`), { csrf: rejecting.csrf, digest: rejecting.digest, passphrase: PASSPHRASE, message: 'Not now.' });
  if (r.status !== 303) problems.push(`reject: answered ${r.status}, not as a rejection at any other time (303): ${JSON.stringify(P.text(r.text).slice(0, 300))}`);
  else {
    const next = await answerTo(r, s.browser.path(`/changes/${ids.reject}/reject`));
    if (notDecidedAt(next) >= 0) problems.push(`reject: the page after it says nothing was decided: ${JSON.stringify(around(next, notDecidedAt(next)))}`);
  }
  const got = recordShape(ids.reject);
  const want = (reference as { record: unknown }).record;
  if (JSON.stringify(got) !== JSON.stringify(want)) problems.push(`reject: not recorded as a rejection made while deciding is on: ${JSON.stringify(got)}; while on: ${JSON.stringify(want)}`);
  if (!(await page('/history?status=rejected')).includes(`<a class="item" id="opt-${ids.reject}"`)) problems.push('reject: History\'s Rejected filter does not list the change');
  // The approval still waits after the rejection.
  problems.push(...stillWaiting(ids.approve, 'approve, after the rejection'));
  decidedInState = problems.length === 0;
  assert.deepEqual(problems, []);
});

test('MY-R2-03 (R2): once the database answers again, the approval that waited applies as usual, a new change is approved as usual, the rejected change stays rejected; no marker row for the rejection, none for the approval of the state before it was approved again', async () => {
  await comeBack();
  const problems: string[] = [];
  // What the server holds after the state, before any decision: nothing of either decision of it.
  if ((await planOf(1)) !== 'free') problems.push('the row of the approval posted in the state was written');
  if ((await planOf(2)) !== 'free') problems.push('the row of the rejected change was written');
  if ((await markers(ids.approve)) !== '0') problems.push(`the database holds a marker row for the approval posted in the state: ${await markers(ids.approve)}`);
  if ((await markers(ids.reject)) !== '0') problems.push(`the database holds a marker row for the rejected change: ${await markers(ids.reject)}`);
  if (!decidedInState) problems.push('MY-R2-02 did not leave the state it describes (see its failure)');
  // The rejection, as the agent reads it now, is one made while deciding is on.
  const got = await rejectionShape(ids.reject);
  if (JSON.stringify(got) !== JSON.stringify(reference)) problems.push(`the rejection is not one made while deciding is on: ${JSON.stringify(got)}; while on: ${JSON.stringify(reference)}`);
  // The approval that waited is decided as usual.
  const approved = await s.browser.decide(ids.approve, 'approve', PASSPHRASE);
  if (approved.status !== 303) problems.push(`approving the change that waited gave ${approved.status}: ${JSON.stringify(P.text(approved.text).slice(0, 300))}`);
  if (recordOf(ids.approve).status !== 'applied') problems.push(`the change that waited is ${recordOf(ids.approve).status}, not applied: ${recordOf(ids.approve).statusReason ?? ''}`);
  if ((await planOf(1)) !== 'pro') problems.push('the row of the change that waited was not written');
  // A change proposed after the state.
  ids.later = await propose(5, 'pro');
  const later = await s.browser.decide(ids.later, 'approve', PASSPHRASE);
  if (later.status !== 303) problems.push(`approving a new change gave ${later.status}: ${JSON.stringify(P.text(later.text).slice(0, 300))}`);
  if (recordOf(ids.later).status !== 'applied') problems.push(`the new change is ${recordOf(ids.later).status}, not applied: ${recordOf(ids.later).statusReason ?? ''}`);
  if ((await planOf(5)) !== 'pro') problems.push('the row of the new change was not written');
  // The rejected change stands.
  if (recordOf(ids.reject).status !== 'rejected') problems.push(`the rejected change is ${recordOf(ids.reject).status}`);
  if ((await planOf(2)) !== 'free') problems.push('the row of the rejected change was written');
  if ((await markers(ids.reject)) !== '0') problems.push('the database holds a marker row for the rejected change');
  assert.deepEqual(problems, []);
});
