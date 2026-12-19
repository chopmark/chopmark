// M6-rulings.md, Addendum 12 (fix round 6, after the audit of round 5: M8-mysql-round5-audit.md):
// K1, K5 and the note M8-6. K2, K3 and K4 are in round6-audit-rows.test.ts.
//
// K1 (M8-1): an approval comes before the agent's previews. Under H4 a preview and an apply take the
// same turn (one for all tables with expressions of their owner); a preview may hold it for the whole
// operation's limit (writeTimeoutMs), an apply waited only the lock time limit and was put back
// pending. So an agent that kept proposing slow changes on one such table kept every approval, on
// every such table, pending (8 of 8 in the audit, A8-T3). K1: a person's approval never waits for
// agents' previews longer than the lock time limit plus the cost of one row; two approvals wait for
// each other in order; with no approval waiting, H4 is unchanged.
// K5 (M8-5): the busy sentence says the lock is held, and that the holder may be this Chopmark,
// another copy of this installation, or another session of the database; not, as a fact, that it is
// this Chopmark process or another one of this installation.
// M8-6 (note): "ended its session" is said only once the thread is seen gone.
//
// The slow table is round5-write-cost.test.ts's `wx` (two virtual columns that each build three
// 17 MB values, a cheap indexed one): about 100 MiB and about a second for each row written (binary
// log on, binlog_row_image FULL, the test servers' and MySQL's defaults). `kb` and `kc` have a cheap
// CHECK constraint only: tables with expressions of their owner whose writes cost nothing.
//
//   MY-R6-K1-01  the audit's history: the agent proposes slow changes on wx without pause (two
//                proposals always under way, as A8-T3); a person approves six changes on kb, one
//                after another: each applies (none comes back busy), each within the lock time limit,
//                one row's cost, its own usual time and 1 s; every answer the agent gets is taken, a
//                refusal that names an approval, the time-limit refusal, or the busy refusal;
//   MY-R6-K1-02  one slow preview holds the turn when an approval arrives: the approval applies within
//                that bound; the preview is refused with a sentence that names an approval, no later
//                than the same bound after the approval was sent; nothing of the preview is kept;
//   MY-R6-K1-03  two approvals at once (kb and kc) while a slow preview holds the turn: both apply,
//                one after the other (never two of Chopmark's connections on tables with expressions
//                at the same time, by the general log), each within the lock time limit, one row's
//                cost, both usual times and 1 s;
//   MY-R6-K1-04  with no approval waiting, H4 holds as before: beside a slow preview on wx a proposal
//                on kb is refused with the busy sentence after the lock time limit, and the slow
//                preview goes on writing wx (a proposal that waits does not end it);
//   MY-R6-K5-01  an outside session (root) holds the lock a preview held (its name read from
//                performance_schema while the preview held it): a proposal on kb and an approval of a
//                change on kb are refused with the busy sentence, which says the lock is held, allows
//                for another session of the database, and does not say the holder is this Chopmark
//                process or another one of this installation; once root lets go, the approval applies;
//   MY-R6-N6-01  (M8-6) a preview refused at its time limit does not say that Chopmark ended its
//                session while MySQL still lists that session's thread.
//
// Assumptions: A-R12-1 to A-R12-7 (ASSUMPTIONS.md, "Twelfth round").

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { sleep, waitFor } from '../helpers/chopmark.ts';
import { generalLogOf, hexText, sessionsOf, userLocks, type LogEntry } from './helpers/inspect.ts';
import { within } from './helpers/narrow.ts';
import { visible } from './helpers/round4-write.ts';
import { changeFiles, PASSPHRASE, READER, startMysqlScenario, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const V = 'abcdefgh'.repeat(125);
/** wx's two expensive columns, as round5-write-cost.test.ts has them (H4's scale). */
const EXPENSIVE_X = "VARCHAR(64) AS (LEFT(REPLACE(REPLACE(REPEAT(v, 17000), 'a', 'x'), 'b', 'y'), 64)) VIRTUAL";
const plainTable = (t: string) => `CREATE TABLE ${t} (id INT PRIMARY KEY, k INT NOT NULL, v VARCHAR(1000) NOT NULL, n INT NOT NULL DEFAULT 0, KEY ${t}_k (k)) ENGINE=InnoDB DEFAULT CHARSET utf8mb4;`;
const fill = (t: string, rows: number) => `INSERT INTO ${t} (id, k, v, n) WITH RECURSIVE r (x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM r WHERE x < ${rows}) SELECT x, x % 50, '${V}', 0 FROM r;`;
const wxColumns = (t: string) => `ALTER TABLE ${t} ADD COLUMN gen_01 ${EXPENSIVE_X}, ADD COLUMN gen_02 ${EXPENSIVE_X}, ADD COLUMN gen_k INT AS (k * 2) VIRTUAL;
ALTER TABLE ${t} ADD INDEX ${t}_gk (gen_k);`;
// Virtual columns are added after the rows, so that MySQL never computes them for the fill. wxc is a
// copy that only the test's plain client writes (one row's cost); it is not chosen.
const SCHEMA = `
SET SESSION cte_max_recursion_depth = 10000;
${plainTable('wx')}
${fill('wx', 100)}
${wxColumns('wx')}
${plainTable('wxc')}
${fill('wxc', 10)}
${wxColumns('wxc')}
CREATE TABLE kb (id INT PRIMARY KEY, n INT NOT NULL, CONSTRAINT kb_n CHECK (n >= 0)) ENGINE=InnoDB;
INSERT INTO kb (id, n) WITH RECURSIVE r (x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM r WHERE x < 40) SELECT x, 0 FROM r;
CREATE TABLE kc (id INT PRIMARY KEY, n INT NOT NULL, CONSTRAINT kc_n CHECK (n >= 0)) ENGINE=InnoDB;
INSERT INTO kc (id, n) VALUES (1, 0), (2, 0), (3, 0);
`;
const TABLES = ['wx', 'kb', 'kc'];
const NAMES_EXPRESSION_TABLE = /`app`\.`(wx|kb|kc)`/;

/** The lock time limit (lockTimeoutMs, whole seconds on MySQL): what a preview waits for the turn (H4). */
const LOCK_MS = 2000;
/** The whole operation's limit (writeTimeoutMs) of a preview and of an apply (H4). */
const LIMIT_MS = 12_000;
/** What the approval bound allows beyond the ruling's terms (A-R12-2). */
const SLACK_MS = 1000;
/** The rows of a slow proposal: about 60 s of MySQL's own work, so it always runs until its limit. */
const SLOW_ROWS = Array.from({ length: 60 }, (_, i) => i + 1);

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({
    schema: SCHEMA,
    tables: TABLES.map((t) => `app.${t}`),
    serveEnv: {
      CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '3600000',
      CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '500',
      CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '1000',
      CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: String(LOCK_MS),
      CHOPMARK_LIMIT_WRITE_TIMEOUT_MS: String(LIMIT_MS),
    },
  });
});

after(async () => {
  await endBusy().catch(() => {});
  await s?.stop();
});

// ---- sentences ---------------------------------------------------------------------------------

/** The busy sentence (A-R10-19, unchanged: round5-write-cost.test.ts relies on it too). */
const BUSY = (text: string) => /\banother (change|preview|apply)\b/i.test(text) && /\btry again\b/i.test(text);
/** A refusal of a preview that gave the turn to an approval (A-R12-3). */
const APPROVAL = (text: string) => /\bapprov/i.test(text);
/** The refusal of a preview that reached its time limit (A-R10-22). */
const TIME_LIMIT = (text: string) => /\blimit\b/i.test(text) && /\b(time|seconds?|ms)\b/i.test(text);
/** A sentence that allows for a session other than Chopmark's holding the lock (A-R12-6). */
const ELSEWHERE = /\b(another|other|any|some) (MySQL |database )?(session|connection|client|account)s?\b|\b(sessions?|connections?|accounts?) of (the database|MySQL)\b/i;
/** "Ended its session", said as done (A-R12-7). */
const ENDED = /\bended (its|the|that connection's|the preview's) session\b/i;

// ---- what runs on the server ---------------------------------------------------------------------

/** Chopmark's connections that run a statement now (not the watcher's process-list reads). */
async function busy(): Promise<{ id: string; command: string; info: unknown }[]> {
  return [...(await sessionsOf(s.db, WRITER)), ...(await sessionsOf(s.db, READER))].filter((x) => x.command !== 'Sleep' && !/PROCESSLIST/i.test(String(x.info ?? '')));
}
const writesWx = (x: { info: unknown }) => /^\s*UPDATE\s+`app`\.`wx`/i.test(String(x.info ?? ''));

/** Ends Chopmark's connections that run a statement (KILL CONNECTION: engines/T9/ev/k1.jsonl), and waits until they are gone. */
async function endBusy(): Promise<void> {
  await waitFor('Chopmark\'s connections to end after KILL', async () => {
    const left = await busy();
    if (left.length === 0) return true;
    for (const x of left) if (x.command !== 'Killed') await s.db.exec(`KILL ${Number(x.id)}`).catch(() => {});
    return undefined;
  }, 60_000, 300).catch(() => {});
}

/** Waits until no statement of Chopmark's runs (a slow preview ends at its limit); ends what is left. */
async function quiet(): Promise<void> {
  const ok = await waitFor('Chopmark\'s statements to end', async () => ((await busy()).length === 0 ? true : undefined), LIMIT_MS + 10_000, 100).catch(() => false);
  if (!ok) await endBusy();
}

/** The connection of a preview that is writing wx now, waited for. */
async function writingWx(timeoutMs = 15_000): Promise<string | null> {
  return waitFor('a preview writing wx', async () => (await busy()).find(writesWx)?.id, timeoutMs, 50).catch(() => null);
}

const serverTime = (at: string) => Date.parse(`${at.replace(' ', 'T')}Z`);

/**
 * When each of the writer's connections since the mark worked on a table with expressions: from its
 * first statement that names one to the end of that transaction (ROLLBACK, COMMIT or its Quit), as
 * round5-write-cost.test.ts reads it (A-R10-20).
 */
async function expressionWork(mark: number): Promise<{ thread: string; from: number; to: number }[]> {
  const by = new Map<string, LogEntry[]>();
  for (const e of (await generalLogOf(s.db, WRITER)).slice(mark)) {
    if (!by.has(e.thread)) by.set(e.thread, []);
    by.get(e.thread)!.push(e);
  }
  const out: { thread: string; from: number; to: number }[] = [];
  for (const [thread, entries] of by) {
    const naming = entries.map((e, i) => (e.command === 'Query' && NAMES_EXPRESSION_TABLE.test(e.argument) ? i : -1)).filter((i) => i >= 0);
    if (!naming.length) continue;
    let last = naming[naming.length - 1]!;
    const close = entries.findIndex((e, i) => i > last && (e.command === 'Quit' || /^\s*(ROLLBACK|COMMIT)\b/i.test(e.argument)));
    if (close >= 0) last = close;
    out.push({ thread, from: serverTime(entries[naming[0]!]!.at), to: serverTime(entries[last]!.at) });
  }
  return out.sort((a, b) => a.from - b.from);
}
function overlapping(work: { thread: string; from: number; to: number }[]): string[] {
  const out: string[] = [];
  for (let i = 1; i < work.length; i++) {
    for (let j = 0; j < i; j++) {
      if (work[i]!.from < work[j]!.to) out.push(`connections ${work[j]!.thread} and ${work[i]!.thread} worked on tables with expressions at the same time (${work[j]!.to - work[i]!.from} ms together)`);
    }
  }
  return out;
}

// ---- the change's life --------------------------------------------------------------------------------

let nextKb = 0;
let counter = 100;
const setN = (rows: number[], n: number) => rows.map((id) => ({ key: { id: String(id) }, set: { n: String(n) } }));

/** Proposes a one-row change on kb or kc while the agent is quiet; its id. */
async function proposeOn(table: 'kb' | 'kc', row: number, n: number): Promise<string> {
  const p = await within(30_000, `the proposal on ${table}`, s.agent.raw('propose', { table: `app.${table}`, reason: 'Set a counter.', operations: setN([row], n) }));
  assert.ok(!p.isError, `the change on ${table} is proposed while the agent is quiet: ${p.text.slice(0, 300)}`);
  return JSON.parse(p.text).change_id as string;
}
const kbRow = () => ++nextKb;

interface Approval {
  ms: number;
  http: number;
  status: any;
  /** What the answer to the approve request says: its alert section (a 409 shows the reason there), else the whole page's visible text. */
  body: string;
}
/** The visible text of a page's alert section (`role="alert"`), or of the whole page when it has none. */
function alertOf(html: string): string {
  const m = /<section\b[^>]*\brole="alert"[^>]*>([\s\S]*?)<\/section>/.exec(html);
  return visible(m ? m[1]! : html).trim();
}
/** Approves as a person would (the page, then the form) and times it; the status after. */
async function approveTimed(id: string): Promise<Approval> {
  const t0 = Date.now();
  const r = await within(LIMIT_MS + 30_000, 'the approve response', s.browser.decide(id, 'approve', PASSPHRASE));
  const ms = Date.now() - t0;
  const status = await s.agent.call('status', { change_id: id });
  return { ms, http: r.status, status, body: alertOf(r.text) };
}
const reject = (id: string) => s.browser.decide(id, 'reject', PASSPHRASE).catch(() => {});

interface Answer {
  isError: boolean;
  text: string;
  unanswered?: boolean;
  /** When the answer came (Date.now()). */
  at: number;
}
/** A slow proposal on wx: an update of n in 60 rows, to a value no row holds. */
function slowProposal(): Promise<Answer> {
  const n = ++counter;
  return within(LIMIT_MS + 60_000, 'an answer to the slow proposal', s.agent.raw('propose', { table: 'app.wx', reason: 'Change many counters.', operations: setN(SLOW_ROWS, n) }))
    .then((r) => ({ ...r, at: Date.now() }))
    .catch((e: Error) => ({ isError: true, text: `no answer: ${e.message}`, unanswered: true, at: Date.now() }));
}
const wxSum = () => s.db.value('SELECT CAST(SUM(n * 1000 + id) AS CHAR) FROM app.wx');

/** What an answer of the agent's was, for the diagnostics. */
function kind(a: { isError: boolean; text: string; unanswered?: boolean }): string {
  if (a.unanswered) return 'no answer';
  if (!a.isError) return 'taken';
  if (APPROVAL(a.text)) return 'refused for an approval';
  if (BUSY(a.text)) return 'refused, busy';
  if (TIME_LIMIT(a.text)) return 'refused at the time limit';
  return `refused (${a.text.slice(0, 160)})`;
}

// ---- the bound's terms (A-R12-2) ------------------------------------------------------------------

interface Calibration {
  /** One row of wx written from a plain client and rolled back, the slower of two (ms). */
  oneRowMs: number;
  /** An approval of a one-row change on kb with the agent quiet, the slower of two (ms). */
  usualMs: number;
  /** For the report: the ROLLBACK alone of three rows of wx written by a plain client (ms). */
  rollback3Ms: number;
}
let measured: Calibration | null = null;

async function calibration(t: { diagnostic(m: string): void }): Promise<Calibration> {
  if (measured) return measured;
  await quiet();
  let oneRowMs = 0;
  for (const id of [1, 2]) {
    const c = await s.mysql.root('app');
    try {
      await c.exec('START TRANSACTION');
      const t0 = Date.now();
      await c.exec(`UPDATE wxc SET n = n + 1 WHERE id = ${id}`);
      await c.exec('ROLLBACK');
      oneRowMs = Math.max(oneRowMs, Date.now() - t0);
    } finally {
      await c.end();
    }
  }
  let rollback3Ms = 0;
  const c = await s.mysql.root('app');
  try {
    await c.exec('START TRANSACTION');
    for (const id of [3, 4, 5]) await c.exec(`UPDATE wxc SET n = n + 1 WHERE id = ${id}`);
    const t0 = Date.now();
    await c.exec('ROLLBACK');
    rollback3Ms = Date.now() - t0;
  } finally {
    await c.end();
  }
  let usualMs = 0;
  for (let i = 0; i < 2; i++) {
    const id = await proposeOn('kb', kbRow(), 1);
    const a = await approveTimed(id);
    assert.equal(a.http, 303, `an approval with the agent quiet: ${a.body.slice(0, 300)}`);
    assert.equal(a.status.status, 'applied', `an approval with the agent quiet: ${a.status.status_reason}`);
    usualMs = Math.max(usualMs, a.ms);
  }
  measured = { oneRowMs, usualMs, rollback3Ms };
  t.diagnostic(`calibration: one row of wx from a plain client (with its ROLLBACK) ${oneRowMs} ms; ROLLBACK of three rows ${rollback3Ms} ms; an approval on kb with the agent quiet ${usualMs} ms; lock time limit ${LOCK_MS} ms`);
  return measured;
}

// ---- K1 ------------------------------------------------------------------------------------------

// Fails when: an approval waits for the turn only the lock time limit while the agent's previews hold it (fix5c: every approval answered 409 after the lock time limit, the change put back pending: M8-1, A8-T3), or waits for a preview's whole limit (12 s here) instead of at most one row; or a queued preview takes the turn ahead of a waiting approval and holds it; or a preview that gave way is answered with a sentence that is neither the approval's, the time limit's nor the busy one.
test('MY-R6-K1-01 (K1, the audit\'s history): the agent proposes slow changes on wx without pause; a person approves six changes on kb (a CHECK constraint only), one after another: each applies, none comes back busy, each within the lock time limit, one row\'s cost, its own usual time and 1 s', async (t) => {
  const c = await calibration(t);
  const bound = LOCK_MS + c.oneRowMs + c.usualMs + SLACK_MS;
  const ids: string[] = [];
  for (let i = 0; i < 6; i++) ids.push(await proposeOn('kb', kbRow(), 2));
  const faults: string[] = [];
  const said: (Answer & { from: number; loop: string })[] = [];
  const lines: string[] = [];
  let stop = false;
  const t1 = Date.now();
  const loop = async (name: string) => {
    while (!stop) {
      const from = Date.now();
      said.push({ ...(await slowProposal()), from, loop: name });
    }
  };
  // Two proposals always under way: one holds the turn, one waits for it (A8-T3).
  const loops = [loop('A'), sleep(300).then(() => loop('B'))];
  let contested = 0;
  try {
    if (!(await writingWx())) faults.push('not built: the agent\'s proposals were never seen writing wx');
    await sleep(1500);
    for (const [i, id] of ids.entries()) {
      const held = (await busy()).some(writesWx);
      if (held) contested++;
      const at = Date.now() - t1;
      const a = await approveTimed(id);
      lines.push(`approval ${i + 1} at ${at} ms (${held ? 'a preview was writing wx' : 'no preview was writing wx'}): ${a.ms} ms, http ${a.http}, status ${a.status.status}`);
      if (a.http !== 303) faults.push(`approval ${i + 1}: answered ${a.http}${a.http === 409 ? ' (busy)' : ''} after ${a.ms} ms, the change ${a.status.status}: ${a.body.slice(0, 240)}`);
      else if (a.status.status !== 'applied') faults.push(`approval ${i + 1}: ${a.status.status}: ${String(a.status.status_reason).slice(0, 240)}`);
      if (a.ms > bound) faults.push(`approval ${i + 1} took ${a.ms} ms: more than the lock time limit, one row's cost, its usual time and ${SLACK_MS} ms (${bound} ms)`);
      await sleep(1500);
    }
  } finally {
    stop = true;
    await Promise.all(loops);
    for (const x of said) if (!x.isError) await reject(JSON.parse(x.text).change_id);
    for (const id of ids) {
      const st = await s.agent.call('status', { change_id: id }).catch(() => null);
      if (st?.status === 'pending') await reject(id);
    }
    await quiet();
  }
  for (const l of lines) t.diagnostic(l);
  t.diagnostic(`bound for each approval: ${bound} ms (lock ${LOCK_MS}, one row ${c.oneRowMs}, usual ${c.usualMs}, ${SLACK_MS})`);
  const counts = new Map<string, number>();
  for (const x of said) counts.set(kind(x), (counts.get(kind(x)) ?? 0) + 1);
  t.diagnostic(`the agent's ${said.length} answers: ${[...counts].map(([k, n]) => `${n} ${k}`).join('; ')}`);
  for (const x of said.slice(0, 40)) t.diagnostic(`agent ${x.loop} ${x.from - t1}..${x.at - t1} ms: ${kind(x)}`);
  if (contested < 4) faults.push(`not built: only ${contested} of ${ids.length} approvals came while a preview was writing wx`);
  for (const x of said) {
    const k = kind(x);
    if (k === 'no answer' || k.startsWith('refused (')) faults.push(`an answer to the agent that is neither taken, the approval's refusal, the busy one nor the time limit's: ${k}`);
  }
  assert.deepEqual(faults, []);
});

// Fails when: a preview that holds the turn does not look for a waiting approval between its rows (fix5c: it runs on to its limit, 12 s, while the approval is answered 409 after the lock time limit), or gives way with a sentence that does not say an approval needed the turn, or keeps anything (a change record, a row of wx).
test('MY-R6-K1-02 (K1): a slow preview holds the turn when an approval arrives: the approval applies within the lock time limit, one row\'s cost, its usual time and 1 s; the preview is refused with a sentence that names the approval, within the same bound from the approval; nothing of the preview is kept', async (t) => {
  const c = await calibration(t);
  const bound = LOCK_MS + c.oneRowMs + c.usualMs + SLACK_MS;
  const id = await proposeOn('kb', kbRow(), 3);
  const sum = await wxSum();
  const records = changeFiles(s.dataDir).length;
  const faults: string[] = [];
  const slow = slowProposal();
  try {
    const thread = await writingWx();
    assert.ok(thread, 'not built: the slow proposal was never seen writing wx');
    await sleep(2000);
    const a0 = Date.now();
    const a = await approveTimed(id);
    const p = await slow;
    t.diagnostic(`approval: ${a.ms} ms, http ${a.http}, status ${a.status.status}; the slow preview answered ${p.at - a0} ms after the approval was sent: ${p.text.slice(0, 300)}; bound ${bound} ms`);
    if (a.http !== 303) faults.push(`the approval was answered ${a.http}${a.http === 409 ? ' (busy)' : ''} after ${a.ms} ms: ${a.body.slice(0, 240)}`);
    else if (a.status.status !== 'applied') faults.push(`the approval ended ${a.status.status}: ${String(a.status.status_reason).slice(0, 240)}`);
    if (a.ms > bound) faults.push(`the approval took ${a.ms} ms (${bound} ms allowed)`);
    if (!p.isError) {
      faults.push('the slow preview (60 rows, about 60 s of MySQL\'s work) was taken');
      await reject(JSON.parse(p.text).change_id);
    } else if (!APPROVAL(p.text)) faults.push(`the slow preview was not refused with a sentence that says an approval needed the turn: ${p.text.slice(0, 300)}`);
    if (p.at - a0 > bound) faults.push(`the slow preview was answered ${p.at - a0} ms after the approval was sent (${bound} ms allowed)`);
  } finally {
    await quiet();
  }
  if ((await wxSum()) !== sum) faults.push('rows of wx changed');
  if (changeFiles(s.dataDir).length !== records) faults.push(`a change of the slow preview is on record (${changeFiles(s.dataDir).length - records} more)`);
  assert.deepEqual(faults, []);
});

// Fails when: two approvals that wait at once are not served one after the other (one comes back busy: fix5c answers both 409 after the lock time limit while the preview holds the turn), or run together on tables with expressions, or wait longer than their bound.
test('MY-R6-K1-03 (K1): two approvals at once (kb and kc) while a slow preview holds the turn: both apply, one after the other, each within the lock time limit, one row\'s cost, both usual times and 1 s', async (t) => {
  const c = await calibration(t);
  const bound = LOCK_MS + c.oneRowMs + 2 * c.usualMs + SLACK_MS;
  const id1 = await proposeOn('kb', kbRow(), 4);
  const id2 = await proposeOn('kc', 1, 4);
  const mark = (await generalLogOf(s.db, WRITER)).length;
  const faults: string[] = [];
  const slow = slowProposal();
  try {
    assert.ok(await writingWx(), 'not built: the slow proposal was never seen writing wx');
    await sleep(1500);
    const [a1, a2] = await Promise.all([approveTimed(id1), approveTimed(id2)]);
    const p = await slow;
    for (const [what, a] of [['kb', a1], ['kc', a2]] as const) {
      t.diagnostic(`approval on ${what}: ${a.ms} ms, http ${a.http}, status ${a.status.status}`);
      if (a.http !== 303) faults.push(`the approval on ${what} was answered ${a.http}${a.http === 409 ? ' (busy)' : ''} after ${a.ms} ms: ${a.body.slice(0, 240)}`);
      else if (a.status.status !== 'applied') faults.push(`the approval on ${what} ended ${a.status.status}: ${String(a.status.status_reason).slice(0, 240)}`);
      if (a.ms > bound) faults.push(`the approval on ${what} took ${a.ms} ms (${bound} ms allowed: lock ${LOCK_MS}, one row ${c.oneRowMs}, twice the usual ${c.usualMs}, ${SLACK_MS})`);
    }
    t.diagnostic(`the slow preview: ${kind(p)}`);
    if (!p.isError) await reject(JSON.parse(p.text).change_id);
  } finally {
    await quiet();
  }
  const work = await expressionWork(mark);
  t.diagnostic(`connections on tables with expressions: ${work.map((w) => `${w.thread} ${w.to - w.from} ms`).join(', ')}`);
  faults.push(...overlapping(work));
  assert.deepEqual(faults, []);
});

// Fails when: the priority of approvals reaches proposals too: a proposal that waits for the turn ends the preview that holds it, or is let in beside it (H4's one at a time), or is refused with another sentence or after another wait than the lock time limit.
test('MY-R6-K1-04 (K1, H4 unchanged): with no approval waiting, beside a slow preview on wx a proposal on kb is refused with the busy sentence after the lock time limit, and the slow preview goes on writing wx', async (t) => {
  const faults: string[] = [];
  const slow = slowProposal();
  try {
    const thread = await writingWx();
    assert.ok(thread, 'not built: the slow proposal was never seen writing wx');
    await sleep(1000);
    const t0 = Date.now();
    const other = await within(LIMIT_MS + 10_000, 'the proposal on kb', s.agent.raw('propose', { table: 'app.kb', reason: 'Set a counter.', operations: setN([kbRow()], 5) }));
    const otherMs = Date.now() - t0;
    const still = (await busy()).some((x) => x.id === thread && writesWx(x));
    t.diagnostic(`the proposal on kb beside the slow one: ${otherMs} ms, ${kind(other)}; the slow preview (connection ${thread}) still writing wx after it: ${still}`);
    if (!other.isError) {
      faults.push(`the proposal on kb was taken while the slow preview held the turn (${otherMs} ms)`);
      await reject(JSON.parse(other.text).change_id);
    } else if (!BUSY(other.text)) faults.push(`the proposal on kb was refused, not with the busy sentence: ${other.text.slice(0, 240)}`);
    else if (otherMs < LOCK_MS - 500 || otherMs > LOCK_MS + 3000) faults.push(`the proposal on kb was refused after ${otherMs} ms, not after the lock time limit (${LOCK_MS} ms)`);
    if (!still) faults.push('the slow preview no longer wrote wx after a proposal (not an approval) had waited for the turn');
  } finally {
    // The test's own clean-up: the slow one is not waited for.
    await endBusy();
    const p = await slow;
    if (!p.isError) await reject(JSON.parse(p.text).change_id);
    await quiet();
  }
  assert.deepEqual(faults, []);
});

// ---- K5 ------------------------------------------------------------------------------------------

/** K5's facts in a busy sentence (A-R12-6). */
function k5Facts(where: string, text: string, faults: string[]): void {
  if (!BUSY(text)) faults.push(`${where} is not the busy sentence: ${text.slice(0, 300)}`);
  if (/\bby this Chopmark process or another one of this installation\b/i.test(text)) faults.push(`${where} says, as a fact, that the holder is this Chopmark process or another one of this installation (an outside session holds it): ${text.slice(0, 300)}`);
  if (!ELSEWHERE.test(text)) faults.push(`${where} does not allow for another session of the database holding the lock: ${text.slice(0, 300)}`);
  if (!/\b(held|holds)\b/i.test(text)) faults.push(`${where} does not say the lock is held: ${text.slice(0, 300)}`);
}

// Fails when: the busy sentence says the turn is held by this Chopmark process or another one of this installation (fix5c: "is being previewed or applied now, by this Chopmark process or another one of this installation"), when an outside session holds it (M8-5, A8-T7); or does not say the lock is held; or the turn is not usable again once that session lets go.
test('MY-R6-K5-01 (K5): an outside session holds the lock a preview held (its name read from performance_schema): a proposal on kb and an approval on kb are refused with the busy sentence, which says the lock is held, allows for another session of the database and does not blame this installation as a fact; once the session lets go, the approval applies', async (t) => {
  const faults: string[] = [];
  const pendingId = await proposeOn('kb', kbRow(), 6);
  const slow = slowProposal();
  let names: string[] = [];
  try {
    assert.ok(await writingWx(), 'not built: the slow proposal was never seen writing wx');
    // The named locks the writer holds while only a preview runs, but a change's own lock.
    names = (await userLocks(s.db)).filter((l) => l.user === WRITER && !/^chopmark_apply_/.test(l.name)).map((l) => l.name);
    t.diagnostic(`named locks the writer held while the preview ran: ${JSON.stringify(names)}`);
  } finally {
    await endBusy();
    const p = await slow;
    if (!p.isError) await reject(JSON.parse(p.text).change_id);
    await quiet();
  }
  assert.ok(names.length > 0, 'not built: the preview held no named lock that another session could read');
  const outsider = await s.mysql.root();
  try {
    for (const name of names) {
      const got = await waitFor(`root to take ${name}`, async () => (String(await outsider.value(`SELECT GET_LOCK(${hexText(name)}, 1)`)) === '1' ? true : undefined), 30_000, 100).catch(() => false);
      assert.ok(got, `not built: root could not take ${name}`);
    }
    const t0 = Date.now();
    const proposal = await within(LIMIT_MS + 10_000, 'the proposal on kb', s.agent.raw('propose', { table: 'app.kb', reason: 'Set a counter.', operations: setN([kbRow()], 6) }));
    t.diagnostic(`the proposal on kb while root holds the lock: ${Date.now() - t0} ms: ${proposal.text.slice(0, 400)}`);
    if (!proposal.isError) {
      faults.push('not built: a proposal on kb was taken while root held the named locks the preview had held');
      await reject(JSON.parse(proposal.text).change_id);
    } else k5Facts('the proposal\'s refusal', proposal.text, faults);
    const a = await approveTimed(pendingId);
    t.diagnostic(`the approval on kb while root holds the lock: ${a.ms} ms, http ${a.http}, status ${a.status.status}: ${a.body.slice(0, 400)}`);
    if (a.http !== 409) faults.push(`the approval was not refused as busy: http ${a.http}, status ${a.status.status}`);
    else k5Facts('the approval\'s answer', a.body, faults);
    if (a.status.status !== 'pending') faults.push(`the change is ${a.status.status}, not pending`);
    if (a.ms > LIMIT_MS + LOCK_MS + 3000) faults.push(`the approval was answered after ${a.ms} ms (the limit, the lock time limit and 3 s: ${LIMIT_MS + LOCK_MS + 3000} ms)`);
  } finally {
    await outsider.exec('DO RELEASE_ALL_LOCKS()').catch(() => {});
    await outsider.end();
  }
  const again = await approveTimed(pendingId);
  t.diagnostic(`the approval once root let go: ${again.ms} ms, http ${again.http}, status ${again.status.status}`);
  if (again.status.status !== 'applied') faults.push(`once root let go, the approval ended ${again.status.status}: ${String(again.status.status_reason).slice(0, 200)}`);
  assert.deepEqual(faults, []);
});

// ---- M8-6 ------------------------------------------------------------------------------------------

// Fails when: the refusal at the time limit says Chopmark ended the preview's session on the OK of its KILL CONNECTION, while MySQL still lists that thread (fix5c, preview.rs: "closed the connection and ended its session (KILL CONNECTION)"; the thread finishes its row, about a second on wx, before it goes: M8-6). Passes when the thread was already gone at the answer, whatever the words.
test('MY-R6-N6-01 (M8-6): a preview refused at its time limit does not say that Chopmark ended its session while MySQL still lists that session\'s thread', async (t) => {
  const faults: string[] = [];
  let thread: string | null = null;
  const answer = within(LIMIT_MS + 60_000, 'an answer to the slow proposal', s.agent.raw('propose', { table: 'app.wx', reason: 'Change many counters.', operations: setN(SLOW_ROWS, ++counter) }))
    .then(async (r) => ({ ...r, listed: thread !== null && (await sessionsOf(s.db, WRITER)).some((x) => x.id === thread) }))
    .catch((e: Error) => ({ isError: true, text: `no answer: ${e.message}`, listed: false }));
  try {
    thread = await writingWx();
    assert.ok(thread, 'not built: the slow proposal was never seen writing wx');
    const p = await answer;
    t.diagnostic(`the preview's connection ${thread} ${p.listed ? 'was still listed' : 'was gone'} when the answer came: ${p.text.slice(0, 400)}`);
    if (!p.isError) {
      faults.push('the slow preview was taken');
      await reject(JSON.parse(p.text).change_id);
    } else if (!TIME_LIMIT(p.text)) faults.push(`the refusal does not say the preview reached its time limit: ${p.text.slice(0, 300)}`);
    if (p.listed && ENDED.test(p.text)) faults.push(`the refusal says Chopmark ended the preview's session, while MySQL still listed its thread: ${p.text.slice(0, 300)}`);
  } finally {
    await quiet();
  }
  assert.deepEqual(faults, []);
});
