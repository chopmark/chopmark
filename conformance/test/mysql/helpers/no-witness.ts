// Ruling R12 of the owner's decisions (21 December 2026, Addendum 2; audit M7,
// M7-audit-mysql-seal-reuse.md): on MySQL, recovery never says "applied".
//
// MySQL gives this build no witness that only the server writes. The seal travels in the text of
// the marker INSERT, which other accounts can read, and an account with RELOAD can make COMMIT fail
// at will. So when the answer to COMMIT was an error, was lost, or was never recorded (serve stopped
// in between), a marker row is not proof. With a marker row there, the change goes to "cannot
// decide", and a person closes it (ruling R1). With none, it is "not applied", as before. "Applied"
// comes only from the server's OK to COMMIT, received by Chopmark itself.
//
// What a change in that state must say, shared by every file that builds it. The three sentences of
// what Chopmark found are fixed here, word for word:
//   SEALED          the marker row is there with the right seal, which a committed write leaves;
//   NO_PROOF        on MySQL this build cannot prove who wrote that row;
//   rowsToLookAt()  the rows to look at, by primary key as Chopmark shows a key elsewhere.

import assert from 'node:assert/strict';
import { sleep, type Agent, type Browser } from '../../helpers/chopmark.ts';
import { pageText } from './round4-write.ts';

/** The words a reason holds once Chopmark cannot decide a change (engine::words::CANNOT_DECIDE). */
export const CANNOT = 'Chopmark cannot decide this from the database';
/** R12: the marker row is there with the right seal, which is what a committed write leaves. */
export const SEALED = "chopmark.applied holds this change's marker row with the right seal, which is what a committed write leaves.";
/** R12: on MySQL this build cannot prove who wrote that row. */
export const NO_PROOF = 'On MySQL this build cannot prove who wrote that row.';
/** R12: the rows a person looks at. `keys` as Chopmark shows a key: ["2"], ["1","a"]. */
export function rowsToLookAt(table: string, keys: string[]): string {
  return `Rows to look at in ${table}, by primary key: ${keys.join(', ')}.`;
}
/**
 * Ruling R13: what NOTES, DESIGN section 28 and init's closing text say, word for word, since the
 * audit of the seal (src/m7_docs_tests.rs pins the same sentences in the files).
 */
export const R13_SENTENCES = [
  'This build never takes a marker row as proof on MySQL.',
  "The seal travels in the text of the marker INSERT, so any account that can see Chopmark's statements can copy it.",
  "Those statements are in performance_schema's statement tables, and the digest summary keeps a sample after the session ends.",
  'They are in the process list and SHOW ENGINE INNODB STATUS, for an account with PROCESS.',
  'They are in the general log, the slow query log, and any audit or proxy log.',
  'An account with SELECT on chopmark.applied can read the seal before COMMIT, at READ UNCOMMITTED.',
  'An account with RELOAD can make COMMIT fail at will, with FLUSH TABLES WITH READ LOCK.',
  "Any account can hold a change's lock, and so keep recovery waiting.",
  "The mark's token and seal are in the server's logs from init on.",
  "So a change is applied only when Chopmark itself got the server's OK to COMMIT.",
];
/**
 * Init's output with each paragraph's lines joined where the terminal wrapping broke them, and R13's sentences
 * taken out by exact match: what is left is where a case looks for a word of its own (a table's
 * name such as "audit"), since R13's fixed sentences hold "audit", "proxy", "log", "RELOAD",
 * "PROCESS", "seal" and "lock" in every init on MySQL.
 */
export function withoutR13(output: string): string {
  // Each paragraph on one line, whatever its indent, so a sentence wrapped at any column is whole.
  let text = output
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.replace(/\s*\n\s*/g, ' '))
    .join('\n\n');
  for (const sentence of R13_SENTENCES) text = text.split(sentence).join(' ');
  return text;
}

/** Ruling R13: words false since R12, which init's closing text no longer says. */
export const R13_GONE = [/each needing a reply to COMMIT that was lost/, /Two cases it cannot see/, /Chopmark then says the change was applied/];

/** The receipt's sentence for a change Chopmark committed itself, in one transaction. */
export const ONE_TRANSACTION = /Committed to \S+ in one transaction/;

/** Who a case talks through: read each time, since a restart of serve gives a new agent and browser. */
export interface Through {
  agent: Agent;
  browser: Browser;
}

export interface Watched {
  /** Every status, and every status in a history, seen on the way. */
  seen: Set<string>;
  last: any;
}

/**
 * Reads a change's status until it says Chopmark cannot decide it, until it has a verdict (applied,
 * not applied, stale, rejected), or until `ms` pass. The caller's assertions say what may be seen.
 */
export async function untilCannotDecide(who: { agent: Agent }, id: string, ms = 60_000): Promise<Watched> {
  return watch(who, id, ms, (reason) => reason.includes(CANNOT));
}

/**
 * As untilCannotDecide, for a change that already said "cannot decide" for another cause (its
 * marker table was not trusted, say): until what Chopmark found names the sealed marker row.
 */
export async function untilSealedFound(who: { agent: Agent }, id: string, ms = 60_000): Promise<Watched> {
  return watch(who, id, ms, (reason) => reason.includes(CANNOT) && reason.includes(SEALED));
}

async function watch(who: { agent: Agent }, id: string, ms: number, done: (reason: string) => boolean): Promise<Watched> {
  const seen = new Set<string>();
  const end = Date.now() + ms;
  let last: any = null;
  for (;;) {
    last = await who.agent.call('status', { change_id: id });
    seen.add(last.status);
    for (const h of last.history ?? []) seen.add(h.status);
    if (last.status !== 'unknown' && last.status !== 'approved') break;
    if (done(String(last.status_reason ?? ''))) break;
    if (Date.now() > end) break;
    await sleep(150);
  }
  return { seen, last };
}

/** The rows to look at that a case checks, when it checks them. */
export interface LookAt {
  table: string;
  keys: string[];
}

/**
 * R12, for a change whose COMMIT was answered with an error, was lost, or was never recorded, and
 * whose marker row is there: "cannot decide", never "applied" or "not applied" on the way; what
 * Chopmark found says the three things R12 asks; no receipt says it was written; the page and the
 * agent's status say the same; propose_undo is refused. Returns the problems, so a case can say
 * all of them at once.
 */
export async function noWitnessProblems(who: Through, id: string, watched: Watched, rows?: LookAt): Promise<string[]> {
  const out: string[] = [];
  const { seen, last } = watched;
  const reason = String(last?.status_reason ?? '');
  if (seen.has('applied')) out.push(`R12: on MySQL recovery never says "applied" after an unknown COMMIT; seen: ${[...seen].join(', ')}: ${reason.slice(0, 400)}`);
  if (seen.has('not applied')) out.push(`the marker row is there, so never "not applied"; seen: ${[...seen].join(', ')}: ${reason.slice(0, 400)}`);
  if (last?.status !== 'unknown') out.push(`the change ends "${last?.status}", not "unknown" ("cannot decide"): ${reason.slice(0, 400)}`);
  const history = (last?.history ?? []).map((h: { status: string }) => h.status);
  if (JSON.stringify(history) !== JSON.stringify(['pending', 'approved', 'unknown'])) out.push(`the history is ${history.join(', ')}, not pending, approved, unknown`);
  if (!reason.startsWith('Unknown. ')) out.push(`the reason does not start "Unknown. ": ${reason.slice(0, 200)}`);
  if (!reason.includes(CANNOT)) out.push(`the reason does not say "${CANNOT}" (within the time given): ${reason.slice(0, 400)}`);
  if (!reason.includes(SEALED)) out.push(`what Chopmark found does not say, word for word, "${SEALED}": ${reason.slice(0, 600)}`);
  if (!reason.includes(NO_PROOF)) out.push(`what Chopmark found does not say, word for word, "${NO_PROOF}": ${reason.slice(0, 600)}`);
  if (rows && !reason.includes(rowsToLookAt(rows.table, rows.keys))) out.push(`what Chopmark found does not name the rows, word for word, "${rowsToLookAt(rows.table, rows.keys)}": ${reason.slice(0, 600)}`);
  if (/found it, sealed by Chopmark/.test(reason)) out.push(`the reason keeps the words of a recovery "applied": ${reason.slice(0, 300)}`);
  if ((last?.receipt?.execution ?? null) !== null) out.push(`a receipt says the change was written: ${JSON.stringify(last.receipt.execution).slice(0, 300)}`);
  const step = String(last?.next_step ?? '');
  if (!/cannot decide/i.test(step)) out.push(`the agent's next step does not say that Chopmark cannot decide: ${step}`);
  if (/status will settle it/i.test(step)) out.push(`the agent is told status will settle it: ${step}`);
  const page = await pageText(who.browser, id);
  if (ONE_TRANSACTION.test(page)) out.push(`the page says the change was committed in one transaction: "${page.slice(Math.max(0, page.search(ONE_TRANSACTION) - 80), page.search(ONE_TRANSACTION) + 120)}"`);
  if (!page.includes(SEALED)) out.push(`the page does not say "${SEALED}"`);
  if (!page.includes(NO_PROOF)) out.push(`the page does not say "${NO_PROOF}"`);
  const undo = await who.agent.raw('propose_undo', { change_id: id, reason: 'Take it back.' });
  if (!undo.isError) out.push(`propose_undo was taken for a change Chopmark cannot decide: ${undo.text.slice(0, 300)}`);
  return out;
}

/** noWitnessProblems, asserted. */
export async function assertNoWitness(who: Through, id: string, watched: Watched, rows?: LookAt): Promise<void> {
  assert.deepEqual(await noWitnessProblems(who, id, watched, rows), []);
}
