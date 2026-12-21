// Rulings R28 and R29 of the owner's decisions (Addendum 8, 22 December 2026; audit A16-2, A16-3
// and A16-4 in R2-audit-close-and-reject.md), on a MySQL install, with the auditor's live cases as
// tests.
//
//   MY-R29-01  (A16-3) a change Chopmark is still settling ("Checking") whose reason quotes a text
//              primary key holding "Chopmark cannot decide this from the database" is not closable:
//              its page offers none of the three closing actions, it is not under Needs a look, and a
//              close posted for it is refused and records nothing; the same as its control, a change
//              in the same state with a plain key
//   MY-R29-02  (A16-4) keys holding "keeps looking", "less and less often" and "looks again" remove
//              none of Chopmark's own findings from the box the person reads once the change cannot
//              be decided: the record's sentence that quotes the key stands in the box whole, and
//              Chopmark's own sentence "It looks again less and less often, at most every 5 minutes."
//              does not
//   MY-R28-01  (A16-2) after a close, neither the agent's status_reason nor the page holds "Chopmark
//              will try again" or "putting back its rows as they were just before that lets Chopmark
//              decide"; both say "Recovery no longer reads this change." Two states: the marker row
//              taken away with the rows holding the after values, and chopmark.applied emptied
//
// How the states are reached: the reply to COMMIT is lost (the fault proxy), then, before recovery
// reads it, the change's marker row is taken away, and for MY-R29 the application also changes the
// row ("held"), so the round's reason quotes the row's key ("chopmark.applied holds no marker row for
// this change, but column v of the row with primary key [...] holds neither ..."). That stays
// "Checking" for three rounds of recovery, then "cannot decide". (A change whose marker row is there
// after a lost reply is "cannot decide" from its first round under ruling R12, so it is not used for
// MY-R29-01.) MY-R29-01 runs with recovery every 4 s, right after the first round.
//
// These fail on B18's build: MySQL's `cannot_decide` matched the phrase anywhere in the reason, the
// "looks again" filter dropped every sentence holding the words, and a closed change kept "Chopmark
// will try again" (shown live by the audit).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { waitFor } from '../helpers/chopmark.ts';
import * as C from '../helpers/closing.ts';
import * as P from '../helpers/page-states.ts';
import { hexText } from './helpers/inspect.ts';
import { literal } from './helpers/mysql-server.ts';
import { PASSPHRASE, restartServe, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const PHRASE = 'Chopmark cannot decide this from the database';
const KEYS = { cannotKey: PHRASE, control: 'plain one', keeps: 'pk keeps looking', less: 'pk less and less often', again: 'pk looks again', taken: 'plain two', emptied: 'plain three' } as const;
type Name = keyof typeof KEYS;
const SCHEMA = `
CREATE TABLE notes (code VARCHAR(100) PRIMARY KEY, v VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO notes VALUES ${Object.values(KEYS).map((k) => `(${literal(k)}, 'queued')`).join(', ')};
`;
const BASE = { CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '1500', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200', CHOPMARK_LIMIT_PASSPHRASE_MAX_FAILURES: '12' };
const SLOW = { ...BASE, CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '600000' };
const PACED = { ...BASE, CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '4000' };
const FAST = { ...BASE, CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300' };
/** Chopmark's own sentence of the pace, the one the box may leave out (whole, by exact match). */
const PACE = 'It looks again less and less often, at most every 5 minutes.';
/** What a closed change says of recovery (ruling R28). */
const NO_LONGER = 'Recovery no longer reads this change.';
const TRY_AGAIN = 'Chopmark will try again';
const PUT_BACK = 'putting back its rows as they were just before that lets Chopmark decide';

let s: MysqlScenario;
const ids = {} as Record<Name, string>;
/** Each change's reason as its apply left it, before any round of recovery. */
const applied = {} as Record<Name, string>;

const recordOf = (id: string) => JSON.parse(readFileSync(join(s.dataDir, 'changes', `${id}.json`), 'utf8'));
const statusOf = (id: string) => s.agent.call('status', { change_id: id });
const isCannot = (id: string) => String(recordOf(id).statusReason ?? '').startsWith(`Unknown. ${PHRASE}`);

/** The sentences of a reason. */
const sentences = (text: string) => text.split(/(?<=[.!?])\s+/).filter(Boolean);

/**
 * Proposes `code` set to sent and approves it while the proxy loses the reply to COMMIT; then,
 * before recovery reads it: `taken`, its marker row is taken away; `held`, that and the row changed
 * by the application; `emptied`, chopmark.applied is emptied (sent as soon as COMMIT reaches the
 * server: the DELETE waits for that transaction's lock, so it takes the new marker row too).
 */
async function lost(name: Name, after: 'taken' | 'held' | 'emptied'): Promise<string> {
  const code = KEYS[name];
  const p = await s.agent.call('propose', { table: 'app.notes', reason: `Mark ${code} as sent.`, operations: [{ key: { code }, set: { v: 'sent' } }] });
  const id = p.change_id as string;
  const fired = s.proxy!.arm('COMMIT', 'drop-after');
  const decided = s.browser.decide(id, 'approve', PASSPHRASE);
  await fired;
  if (after === 'emptied') await s.db.exec('DELETE FROM chopmark.applied');
  assert.equal((await decided).status, 303, `approving ${code}`);
  if (after !== 'emptied') await s.db.exec(`DELETE FROM chopmark.applied WHERE change_id = ${hexText(id)}`);
  if (after === 'held') await s.db.exec(`UPDATE app.notes SET v = 'held' WHERE code = ${literal(code)}`);
  ids[name] = id;
  applied[name] = String(recordOf(id).statusReason);
  return id;
}

/** The texts of the message boxes of a change's pane. */
function boxes(html: string): string[] {
  return P.byClass(C.paneOf(html), 'msgbox').map((b) => P.text(b));
}

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.notes'], viaProxy: true, serveEnv: SLOW });
  for (const name of ['cannotKey', 'control', 'keeps', 'less', 'again'] as const) await lost(name, 'held');
  await lost('taken', 'taken');
});

after(async () => {
  await s?.stop();
});

test('MY-R29-01 (R29, A16-3): a change still "Checking" whose reason quotes a key holding "Chopmark cannot decide this from the database" is not closable, as its control with a plain key is not', async () => {
  await restartServe(s, PACED);
  // The first round of recovery for both, and no third (a round every 4 s).
  await waitFor('the first round of recovery', async () => (['cannotKey', 'control'] as const).every((n) => String(recordOf(ids[n]).statusReason) !== applied[n]), 60_000, 100);
  const problems: string[] = [];
  const reason = String(recordOf(ids.cannotKey).statusReason);
  if (!reason.includes(`"${PHRASE}"`)) problems.push(`the state: the round's reason does not quote the key: ${reason}`);
  const inbox = (await s.browser.get(s.browser.path('/'))).text;
  for (const name of ['cannotKey', 'control'] as const) {
    const id = ids[name];
    const what = name === 'cannotKey' ? 'the key holding the phrase' : 'the control';
    const now = recordOf(id);
    if (now.status !== 'unknown' || isCannot(id)) problems.push(`${what}: the state: ${now.status}: ${now.statusReason}`);
    const page = await s.browser.open(id);
    const offered = C.offered(page.html);
    if (offered.length > 0) problems.push(`${what}: a change Chopmark is still settling offers ${JSON.stringify(offered)}`);
    if (C.needsALook(inbox).ids.includes(id)) problems.push(`${what}: it is under Needs a look`);
    const keys = Object.keys(now);
    const r = await s.browser.post(s.browser.path(`/changes/${id}/close`), { csrf: page.csrf, digest: String(now.digest), recorded: 'not-written', passphrase: PASSPHRASE });
    if (r.status < 400 || r.status >= 500) problems.push(`${what}: a close was answered ${r.status}, not refused`);
    const added = Object.keys(recordOf(id)).filter((k) => !keys.includes(k));
    if (added.length > 0) problems.push(`${what}: a close was recorded (${JSON.stringify(added)})`);
  }
  assert.deepEqual(problems, []);
});

test('MY-R29-02 (R29, A16-4): keys holding "keeps looking", "less and less often" or "looks again" remove none of Chopmark\'s own findings from the box: the sentence that quotes the key stands there whole', async () => {
  await restartServe(s, FAST);
  await waitFor('the three changes to say they cannot be decided', async () => (['keeps', 'less', 'again'] as const).every((n) => isCannot(ids[n])), 120_000, 200);
  const problems: string[] = [];
  for (const name of ['keeps', 'less', 'again'] as const) {
    const key = KEYS[name];
    const reason = String(recordOf(ids[name]).statusReason);
    const own = sentences(reason).filter((x) => x.includes(`"${key}"`));
    if (own.length === 0) {
      problems.push(`${key}: the state: the reason does not quote the key: ${reason}`);
      continue;
    }
    const box = boxes((await s.browser.open(ids[name])).html);
    if (box.length === 0) problems.push(`${key}: the page has no box of what Chopmark found`);
    for (const sentence of own) {
      if (!box.some((b) => b.includes(sentence))) problems.push(`${key}: the box leaves out Chopmark's finding ${JSON.stringify(sentence)}; it holds ${JSON.stringify(box)}`);
    }
    if (box.some((b) => b.includes(PACE))) problems.push(`${key}: the box holds Chopmark's own sentence of the pace`);
  }
  assert.deepEqual(problems, []);
});

/** Problems with what a closed change says to the agent and on its page (ruling R28). */
async function closedWords(name: Name, act: C.Act): Promise<string[]> {
  const id = ids[name];
  const problems: string[] = [];
  const form = await C.openClose(s.browser, id, act);
  if (typeof form === 'string') return [`${name}: ${form}`];
  const r = await C.postClose(s.browser, form, PASSPHRASE);
  if (r.status !== 303) return [`${name}: the close was answered ${r.status}: ${JSON.stringify(P.text(r.text).slice(0, 300))}`];
  const said = String((await statusOf(id)).status_reason ?? '');
  const pane = P.text(C.paneOf((await s.browser.open(id)).html));
  for (const [where, text] of [["the agent's status_reason", said], ['the page', pane]] as const) {
    for (const words of [TRY_AGAIN, PUT_BACK]) if (text.includes(words)) problems.push(`${name}: ${where} still says ${JSON.stringify(words)}`);
    if (!text.includes(NO_LONGER)) problems.push(`${name}: ${where} does not say ${JSON.stringify(NO_LONGER)}`);
  }
  return problems;
}

test('MY-R28-01 (R28, A16-2): after a close, neither the agent\'s status_reason nor the page says Chopmark will try again or that putting back the rows lets it decide; both say "Recovery no longer reads this change."', async () => {
  await waitFor('the change whose marker row was taken away to say it cannot be decided', async () => isCannot(ids.taken), 120_000, 200);
  const problems = await closedWords('taken', 'written');
  // chopmark.applied emptied: the sentence that says putting its rows back lets Chopmark decide.
  await lost('emptied', 'emptied');
  await waitFor('the change of the emptied table to say it cannot be decided', async () => isCannot(ids.emptied), 120_000, 200);
  if (!String(recordOf(ids.emptied).statusReason).includes(PUT_BACK)) problems.push(`the state: the emptied table's change does not say ${JSON.stringify(PUT_BACK)}: ${recordOf(ids.emptied).statusReason}`);
  problems.push(...(await closedWords('emptied', 'dismiss')));
  assert.deepEqual(problems, []);
});
