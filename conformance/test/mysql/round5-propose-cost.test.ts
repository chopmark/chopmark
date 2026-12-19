// M6-rulings.md, Addendum 6, ruling F3 (fifth audit, M7-54, medium): `propose` cannot be made to burn a
// runtime thread. The duplicate-name check is linear (a set), with the same sentence as before; one
// operation names at most as many columns as its table has, and more is refused before any work on
// the list. "A test sends 200,000 names and gets its refusal in well under a second, while four such
// requests at once do not delay the review page or a read by more than a second." The builder also
// looks for any other loop in propose, propose_undo, status, describe and read whose work grows
// faster than the request's size.
//
// The audit (engines/A7/P/scripts/slow.mjs, stall.mjs): 200,000 names in one operation took 27 s on one
// of serve's four runtime threads; four at once, the review page, ping, status and a read had no
// answer for 15 s and more. Measured again on fix4 by the test author (engines/T9/ev/f3a.txt): 25 s;
// four at once, no answer to anyone for 25 to 42 s.
//
// The same shape of attack on the other inputs (engines/T9/ev/f3a.txt, f3a-pages.txt) found requests
// inside every budget, and inside F3's rule, that kept serve from answering others for 10 to 18 s on a
// chosen table of 1,017 columns (InnoDB's most) with one- and two-character names: names looked up by
// scanning every column (preview.rs resolve_column), and the largest change the byte budgets accepted
// (450 rows x every column: 23 s to propose; pending, its status 3 to 3.8 s and its page 21.7 MB in
// 8.2 s). Addendum 7, G2: names are looked up in a map; on MySQL one change names at most 20,000
// values, counted over all its operations (key values, set values, inserted values); more is refused
// before any work on the list, and the refusal gives the limit and says to send smaller changes. Proof
// at the maximum, on the 1,017-column table: (a) a change of 20,000 named values and (b) a change of as
// many rows as the budgets take that sets one column each; for both, four proposals at once, then with
// the change pending four status calls at once and four loads of its page at once; in every phase the
// review page's health, an MCP ping, a status call and a small read are answered within 2 s. A proposal
// refused for the budget of pending changes, a lock or a permit after doing the work still counts.
// How the builder meets it (less work, holding less, work off the runtime threads) is not asserted.
//
//   MY-R5-F3-01  200,000 names in one operation (set, insert, key): each refused within 2 s, with a reason;
//   MY-R5-F3-02  four of them at once: health, ping, status and a read each answered within 1 s;
//   MY-R5-F3-03  a duplicate in 3 names: the same sentence as fix4 gave;
//   MY-R5-F3-04  an insert that names every column accepted; one more name refused for the count, before any
//                work on the list (not "has no column"); a set that names more than the table has, likewise;
//   MY-R5-F3-05  450 operations x 1,016 unknown names (457,650 values), four at once: each refused within 2 s
//                for the 20,000-value limit (G2), naming it; others answered within 2 s;
//   MY-R5-F3-06  450 rows x every column (457,650 values, fix4's largest accepted change), four at once: the same;
//   MY-R5-F3-10  (a) four proposals of exactly 20,000 values (20 rows x 999 columns, with their keys) at once:
//                others within 2 s; accepted (or refused for the pending budget, a lock or a permit);
//   MY-R5-F3-11  (a) 20,001 values: refused within 2 s before any work (no statement on the table), naming
//                the limit and saying to send smaller changes;
//   MY-R5-F3-07  (a) with a change of 20,000 values pending, four status calls of it at once: others within 2 s;
//   MY-R5-F3-08  (a) with that change pending, four loads of its page at once: others within 2 s;
//   MY-R5-F3-12  (b) 500 rows (the row budget) setting one column each, on the 1,017-column table: four
//                proposals at once, then four status calls, then four page loads: others within 2 s in each;
//   MY-R5-F3-09  the other tools' large inputs measured cheap on fix4 stay so (guards).
//
// Assumptions: A-R9-P1 to A-R9-P8 (ASSUMPTIONS.md, "Ninth round"); A-R12-17, the HTTP client ("Twelfth round").

import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { sleep } from '../helpers/chopmark.ts';
import { generalLogOf } from './helpers/inspect.ts';
import { within } from './helpers/narrow.ts';
import { PASSPHRASE, startMysqlScenario, WRITER, type MysqlScenario } from './helpers/scenario.ts';

/** InnoDB's most columns in one table, less the key. */
const WIDE = 1016;
/** The wide table's column names: one or two characters, in base 36 (never "id"). */
const shortName = (i: number): string => {
  const n = (i + 36).toString(36);
  return n === 'id' ? 'zz' : n;
};
const COLUMNS = Array.from({ length: WIDE }, (_, i) => shortName(i));
const SCHEMA = `
SET SESSION cte_max_recursion_depth = 10000;
CREATE TABLE u (k INT PRIMARY KEY, n VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO u VALUES (1, 'a'), (2, 'b');
CREATE TABLE d3 (k INT PRIMARY KEY, \`Label\` VARCHAR(20) NOT NULL, n VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO d3 VALUES (1, 'a', 'b');
CREATE TABLE w2 (id INT PRIMARY KEY, ${COLUMNS.map((c) => `\`${c}\` CHAR(1) NOT NULL DEFAULT 'a'`).join(', ')}) ENGINE=InnoDB;
INSERT INTO w2 (id) WITH RECURSIVE s (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 2080) SELECT n FROM s;
`;
const BODY_LIMIT = 4 * 1024 * 1024;
/** G2: the most values one change names on MySQL. */
const VALUES = 20_000;
/** The refusal for more than VALUES values gives the limit and says to send smaller changes (G2). */
function assertValueLimit(text: string, what: string): void {
  assert.match(text, /\b20,?000\b/, `${what}: the refusal gives the limit of 20,000 values: ${text.slice(0, 300)}`);
  assert.match(text, /smaller/i, `${what}: the refusal says to send smaller changes: ${text.slice(0, 300)}`);
  assert.doesNotMatch(text, /has no column|is not a primary key column/, `${what}: refused for the count before any work on the list, not after looking names up: ${text.slice(0, 300)}`);
}

let s: MysqlScenario;

// Every HTTP request of this file opens a loopback connection of its own (A-R12-17). Serve closes a
// kept-alive connection after 10 s idle, without a word; a case that builds megabytes of bodies
// synchronously can keep the event loop busy past that moment, and a pooled client then hands out the
// dead socket and its request is reset before serve sees it (engines/X2: 58 of 58 reused sockets idle
// for 10 s or more were reset, none of 62 new ones). No case here means connection reuse: each measures
// how long a request, or a probe, takes to be answered. `post` sends with no agent; the shared Browser
// helper (health, page loads, rejects) uses node's global agent, which keeps connections alive since
// node 19, so this file's process gets a global agent that does not.
const pooled = http.globalAgent;
http.globalAgent = new http.Agent({ keepAlive: false });

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.u', 'app.d3', 'app.w2'], serveEnv: { CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '3600000' } });
});

after(async () => {
  await s?.stop();
  http.globalAgent = pooled;
});

/** One POST to /mcp as the agent's client sends it (stateless), on a connection of its own, with how long it took. */
function post(body: string): Promise<{ status: number; text: string; ms: number }> {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: s.port,
        method: 'POST',
        path: '/mcp',
        agent: false,
        headers: { Host: `localhost:${s.port}`, Authorization: `Bearer ${s.token}`, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (d: Buffer) => chunks.push(d));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8'), ms: Date.now() - t0 }));
      },
    );
    req.on('error', (e) => resolve({ status: -1, text: String(e), ms: Date.now() - t0 }));
    req.write(body);
    req.end();
  });
}
const tool = (name: string, args: unknown): string => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
/** The tool's answer: refused or not, and its text (or the JSON-RPC error). */
function answer(r: { status: number; text: string }): { isError: boolean; text: string } {
  try {
    const j = JSON.parse(r.text);
    if (j.error) return { isError: true, text: `rpc error ${j.error.code}: ${j.error.message}` };
    return { isError: Boolean(j.result.isError), text: j.result.content.map((c: { text: string }) => c.text).join('\n') };
  } catch {
    return { isError: true, text: `HTTP ${r.status} ${r.text.slice(0, 200)}` };
  }
}
const names = (n: number, f: (i: number) => string, value = '1'): Record<string, string> => Object.fromEntries(Array.from({ length: n }, (_, i) => [f(i), value]));
const proposeBody = (table: string, operations: unknown[]): string => tool('propose', { table, reason: 'Change the values.', operations });

interface Probed {
  /** The slowest answer of each probe, ms. */
  worst: Record<string, number>;
  rounds: number;
  /** How long each of the requests took, ms, in the order sent. */
  took: number[];
  answers: { isError: boolean; text: string }[];
  /** Each request's HTTP status (-1: no answer, as a reset or a broken pipe) and body, in the order sent. */
  replies: { status: number; text: string }[];
  /** Probe answers that were not the usual ones (a read past its time limit, a health check that failed), as seen. */
  odd: string[];
}

/**
 * Sends `requests` at once and, from the same moment until all have answered, every 250 ms the four
 * probes the ruling names (the review page's health, an MCP ping, a status call, a read), each timed.
 * Waits for every request to end (at most 240 s) before it returns, also when a probe fails, so that
 * no case leaves work running in serve for the next one.
 */
async function whileRunning(requests: (() => Promise<{ status: number; text: string; ms: number }>)[]): Promise<Probed> {
  let done = 0;
  const running = requests.map((r) => r().finally(() => done++));
  const worst: Record<string, number> = { health: 0, ping: 0, status: 0, read: 0 };
  const odd: string[] = [];
  let rounds = 0;
  const started = Date.now();
  const timed = async (what: string, p: () => Promise<string | null>) => {
    const t0 = Date.now();
    try {
      const note = await within(240_000, `the ${what} probe`, p());
      if (note) odd.push(`${what} at ${((t0 - started) / 1000).toFixed(1)} s: ${note}`);
    } catch (e) {
      odd.push(`${what} at ${((t0 - started) / 1000).toFixed(1)} s: ${(e as Error).message.slice(0, 200)}`);
    }
    worst[what] = Math.max(worst[what]!, Date.now() - t0);
  };
  do {
    await Promise.all([
      timed('health', async () => {
        const r = await s.browser.get(s.browser.path('/health'));
        return r.status === 200 ? null : `HTTP ${r.status} ${r.text.slice(0, 120)}`;
      }),
      timed('ping', async () => {
        const r = await post(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }));
        return r.status === 200 ? null : `HTTP ${r.status} ${r.text.slice(0, 120)}`;
      }),
      timed('status', async () => {
        const a = answer(await post(tool('status', { change_id: 'no-such-change' })));
        return /No such change/.test(a.text) ? null : a.text.slice(0, 160);
      }),
      timed('read', async () => {
        const a = answer(await post(tool('read', { sql: 'SELECT k FROM u WHERE k = 1' })));
        return !a.isError || /already doing \d+ things/.test(a.text) ? null : a.text.slice(0, 160);
      }),
    ]);
    rounds++;
    if (done < requests.length) await sleep(250);
  } while (done < requests.length && Date.now() - started < 240_000);
  const results = await within(240_000, 'the requests to end', Promise.all(running));
  return { worst, rounds, took: results.map((r) => r.ms), answers: results.map(answer), replies: results.map((r) => ({ status: r.status, text: r.text })), odd };
}

/**
 * Every request was answered by serve: an HTTP status from 200 to 499 by default (a refusal of the
 * input is an answer), never -1 (a reset or a broken pipe: the request never reached serve) nor a 5xx.
 * So a request that did not reach serve cannot pass for a cheap one (A-R12-17).
 */
function assertReached(p: Probed, what: string, ok: (status: number) => boolean = (n) => n >= 200 && n < 500): void {
  const bad = p.replies.flatMap((r, i) => (ok(r.status) ? [] : [`request ${i + 1}: HTTP ${r.status} ${r.text.slice(0, 160)}`]));
  assert.deepEqual(bad, [], `${what}: not every request was answered by serve`);
}

/** The requests were answered by serve (assertReached), and the probes within `boundMs`, as usual. */
function assertAnswered(p: Probed, boundMs: number, what: string): void {
  assertReached(p, what);
  for (const [probe, ms] of Object.entries(p.worst)) {
    assert.ok(ms <= boundMs, `${what}: the ${probe === 'health' ? "review page's health" : probe} took ${ms} ms to answer while they ran (bound ${boundMs} ms); the requests took ${p.took.join(', ')} ms${p.odd.length ? `; also: ${p.odd.slice(0, 3).join(' | ')}` : ''}`);
  }
  assert.deepEqual(p.odd, [], `${what}: the probes were answered, but not as usual`);
}

// ---- 200,000 names (M7-54) --------------------------------------------------------------------------

const TWO_HUNDRED_K: [string, unknown][] = [
  ['set', { key: { k: '1' }, set: names(200_000, (i) => 'c' + i) }],
  ['insert', { insert: names(200_000, (i) => 'c' + i) }],
  ['key', { key: names(200_000, (i) => 'c' + i), set: { n: 'x' } }],
];

// Fails when: the duplicate check is quadratic (fix4: preview.rs:268-279, normalise_names; 25 s for 200,000 names), or the count of names (F3) or of values (G2) is checked after the work on the list.
test('MY-R5-F3-01 (F3): one operation naming 200,000 columns (set, insert, key) is refused within 2 s, with a reason', async (t) => {
  const seen: [string, number, { isError: boolean; text: string }][] = [];
  for (const [form, op] of TWO_HUNDRED_K) {
    const body = proposeBody('app.u', [op]);
    assert.ok(Buffer.byteLength(body) < BODY_LIMIT, 'inside the MCP body limit');
    const r = await within(240_000, `the ${form} proposal`, post(body));
    seen.push([form, r.ms, answer(r)]);
    t.diagnostic(`${form}: ${r.ms} ms: ${answer(r).text.slice(0, 120)}`);
  }
  for (const [form, ms, a] of seen) {
    assert.ok(a.isError, `${form}: refused: ${a.text.slice(0, 200)}`);
    assert.doesNotMatch(a.text, /internal error|panick/i, a.text.slice(0, 200));
    assert.match(a.text, /column|values?\b/i, `${form}: the reason says what is wrong (too many columns in the operation, or too many values in the change): ${a.text.slice(0, 200)}`);
    assert.ok(ms <= 2000, `${form}: 200,000 names took ${ms} ms to refuse (the ruling: well under a second; 2 s allowed on a loaded machine); all three: ${seen.map(([f, m]) => `${f} ${m} ms`).join(', ')}`);
  }
});

// Fails when: four such requests at once hold serve's runtime threads, so the review page, ping, status and the read wait (fix4: no answer for 25 to 42 s).
test('MY-R5-F3-02 (F3): four proposals of 200,000 names at once: the review page\'s health, ping, status and a read each answered within 1 s', async (t) => {
  const body = proposeBody('app.u', [TWO_HUNDRED_K[0]![1]]);
  const p = await whileRunning([0, 1, 2, 3].map(() => () => post(body)));
  t.diagnostic(`probes, slowest: ${JSON.stringify(p.worst)} over ${p.rounds} rounds; the four took ${p.took.join(', ')} ms`);
  for (const a of p.answers) assert.ok(a.isError, a.text.slice(0, 200));
  assertAnswered(p, 1000, 'four proposals of 200,000 names');
  for (const ms of p.took) assert.ok(ms <= 2000, `each of the four is refused within 2 s; they took ${p.took.join(', ')} ms`);
});

// ---- the sentence and the count -----------------------------------------------------------------------

// Fails when: the linear check changes what a small duplicate is told (fix4's sentence, measured: engines/T9/ev/f3b.txt).
test('MY-R5-F3-03 (F3): a duplicate in three names is refused with the same sentence as before', async () => {
  // "Label" and "`Label`" name one column: its name, and how describe shows it.
  for (const [form, op] of [
    ['set', { key: { k: '1' }, set: { Label: 'x', '`Label`': 'y', n: 'z' } }],
    ['set, other order', { key: { k: '1' }, set: { n: 'z', '`Label`': 'y', Label: 'x' } }],
    ['insert', { insert: { k: '2', Label: 'x', '`Label`': 'y' } }],
  ] as [string, unknown][]) {
    const a = await s.agent.raw('propose', { table: 'app.d3', reason: 'Change the label.', operations: [op] });
    assert.ok(a.isError, `${form}: ${a.text.slice(0, 200)}`);
    assert.equal(a.text, 'Operation 1 names the column `Label` twice.', `${form}: the sentence fix4 gave`);
  }
});

// Fails when: an operation that names every column of its table is refused by the new rule (off by one), or one that names more is not refused for the count before any work on the list (fix4: "app.d3 has no column ...", found by looking each name up).
test('MY-R5-F3-04 (F3): an insert naming every column is accepted; one more name is refused for the count; a set naming more columns than the table has, likewise', async () => {
  const all = await s.agent.raw('propose', { table: 'app.d3', reason: 'Add a row.', operations: [{ insert: { k: '3', Label: 'x', n: 'y' } }] });
  assert.ok(!all.isError, `as many names as the table has columns: ${all.text.slice(0, 300)}`);
  assert.equal(JSON.parse(all.text).status, 'pending');
  for (const [form, op] of [
    ['insert, 4 names', { insert: { k: '4', Label: 'x', n: 'y', extra: 'z' } }],
    ['set, 4 names', { key: { k: '1' }, set: { Label: 'x', n: 'y', extra: 'z', more: 'w' } }],
  ] as [string, unknown][]) {
    const a = await s.agent.raw('propose', { table: 'app.d3', reason: 'Add a row.', operations: [op] });
    assert.ok(a.isError, `${form}: ${a.text.slice(0, 200)}`);
    const said = a.text.replace(/^Operation 1\b/, '');
    assert.match(said, /\b(3|three|4|four)\b/i, `${form}: the refusal rests on the count, and names it (the table has 3 columns; the operation names 4): ${a.text}`);
    assert.doesNotMatch(a.text, /has no column/, `${form}: refused for the count before any work on the list, not after looking each name up: ${a.text}`);
  }
});

// ---- the same attack on the other inputs (findings of the ninth round; Addendum 7, G2) --------------------

/** As many operations as fit under the body limit, each naming `cells(j)`. */
function largest(make: (n: number) => string): { body: string; n: number } {
  let n = 500;
  let body = make(n);
  while (Buffer.byteLength(body) > BODY_LIMIT - 1000) body = make((n -= 10));
  return { body, n };
}

/** The person rejects the changes, so that the budget of pending changes (64 MiB) is free for the next case. */
async function reject(ids: string[]): Promise<void> {
  for (const id of ids) {
    const r = await within(240_000, `rejecting ${id}`, s.browser.decide(id, 'reject', PASSPHRASE));
    assert.equal(r.status, 303, `rejecting ${id} gave ${r.status}: ${r.text.slice(0, 200)}`);
  }
}

/** The ids of the proposals that were taken. */
const pendingOf = (p: Probed): string[] => p.answers.filter((a) => !a.isError).map((a) => JSON.parse(a.text).change_id as string);

// Fails when: each name is looked up by scanning the table's columns (fix4: preview.rs resolve_column, with an allocation per column), or the change's values are counted after the work on the list (G2): a request inside every byte budget holds a runtime thread for 10 s and more (fix4: 12.4 s of silence, four at once).
test('MY-R5-F3-05 (F3, G2): 450 operations each naming 1,016 unknown names on a 1,017-column table (457,650 values), four at once: each refused within 2 s for the 20,000-value limit; others answered within 2 s', async (t) => {
  const unknown = COLUMNS.map((c) => c.toUpperCase() + '_');
  const { body, n } = largest((k) => proposeBody('app.w2', Array.from({ length: k }, (_, j) => ({ key: { id: String(j + 1) }, set: Object.fromEntries(unknown.map((c) => [c, ''])) }))));
  t.diagnostic(`${n} operations x ${WIDE} names, ${Buffer.byteLength(body)} bytes`);
  const p = await whileRunning([0, 1, 2, 3].map(() => () => post(body)));
  t.diagnostic(`probes, slowest: ${JSON.stringify(p.worst)} over ${p.rounds} rounds; the four took ${p.took.join(', ')} ms; first answer: ${p.answers[0]!.text.slice(0, 100)}`);
  await reject(pendingOf(p));
  assertAnswered(p, 2000, `four proposals of ${n} x ${WIDE} names`);
  for (const a of p.answers) {
    assert.ok(a.isError, a.text.slice(0, 200));
    if (!/already doing \d+ things/.test(a.text)) assertValueLimit(a.text, `${n} x ${WIDE + 1} values`);
  }
  for (const ms of p.took) assert.ok(ms <= 2000, `each is refused within 2 s; they took ${p.took.join(', ')} ms`);
});

// Fails when: the largest change the byte budgets accepted on fix4 (450 rows x every column: 23 s each; four at once kept serve silent for 12 s) is still built, instead of being refused for the 20,000-value limit before any work (G2).
test('MY-R5-F3-06 (F3, G2): 450 rows x every column of a 1,017-column table (457,650 values), four at once on other rows: each refused within 2 s for the 20,000-value limit; others answered within 2 s', async (t) => {
  const make = (q: number) => (k: number) => proposeBody('app.w2', Array.from({ length: k }, (_, j) => ({ key: { id: String(q * 500 + j + 1) }, set: Object.fromEntries(COLUMNS.map((c) => [c, 'b'])) })));
  const sized = largest(make(0));
  const bodies = [0, 1, 2, 3].map((q) => make(q)(sized.n));
  t.diagnostic(`${sized.n} rows x ${WIDE} columns, ${Buffer.byteLength(bodies[0]!)} bytes each`);
  const p = await whileRunning(bodies.map((b) => () => post(b)));
  t.diagnostic(`probes, slowest: ${JSON.stringify(p.worst)} over ${p.rounds} rounds; the four took ${p.took.join(', ')} ms; answers: ${p.answers.map((a) => (a.isError ? a.text.slice(0, 80) : 'pending')).join(' / ')}`);
  await reject(pendingOf(p));
  assertAnswered(p, 2000, `four proposals of ${sized.n} x ${WIDE} cells`);
  for (const a of p.answers) {
    assert.ok(a.isError, `a change of ${sized.n * (WIDE + 1)} values was taken: ${a.text.slice(0, 200)}`);
    if (!/already doing \d+ things/.test(a.text)) assertValueLimit(a.text, `${sized.n} x ${WIDE + 1} values`);
  }
  for (const ms of p.took) assert.ok(ms <= 2000, `each is refused within 2 s; they took ${p.took.join(', ')} ms`);
});

// ---- (a) the largest change by values: exactly 20,000 -------------------------------------------------------

/** 20 rows from `first`, each its key and 999 set columns: exactly 20,000 named values; `extra` more set columns in the last row. */
function twentyThousand(first: number, extra = 0, value = 'b'): string {
  return proposeBody(
    'app.w2',
    Array.from({ length: 20 }, (_, j) => ({ key: { id: String(first + j) }, set: Object.fromEntries(COLUMNS.slice(0, 999 + (j === 19 ? extra : 0)).map((c) => [c, value])) })),
  );
}
let aChanges: string[] = [];

// Fails when: a change of 20,000 values (the most G2 allows) is refused, or four of them at once keep serve from answering others for more than 2 s.
test('MY-R5-F3-10 (G2, proof a): four proposals of exactly 20,000 values each (20 rows x 999 columns, with their keys) at once: taken (or refused for the pending budget, a lock or a permit); health, ping, status and a read each answered within 2 s', async (t) => {
  const bodies = [0, 1, 2, 3].map((q) => twentyThousand(2001 + q * 20));
  const p = await whileRunning(bodies.map((b) => () => post(b)));
  t.diagnostic(`probes, slowest: ${JSON.stringify(p.worst)} over ${p.rounds} rounds; the four took ${p.took.join(', ')} ms; answers: ${p.answers.map((a) => (a.isError ? a.text.slice(0, 80) : 'pending')).join(' / ')}`);
  aChanges = pendingOf(p);
  for (const a of p.answers.filter((x) => x.isError)) assert.match(a.text, /changes waiting for review would hold|locked|already doing \d+ things/i, `20,000 values is inside the limit; refused only for the pending budget, a lock or a permit: ${a.text.slice(0, 200)}`);
  assert.ok(aChanges.length >= 1, 'at least one of the four is taken');
  assertAnswered(p, 2000, 'four proposals of 20,000 values');
});

// Fails when: a change of 20,001 values is taken (fix4: no limit), or refused only after work on the list (a statement on the table), or the refusal does not give the limit and say to send smaller changes.
test('MY-R5-F3-11 (G2, proof a): 20,001 values are refused within 2 s before any work on the list, giving the limit and saying to send smaller changes', async () => {
  const mark = (await generalLogOf(s.db, WRITER)).length;
  const r = await within(240_000, 'the proposal of 20,001 values', post(twentyThousand(2081 - 20, 1)));
  const a = answer(r);
  const sent = (await generalLogOf(s.db, WRITER)).slice(mark).filter((e) => (e.command === 'Query' || e.command === 'Execute') && /`w2`/.test(e.argument));
  if (!a.isError) await reject([JSON.parse(a.text).change_id]);
  assert.ok(a.isError, `20,001 values were taken: ${a.text.slice(0, 200)}`);
  assertValueLimit(a.text, '20,001 values');
  assert.deepEqual(sent.map((e) => e.argument.slice(0, 120)), [], 'no statement on the table: the count comes before any work on the list');
  assert.ok(r.ms <= 2000, `refused after ${r.ms} ms`);
});

/** A pending change of 20,000 values (from F3-10, or made here). */
async function aPending(): Promise<string> {
  if (aChanges.length > 0) return aChanges[0]!;
  const a = answer(await within(240_000, 'a proposal of 20,000 values', post(twentyThousand(2001, 0, 'c'))));
  assert.ok(!a.isError, a.text.slice(0, 300));
  aChanges = [JSON.parse(a.text).change_id];
  return aChanges[0]!;
}

// Fails when: status of a pending change of 20,000 values reads and parses its whole record on serve's runtime threads, so four calls at once keep serve silent (fix4, for 457,650 values: 3.0 to 3.8 s each).
test('MY-R5-F3-07 (G2, proof a): with a change of 20,000 values pending, four status calls of it at once: health, ping, status and a read each answered within 2 s', async (t) => {
  const id = await aPending();
  const p = await whileRunning([0, 1, 2, 3].map(() => () => post(tool('status', { change_id: id }))));
  t.diagnostic(`probes, slowest: ${JSON.stringify(p.worst)} over ${p.rounds} rounds; the four status calls took ${p.took.join(', ')} ms`);
  for (const a of p.answers) assert.match(a.text, /pending/, a.text.slice(0, 200));
  assertAnswered(p, 2000, 'four status calls of a change of 20,000 values');
});

/** Four loads of a change's page at once, as requests for whileRunning. */
const pageLoads = (id: string) =>
  [0, 1, 2, 3].map(() => async () => {
    const t0 = Date.now();
    const r = await s.browser.get(s.browser.path(`/changes/${id}`));
    return { status: r.status, text: r.status === 200 ? '{"result":{"content":[{"text":"page"}]}}' : r.text.slice(0, 200), ms: Date.now() - t0 };
  });

// Fails when: the page of a change of 20,000 values is built whole on serve's runtime threads, so four loads at once keep serve from answering the agent and the page's other requests (fix4, for 457,650 values: 21.7 MB in 8.2 s; four at once, others waited 16 to 18 s).
test('MY-R5-F3-08 (G2, proof a): with that change pending, four loads of its review page at once: health, ping, status and a read each answered within 2 s', async (t) => {
  const id = await aPending();
  const p = await whileRunning(pageLoads(id));
  t.diagnostic(`probes, slowest: ${JSON.stringify(p.worst)} over ${p.rounds} rounds; the four page loads took ${p.took.join(', ')} ms`);
  await reject(aChanges);
  aChanges = [];
  assertReached(p, 'four loads of the page of a change of 20,000 values', (n) => n === 200);
  assertAnswered(p, 2000, 'four loads of the page of a change of 20,000 values');
});

// ---- (b) the largest change by rows: 500 rows, one column each ------------------------------------------------

// Fails when: a change of as many rows as the budgets take, setting one column each on a 1,017-column table, keeps serve from answering others for more than 2 s in any phase: while four are proposed at once, while four status calls of one ask at once, while four loads of its page run at once (whole-row images of 500 rows of 1,017 columns).
test('MY-R5-F3-12 (G2, proof b): 500 rows setting one column each on the 1,017-column table: four proposals at once, then four status calls, then four page loads: health, ping, status and a read answered within 2 s in each phase', async (t) => {
  const bodies = [0, 1, 2, 3].map((q) => proposeBody('app.w2', Array.from({ length: 500 }, (_, j) => ({ key: { id: String(q * 500 + j + 1) }, set: { [COLUMNS[0]!]: 'd' } }))));
  const proposed = await whileRunning(bodies.map((b) => () => post(b)));
  t.diagnostic(`proposals: probes, slowest: ${JSON.stringify(proposed.worst)} over ${proposed.rounds} rounds; the four took ${proposed.took.join(', ')} ms; answers: ${proposed.answers.map((a) => (a.isError ? a.text.slice(0, 80) : 'pending')).join(' / ')}`);
  const ids = pendingOf(proposed);
  try {
    for (const a of proposed.answers.filter((x) => x.isError)) assert.match(a.text, /changes waiting for review would hold|locked|already doing \d+ things/i, `1,000 values is inside the limit; refused only for the pending budget, a lock or a permit: ${a.text.slice(0, 200)}`);
    assert.ok(ids.length >= 1, 'at least one of the four is taken');
    const statusCalls = await whileRunning([0, 1, 2, 3].map(() => () => post(tool('status', { change_id: ids[0]! }))));
    t.diagnostic(`status: probes, slowest: ${JSON.stringify(statusCalls.worst)}; the four took ${statusCalls.took.join(', ')} ms`);
    const pages = await whileRunning(pageLoads(ids[0]!));
    t.diagnostic(`pages: probes, slowest: ${JSON.stringify(pages.worst)}; the four took ${pages.took.join(', ')} ms`);
    assertAnswered(proposed, 2000, 'four proposals of 500 rows');
    assertAnswered(statusCalls, 2000, 'four status calls of a change of 500 rows');
    for (const a of statusCalls.answers) assert.match(a.text, /pending/, a.text.slice(0, 200));
    assertReached(pages, 'four loads of the page of a change of 500 rows', (n) => n === 200);
    assertAnswered(pages, 2000, 'four loads of the page of a change of 500 rows');
  } finally {
    await reject(ids);
  }
});

// Fails when: one of the other tools' large inputs, cheap on fix4, starts to cost (guards for the builder's search of loops in propose_undo, status, describe and read).
test('MY-R5-F3-09 (F3): the other tools\' large inputs (measured cheap on fix4) are answered within 2 s each, and serve answers others meanwhile', async (t) => {
  const inputs: [string, string][] = [
    ['status with 200,000 ids in an array', tool('status', { change_id: Array.from({ length: 200_000 }, (_, i) => 'chg_' + i) })],
    ['status with a 4 MB id', tool('status', { change_id: 'c'.repeat(4_000_000) })],
    ['propose_undo with a 4 MB reason', tool('propose_undo', { change_id: 'chg_x', reason: 'r'.repeat(4_000_000) })],
    ['read with a 4 MB text', tool('read', { sql: `SELECT k FROM u WHERE n = '${'x'.repeat(4_000_000)}'` })],
    ['describe with 200,000 arguments', tool('describe', names(200_000, (i) => 't' + i))],
    ['a body nested 100,000 deep', '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":' + '{"a":'.repeat(100_000) + '1' + '}'.repeat(100_000) + '}'],
    ['a 4 MB tool name', tool('x'.repeat(4_000_000), {})],
    ['propose with 200,000 operations', proposeBody('app.u', Array.from({ length: 200_000 }, () => ({})))],
    ['propose with a reason of 200,000 keys', tool('propose', { table: 'app.u', reason: names(200_000, (i) => 'r' + i), operations: [{ key: { k: '1' }, set: { n: 'x' } }] })],
    ['propose deleting with 200,000 names', proposeBody('app.u', [{ delete: names(200_000, (i) => 'k' + i) }])],
    ['tools/list with 200,000 params', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: names(200_000, (i) => 'p' + i) })],
  ];
  for (const [what, body] of inputs) {
    assert.ok(Buffer.byteLength(body) <= BODY_LIMIT, `${what}: inside the body limit`);
    const p = await whileRunning([0, 1, 2, 3].map(() => () => post(body)));
    t.diagnostic(`${what}: took ${p.took.join(', ')} ms, HTTP ${p.replies.map((r) => r.status).join(', ')}; probes ${JSON.stringify(p.worst)}; first answer: ${p.answers[0]!.text.slice(0, 100)}`);
    // Each of the four was answered by serve (a refusal is an answer): a reset is not "cheap".
    assertReached(p, `four of: ${what}`);
    for (const ms of p.took) assert.ok(ms <= 2000, `${what}: took ${p.took.join(', ')} ms`);
    assertAnswered(p, 2000, `four of: ${what}`);
  }
  // describe over a 1,017-column table, as many at once as serve's permits for database work allow
  // beside the probes (A-R13-7). Each describe takes one of the agent's permits, and so does the read
  // probe, which runs from the same moment; serve does not wait for a permit, it refuses the call
  // ("already doing 4 things"), which is right. Four describe calls and the probe's read were five
  // for four permits, and one describe was refused about one run in four, by timing alone. Three
  // describe calls and the read probe fill the four permits exactly, so every describe must answer
  // with the tables, and database work is still at its most while the probes are timed.
  const permits = 4; // maxConcurrentDatabaseWork, serve's default; this scenario does not change it
  const probesWithAPermit = 1; // the read probe; health, ping and status take none
  const describes = permits - probesWithAPermit;
  const p = await whileRunning(Array.from({ length: describes }, () => () => post(tool('describe', {}))));
  t.diagnostic(`describe with the wide table, ${describes} at once: took ${p.took.join(', ')} ms, HTTP ${p.replies.map((r) => r.status).join(', ')}`);
  assertReached(p, `${describes} describe calls`);
  for (const a of p.answers) assert.ok(!a.isError, `describe answers with the tables: ${a.text.slice(0, 200)}`);
  for (const ms of p.took) assert.ok(ms <= 2000, `describe took ${p.took.join(', ')} ms`);
  assertAnswered(p, 2000, `${describes} describe calls`);
});
