// Ruling P2-1 (P2-rulings-postgres-0.4.0.md): the size of a change and the cost of its page are
// bounded on Postgres, as on MySQL (M6-rulings.md, G2 and the page-cost rulings). One change names
// at most 20,000 values, counted over all its operations (key values, set values, inserted values);
// more is refused before any work on the list, with the limit in the words and the advice to send
// smaller changes. No call holds serve's runtime for long work: other calls are answered within 2 s
// while a change at the limit, on the widest table Postgres allows (1,600 columns), is checked; and
// serve's memory stays bounded. Written by the test author before the build.
//
// What 0.4.0 before this round did (engines/T12/ev/p21-fix8.jsonl, p21b-fix8.jsonl, on
// chopmark-fix8-default): 20,001 values were taken; the largest change the byte budgets take on the
// 1,600-column table (280 rows x every column, 448,000 values, 4.1 MB) took 8 to 14 s to propose,
// four at once took serve to 1.19 GB, and other calls were still answered within 0.76 s; a change of
// exactly 20,000 values took 0.9 to 1.2 s, its page is 9.3 MB; 200,000 unknown names in one
// operation were refused in 0.11 s at the first name ("has no column"), after work on the list.
//
//   PG-P21-01  20,001 values (an update): refused within 2 s, with the exact sentence, and no statement
//              on the table: the count comes before any work on the list;
//   PG-P21-02  20,001 inserted values: the same;
//   PG-P21-03  exactly 20,000 values: taken (pending);
//   PG-P21-04  four proposals of exactly 20,000 values at once: taken (or refused for the pending
//              budget, a lock or a permit); the review page's health, an MCP ping, a status call and a
//              read each answered within 2 s;
//   PG-P21-05  with such a change pending, four status calls of it at once: the same bound;
//   PG-P21-06  four loads of its review page at once: the same bound; the page is drawn whole;
//   PG-P21-07  one operation naming 200,000 columns (set, insert, key): refused within 2 s for the
//              value limit, with the sentence, not after looking a name up;
//   PG-P21-08  the largest change the byte budgets take (as many rows of every column as fit under
//              the MCP body limit), four at once: each refused within 2 s for the value limit; others
//              answered within 2 s; serve's memory grows by less than 256 MiB;
//   PG-P21-09  (proof b) 200 rows setting one column each, the most rows the image budget takes on
//              this table with a margin: four proposals, four status calls, four page loads, others
//              answered within 2 s in each phase; serve under 1.5 GiB;
//   PG-P21-10  serve's memory stays bounded: four rounds of four loads of the page of a 20,000-value
//              change end within 128 MiB of where the first round ended, never above 1.5 GiB.
//
// Measured numbers that do not carry over from MySQL (reported, not copied): proof (b) used 500
// rows on MySQL's 1,017-column table; on Postgres's 1,600-column table 500 rows of whole-row images
// are over the 4 MiB image budget, and 250 is about the most (accepted in 1.06 s on fix8), so the
// case uses 200. On Postgres the 2-s bound for other calls already held on fix8 far over the limit;
// the limit bounds what one proposal costs (time, memory), not starvation.
//
// Assumptions: ASSUMPTIONS.md, "Fourteenth round" (A-R14-1 to A-R14-6). The exact words:
// engines/T12/RULINGS-T12.md, section 1.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { sleep } from './helpers/chopmark.ts';
import { PASSPHRASE, startScenario, type Scenario } from './helpers/scenario.ts';

/** Postgres's most columns in one table, less the key. */
const WIDE = 1599;
/** The wide table's column names: one to three characters, in base 36 (never "id"). */
const shortName = (i: number): string => {
  const n = (i + 36).toString(36);
  return n === 'id' ? 'id_' : n;
};
const COLUMNS = Array.from({ length: WIDE }, (_, i) => shortName(i));
const SCHEMA = `
CREATE TABLE u (k integer PRIMARY KEY, n text NOT NULL);
INSERT INTO u VALUES (1, 'a'), (2, 'b');
CREATE TABLE w (id integer PRIMARY KEY, ${COLUMNS.map((c) => `"${c}" text NOT NULL DEFAULT 'a'`).join(', ')});
INSERT INTO w (id) SELECT g FROM pg_catalog.generate_series(1, 2100) g;
`;
const BODY_LIMIT = 4 * 1024 * 1024;
const MiB = 1024;

/** The refusal of a change of more than 20,000 values, word for word (RULINGS-T12.md, section 1). */
const valueLimit = (n: number): string =>
  `This change names ${n} values over its operations (key values, set values and inserted values counted together), and one change names at most 20,000. Nothing was proposed. Send smaller changes, each of at most 20,000 values.`;

let s: Scenario;

// Every request opens a connection of its own (as round5-propose-cost.test.ts does, A-R12-17): no
// case here means reuse, and a reset must never pass for a fast answer.
const pooled = http.globalAgent;
http.globalAgent = new http.Agent({ keepAlive: false });

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.u', 'public.w'], logStatements: true, serveEnv: { CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '3600000' } });
});

after(async () => {
  await s?.stop();
  http.globalAgent = pooled;
});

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

/** serve's resident memory, in KiB, read from the process list (-1 when it cannot be found). */
function serveRss(): number {
  const r = spawnSync('ps', ['-axo', 'pid=,rss=,command='], { encoding: 'utf8' });
  const line = (r.stdout ?? '').split('\n').find((l) => l.includes(' serve --dir ') && l.includes(s.dataDir));
  return line ? Number(line.trim().split(/\s+/)[1]) : -1;
}

interface Probed {
  worst: Record<string, number>;
  rounds: number;
  took: number[];
  answers: { isError: boolean; text: string }[];
  replies: { status: number; text: string }[];
  odd: string[];
  /** serve's resident memory, KiB: when the requests were sent, the most seen while they ran, and after. */
  rss: { start: number; peak: number; after: number };
}

/**
 * Sends `requests` at once and, until all have answered, every 250 ms the four probes the rulings
 * name (the review page's health, an MCP ping, a status call, a read), each timed, and serve's
 * resident memory. Waits for every request to end (at most 240 s) before it returns.
 */
async function whileRunning(requests: (() => Promise<{ status: number; text: string; ms: number }>)[]): Promise<Probed> {
  let done = 0;
  const start = serveRss();
  let peak = start;
  const running = requests.map((r) => r().finally(() => done++));
  const worst: Record<string, number> = { health: 0, ping: 0, status: 0, read: 0 };
  const odd: string[] = [];
  let rounds = 0;
  const started = Date.now();
  const timed = async (what: string, p: () => Promise<string | null>) => {
    const t0 = Date.now();
    try {
      const note = await p();
      if (note) odd.push(`${what} at ${((t0 - started) / 1000).toFixed(1)} s: ${note}`);
    } catch (e) {
      odd.push(`${what} at ${((t0 - started) / 1000).toFixed(1)} s: ${(e as Error).message.slice(0, 200)}`);
    }
    worst[what] = Math.max(worst[what]!, Date.now() - t0);
  };
  do {
    peak = Math.max(peak, serveRss());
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
        const a = answer(await post(tool('read', { sql: 'SELECT k FROM public.u WHERE k = 1' })));
        return !a.isError || /already doing \d+ things/.test(a.text) ? null : a.text.slice(0, 160);
      }),
    ]);
    peak = Math.max(peak, serveRss());
    rounds++;
    if (done < requests.length) await sleep(250);
  } while (done < requests.length && Date.now() - started < 240_000);
  const results = await Promise.all(running);
  const after = serveRss();
  return { worst, rounds, took: results.map((r) => r.ms), answers: results.map(answer), replies: results.map((r) => ({ status: r.status, text: r.text })), odd, rss: { start, peak: Math.max(peak, after), after } };
}

function assertReached(p: Probed, what: string, ok: (status: number) => boolean = (n) => n >= 200 && n < 500): void {
  const bad = p.replies.flatMap((r, i) => (ok(r.status) ? [] : [`request ${i + 1}: HTTP ${r.status} ${r.text.slice(0, 160)}`]));
  assert.deepEqual(bad, [], `${what}: not every request was answered by serve`);
}

function assertAnswered(p: Probed, boundMs: number, what: string): void {
  assertReached(p, what);
  for (const [probe, ms] of Object.entries(p.worst)) {
    assert.ok(ms <= boundMs, `${what}: the ${probe === 'health' ? "review page's health" : probe} took ${ms} ms to answer while they ran (bound ${boundMs} ms); the requests took ${p.took.join(', ')} ms${p.odd.length ? `; also: ${p.odd.slice(0, 3).join(' | ')}` : ''}`);
  }
  assert.deepEqual(p.odd, [], `${what}: the probes were answered, but not as usual`);
}

const pendingOf = (p: Probed): string[] => p.answers.filter((a) => !a.isError).map((a) => JSON.parse(a.text).change_id as string);

async function reject(ids: string[]): Promise<void> {
  for (const id of ids) {
    const r = await s.browser.decide(id, 'reject', PASSPHRASE);
    assert.equal(r.status, 303, `rejecting ${id} gave ${r.status}: ${r.text.slice(0, 200)}`);
  }
}

/** The cluster log's length now, and the statements on table w written to it since a mark. */
const logMark = (): number => statSync(s.cluster.logFile).size;
function statementsOnW(mark: number): string[] {
  const text = readFileSync(s.cluster.logFile).subarray(mark).toString('utf8');
  return text.split('\n').filter((l) => /"w"|= 'w'/.test(l)).map((l) => l.slice(0, 160));
}

/**
 * Rows from `first` of table w: twelve rows naming the key and every other column (1,600 values
 * each), and a thirteenth naming the key and 799 columns: exactly 20,000 values; `extra` more set
 * columns in the last row.
 */
function twentyThousand(first: number, extra = 0, value = 'b'): string {
  return proposeBody(
    'public.w',
    Array.from({ length: 13 }, (_, j) => ({ key: { id: String(first + j) }, set: Object.fromEntries(COLUMNS.slice(0, j < 12 ? WIDE : 799 + extra).map((c) => [c, value])) })),
  );
}

/** The same count as inserted values: twelve rows of every column and one of the key and 799 more. */
function twentyThousandInserted(firstId: number, extra = 0): string {
  return proposeBody(
    'public.w',
    Array.from({ length: 13 }, (_, j) => ({ insert: { id: String(firstId + j), ...Object.fromEntries(COLUMNS.slice(0, j < 12 ? WIDE : 799 + extra).map((c) => [c, 'e'])) } })),
  );
}

// ---- the limit itself --------------------------------------------------------------------------------

// Fails when: a change of 20,001 values is taken (0.4.0 before this round: taken, 0.9 s), or refused only after work on the list (a statement on the table), or with other words than MySQL's.
test('PG-P21-01 (P2-1): 20,001 values (an update) are refused within 2 s before any work on the list, with the limit and the advice to send smaller changes', async () => {
  const mark = logMark();
  const r = await post(twentyThousand(1, 1));
  const a = answer(r);
  await sleep(200);
  const sent = statementsOnW(mark);
  if (!a.isError) await reject([JSON.parse(a.text).change_id]);
  assert.ok(a.isError, `20,001 values were taken: ${a.text.slice(0, 200)}`);
  assert.equal(a.text, valueLimit(20_001));
  assert.deepEqual(sent, [], 'no statement on the table: the count comes before any work on the list');
  assert.ok(r.ms <= 2000, `refused after ${r.ms} ms`);
});

// Fails when: inserted values are not counted, or counted after the work.
test('PG-P21-02 (P2-1): 20,001 inserted values are refused the same way', async () => {
  const mark = logMark();
  const r = await post(twentyThousandInserted(3001, 1));
  const a = answer(r);
  await sleep(200);
  const sent = statementsOnW(mark);
  if (!a.isError) await reject([JSON.parse(a.text).change_id]);
  assert.ok(a.isError, `20,001 inserted values were taken: ${a.text.slice(0, 200)}`);
  assert.equal(a.text, valueLimit(20_001));
  assert.deepEqual(sent, [], 'no statement on the table');
  assert.ok(r.ms <= 2000, `refused after ${r.ms} ms`);
});

// Fails when: the limit is off by one (exactly 20,000 is the most a change may name, and is taken).
test('PG-P21-03 (P2-1): exactly 20,000 values are taken', async () => {
  const a = answer(await post(twentyThousand(1)));
  assert.ok(!a.isError, `20,000 values is inside the limit: ${a.text.slice(0, 300)}`);
  assert.equal(JSON.parse(a.text).status, 'pending');
  await reject([JSON.parse(a.text).change_id]);
});

// ---- (a) at the limit ------------------------------------------------------------------------------

let aChanges: string[] = [];

// Fails when: four changes at the limit at once keep serve from answering others for more than 2 s.
test('PG-P21-04 (P2-1): four proposals of exactly 20,000 values at once: taken (or refused for the pending budget, a lock or a permit); health, ping, status and a read each answered within 2 s', async (t) => {
  const bodies = [0, 1, 2, 3].map((q) => twentyThousand(101 + q * 13));
  const p = await whileRunning(bodies.map((b) => () => post(b)));
  t.diagnostic(`probes, slowest: ${JSON.stringify(p.worst)} over ${p.rounds} rounds; the four took ${p.took.join(', ')} ms; serve ${Math.round(p.rss.start / MiB)} -> ${Math.round(p.rss.peak / MiB)} MiB`);
  aChanges = pendingOf(p);
  for (const a of p.answers.filter((x) => x.isError)) assert.match(a.text, /changes waiting for review would hold|locked|already doing \d+ things/i, `20,000 values is inside the limit: ${a.text.slice(0, 200)}`);
  assert.ok(aChanges.length >= 1, 'at least one of the four is taken');
  assertAnswered(p, 2000, 'four proposals of 20,000 values');
});

async function aPending(): Promise<string> {
  if (aChanges.length > 0) return aChanges[0]!;
  const a = answer(await post(twentyThousand(201, 0, 'c')));
  assert.ok(!a.isError, a.text.slice(0, 300));
  aChanges = [JSON.parse(a.text).change_id];
  return aChanges[0]!;
}

test('PG-P21-05 (P2-1): with a change of 20,000 values pending, four status calls of it at once: health, ping, status and a read each answered within 2 s', async (t) => {
  const id = await aPending();
  const p = await whileRunning([0, 1, 2, 3].map(() => () => post(tool('status', { change_id: id }))));
  t.diagnostic(`probes, slowest: ${JSON.stringify(p.worst)}; the four took ${p.took.join(', ')} ms`);
  for (const a of p.answers) assert.match(a.text, /pending/, a.text.slice(0, 200));
  assertAnswered(p, 2000, 'four status calls of a change of 20,000 values');
});

const pageLoads = (id: string) =>
  [0, 1, 2, 3].map(() => async () => {
    const t0 = Date.now();
    const r = await s.browser.get(s.browser.path(`/changes/${id}`));
    return { status: r.status, text: r.status === 200 ? '{"result":{"content":[{"text":"page"}]}}' : r.text.slice(0, 200), ms: Date.now() - t0 };
  });

test('PG-P21-06 (P2-1): with that change pending, four loads of its review page at once: health, ping, status and a read each answered within 2 s', async (t) => {
  const id = await aPending();
  const p = await whileRunning(pageLoads(id));
  t.diagnostic(`probes, slowest: ${JSON.stringify(p.worst)}; the four page loads took ${p.took.join(', ')} ms; serve ${Math.round(p.rss.start / MiB)} -> ${Math.round(p.rss.peak / MiB)} MiB`);
  await reject(aChanges);
  aChanges = [];
  assertReached(p, 'four loads of the page of a change of 20,000 values', (n) => n === 200);
  assertAnswered(p, 2000, 'four loads of the page of a change of 20,000 values');
});

// ---- far over the limit: refused before any work ------------------------------------------------------

// Fails when: 200,000 names are looked up before the change is counted (0.4.0 before this round: "public.u has no column "c0"", after the first name), or take more than 2 s.
test('PG-P21-07 (P2-1): one operation naming 200,000 columns (set, insert, key) is refused within 2 s for the value limit, with the sentence', async (t) => {
  for (const [form, op, n] of [
    ['set', { key: { k: '1' }, set: names(200_000, (i) => 'c' + i) }, 200_001],
    ['insert', { insert: names(200_000, (i) => 'c' + i) }, 200_000],
    ['key', { key: names(200_000, (i) => 'c' + i), set: { n: 'x' } }, 200_001],
  ] as [string, unknown, number][]) {
    const body = proposeBody('public.u', [op]);
    assert.ok(Buffer.byteLength(body) < BODY_LIMIT, 'inside the MCP body limit');
    const r = await post(body);
    const a = answer(r);
    t.diagnostic(`${form}: ${r.ms} ms: ${a.text.slice(0, 120)}`);
    assert.ok(a.isError, `${form}: ${a.text.slice(0, 200)}`);
    assert.equal(a.text, valueLimit(n), `${form}: refused for the count, before any name is looked up`);
    assert.ok(r.ms <= 2000, `${form}: ${r.ms} ms`);
  }
});

// Fails when: the largest change the byte budgets take is still built (0.4.0 before this round: 8 to 14 s each, four at once took serve to 1.19 GB), instead of being refused before any work.
test('PG-P21-08 (P2-1): the largest change the byte budgets take (rows of every column of the 1,600-column table), four at once: each refused within 2 s for the value limit; others answered within 2 s; serve grows by less than 256 MiB', async (t) => {
  const make = (q: number, k: number) => proposeBody('public.w', Array.from({ length: k }, (_, j) => ({ key: { id: String(500 + q * 400 + j + 1) }, set: Object.fromEntries(COLUMNS.map((c) => [c, 'b'])) })));
  let k = 400;
  while (Buffer.byteLength(make(0, k)) > BODY_LIMIT - 1000) k -= 10;
  const bodies = [0, 1, 2, 3].map((q) => make(q, k));
  const p = await whileRunning(bodies.map((b) => () => post(b)));
  t.diagnostic(`${k} rows x ${WIDE + 1} values, ${Buffer.byteLength(bodies[0]!)} bytes each; probes ${JSON.stringify(p.worst)}; took ${p.took.join(', ')} ms; serve ${Math.round(p.rss.start / MiB)} -> ${Math.round(p.rss.peak / MiB)} MiB`);
  await reject(pendingOf(p));
  assertAnswered(p, 2000, `four proposals of ${k} rows x ${WIDE + 1} values`);
  for (const a of p.answers) {
    assert.ok(a.isError, `a change of ${k * (WIDE + 1)} values was taken`);
    if (!/already doing \d+ things/.test(a.text)) assert.equal(a.text, valueLimit(k * (WIDE + 1)));
  }
  for (const ms of p.took) assert.ok(ms <= 2000, `each is refused within 2 s; they took ${p.took.join(', ')} ms`);
  assert.ok(p.rss.peak - p.rss.start < 256 * MiB, `serve grew from ${Math.round(p.rss.start / MiB)} to ${Math.round(p.rss.peak / MiB)} MiB for four refusals`);
});

// ---- (b) the most rows, one column each -----------------------------------------------------------------

test('PG-P21-09 (P2-1, proof b): 200 rows setting one column each on the 1,600-column table: four proposals at once, then four status calls, then four page loads: others answered within 2 s in each phase; serve stays under 1.5 GiB', async (t) => {
  const bodies = [0, 1, 2, 3].map((q) => proposeBody('public.w', Array.from({ length: 200 }, (_, j) => ({ key: { id: String(q * 200 + j + 1) }, set: { [COLUMNS[0]!]: 'd' } }))));
  const proposed = await whileRunning(bodies.map((b) => () => post(b)));
  const ids = pendingOf(proposed);
  try {
    for (const a of proposed.answers.filter((x) => x.isError)) assert.match(a.text, /changes waiting for review would hold|locked|already doing \d+ things/i, `400 values is inside the limit: ${a.text.slice(0, 200)}`);
    assert.ok(ids.length >= 1, 'at least one of the four is taken');
    const statusCalls = await whileRunning([0, 1, 2, 3].map(() => () => post(tool('status', { change_id: ids[0]! }))));
    const pages = await whileRunning(pageLoads(ids[0]!));
    t.diagnostic(`proposals ${JSON.stringify(proposed.worst)}; status ${JSON.stringify(statusCalls.worst)}; pages ${JSON.stringify(pages.worst)} (${pages.took.join(', ')} ms); serve peaks ${[proposed, statusCalls, pages].map((x) => Math.round(x.rss.peak / MiB)).join(', ')} MiB`);
    assertAnswered(proposed, 2000, 'four proposals of 200 rows');
    assertAnswered(statusCalls, 2000, 'four status calls of a change of 200 rows');
    for (const a of statusCalls.answers) assert.match(a.text, /pending/, a.text.slice(0, 200));
    assertReached(pages, 'four loads of the page of a change of 200 rows', (n) => n === 200);
    assertAnswered(pages, 2000, 'four loads of the page of a change of 200 rows');
    for (const x of [proposed, statusCalls, pages]) assert.ok(x.rss.peak < 1536 * MiB, `serve reached ${Math.round(x.rss.peak / MiB)} MiB`);
  } finally {
    await reject(ids);
  }
});

// ---- serve's memory ------------------------------------------------------------------------------------

// Fails when: drawing the page of a change at the limit keeps what it drew (serve grows with each load), or one round takes serve over 1.5 GiB.
test('PG-P21-10 (P2-1): four rounds of four loads of the page of a 20,000-value change: serve ends within 128 MiB of where the first round left it, and never goes over 1.5 GiB', async (t) => {
  const a = answer(await post(twentyThousand(1, 0, 'f')));
  assert.ok(!a.isError, a.text.slice(0, 300));
  const id = JSON.parse(a.text).change_id as string;
  const rounds: Probed[] = [];
  try {
    for (let i = 0; i < 4; i++) rounds.push(await whileRunning(pageLoads(id)));
  } finally {
    await reject([id]);
  }
  t.diagnostic(`serve after each round: ${rounds.map((r) => Math.round(r.rss.after / MiB)).join(', ')} MiB; peaks ${rounds.map((r) => Math.round(r.rss.peak / MiB)).join(', ')} MiB`);
  for (const r of rounds) assertAnswered(r, 2000, 'four loads of the page of a change of 20,000 values');
  assert.ok(rounds[3]!.rss.after - rounds[0]!.rss.after < 128 * MiB, `serve grew from ${Math.round(rounds[0]!.rss.after / MiB)} to ${Math.round(rounds[3]!.rss.after / MiB)} MiB over three more rounds`);
  for (const r of rounds) assert.ok(r.rss.peak < 1536 * MiB, `serve reached ${Math.round(r.rss.peak / MiB)} MiB`);
});

// ---- Addendum 1, A4: the review page's cost, eight loads at once -------------------------------------------
//
// Measured on chopmark-fix8-default (engines/T12/ev/a-fix8.jsonl): a page shows at most 50 rows, so the
// worst page is that of a change of 50 rows or more of the 1,600-column table (13.3 MB; the change of
// 320 rows, the most the image budget took, has a 13.7 MB record). One load alone takes 0.3 to 0.45 s;
// two at once took serve 235 MiB up; eight at once ended all together after 2.4 to 9.7 s, took serve up to
// 510 MiB over where it was, and a health check waited up to 4.95 s. A one-row change of a small table
// has a record of 2 KB; one row of the wide table, 314 KB. Ruled numbers (RULINGS-T12.md, Addendum 1,
// A4): a render is heavy when the change's record is at least 256 KiB; at most two heavy renders run at
// once; eight loads of the worst page keep serve under 1.5 GiB. The growth bound for the eight loads
// was 384 MiB, the cost of two renders as then measured, with no margin; Addendum 9 replaced it.
//
// Addendum 9 of the P2 rulings: the growth bound is two heavy renders and a quarter. One heavy render
// of the worst page, measured on chopmark-fix13-default, PostgreSQL 16 (engines/T14/logs/
// measure-fresh.jsonl): each load alone on a fresh serve, five times for each way to the page (the
// change's page, the Inbox, History), took serve's resident memory to a peak of 469 MiB every time.
// From a serve that holds nothing of the change (the change decided, serve at 154 MiB) that is 314 to
// 315 MiB of growth; with the change pending, a fresh serve is already at 379 MiB and grows 90 to 91
// MiB. The largest, 315 MiB, is one render; 2.25 x 315 = 709 MiB. For comparison, on the same fresh
// serves: two loads at once grew serve 580 to 599 MiB from 154, and eight loads in turns 623 to 625 MiB
// from 154 and 355 to 396 MiB from 379. So the old bound, 384 MiB, was under what eight loads in
// turns cost from a serve that holds nothing; inside a test serve already holds some of it (the
// eight loads grew it 41 to 389 MiB in the builders' runs, engines/B10 and B11), and how much it
// holds varies.
// What the bound still catches: renders not taking turns hold more working sets at once (fix9, the
// Inbox outside the turn: serve went from 512 to 1,670 MiB, 1,158 MiB, which is 449 MiB over this
// bound, and over the 1.5 GiB ceiling). It does not catch every such case alone: fix8's PG-PA4-01 red
// run grew serve 620 MiB, under 709. What proves the turns is the check that the eight answers do not
// all come together (the first before half the time of the last); the memory bound and the ceiling
// stand beside it, and the failure message says by how much the bound was passed.
const ONE_HEAVY_RENDER_MIB = 315;
const EIGHT_LOADS_GROWTH_MIB = Math.round(2.25 * ONE_HEAVY_RENDER_MIB);

/** The growth bound for eight loads, checked with words that say by how much it was passed. */
function assertGrowth(what: string, start: number, peak: number): void {
  const grew = Math.round((peak - start) / MiB);
  assert.ok(
    peak - start <= EIGHT_LOADS_GROWTH_MIB * MiB,
    `${what}serve grew from ${Math.round(start / MiB)} to ${Math.round(peak / MiB)} MiB, ${grew} MiB: ${grew - EIGHT_LOADS_GROWTH_MIB} MiB over the bound of ${EIGHT_LOADS_GROWTH_MIB} MiB (two heavy renders of ${ONE_HEAVY_RENDER_MIB} MiB and a quarter)`,
  );
}

// Fails when: several loads of the worst page render at once (0.4.0 before this round: all eight together), take serve more than two heavy renders and a quarter up (709 MiB) or over 1.5 GiB, or keep a light page waiting more than 2 s.
test('PG-PA4-01 (A4): eight loads of the worst page at once are all answered, in turns of at most two, serve grows by at most two heavy renders and a quarter (709 MiB) and stays under 1.5 GiB, and a light page asked for meanwhile is answered within 2 s', async (t) => {
  const worst = answer(await post(proposeBody('public.w', Array.from({ length: 320 }, (_, j) => ({ key: { id: String(j + 1) }, set: { [COLUMNS[0]!]: 'g' } })))));
  assert.ok(!worst.isError, worst.text.slice(0, 200));
  const light = answer(await post(proposeBody('public.u', [{ key: { k: '2' }, set: { n: 'light' } }])));
  assert.ok(!light.isError, light.text.slice(0, 200));
  const worstId = JSON.parse(worst.text).change_id as string;
  const lightId = JSON.parse(light.text).change_id as string;
  try {
    const alone = Date.now();
    assert.equal((await s.browser.get(s.browser.path(`/changes/${worstId}`))).status, 200);
    const oneLoad = Date.now() - alone;
    const start = serveRss();
    let peak = start;
    let done = 0;
    const t0 = Date.now();
    const ends: number[] = [];
    const loads = Array.from({ length: 8 }, () =>
      s.browser.get(s.browser.path(`/changes/${worstId}`)).then((r) => {
        ends.push(Date.now() - t0);
        done++;
        return r.status;
      }),
    );
    const lightWaits: number[] = [];
    while (done < 8 && Date.now() - t0 < 240_000) {
      peak = Math.max(peak, serveRss());
      const l0 = Date.now();
      const [page, health] = await Promise.all([s.browser.get(s.browser.path(`/changes/${lightId}`)), s.browser.get(s.browser.path('/health'))]);
      lightWaits.push(Date.now() - l0);
      assert.equal(page.status, 200);
      assert.equal(health.status, 200);
      peak = Math.max(peak, serveRss());
      await sleep(100);
    }
    const statuses = await Promise.all(loads);
    peak = Math.max(peak, serveRss());
    ends.sort((a, b) => a - b);
    t.diagnostic(`one load alone ${oneLoad} ms; the eight ended at ${ends.join(', ')} ms; light page and health at most ${Math.max(...lightWaits)} ms; serve ${Math.round(start / MiB)} -> ${Math.round(peak / MiB)} MiB`);
    assert.deepEqual(statuses, [200, 200, 200, 200, 200, 200, 200, 200], 'every load is answered, with no error to the person');
    assert.ok(Math.max(...lightWaits) <= 2000, `a light page waited ${Math.max(...lightWaits)} ms`);
    assert.ok(ends[0]! <= 0.5 * ends[7]!, `the renders did not take turns: the first answer came at ${ends[0]} ms and the last at ${ends[7]} ms`);
    assertGrowth('', start, peak);
    assert.ok(peak < 1536 * MiB, `serve reached ${Math.round(peak / MiB)} MiB`);
  } finally {
    await reject([worstId, lightId]);
  }
});

// ---- Addendum 4, E5 (audit P2A-5): the Inbox and History take the same turn when what they draw is heavy ----

/** Eight loads of `path` at once, with the light probes and serve's memory, as PG-PA4-01 measures them. */
async function eightLoads(path: string, lightId: string) {
  const start = serveRss();
  let peak = start;
  let done = 0;
  const t0 = Date.now();
  const ends: number[] = [];
  const loads = Array.from({ length: 8 }, () =>
    s.browser.get(s.browser.path(path)).then((r) => {
      ends.push(Date.now() - t0);
      done++;
      return r.status;
    }),
  );
  const lightWaits: number[] = [];
  while (done < 8 && Date.now() - t0 < 240_000) {
    peak = Math.max(peak, serveRss());
    const l0 = Date.now();
    await Promise.all([s.browser.get(s.browser.path(`/changes/${lightId}`)), s.browser.get(s.browser.path('/health'))]);
    lightWaits.push(Date.now() - l0);
    peak = Math.max(peak, serveRss());
    await sleep(100);
  }
  const statuses = await Promise.all(loads);
  ends.sort((a, b) => a - b);
  return { statuses, ends, start, peak: Math.max(peak, serveRss()), light: Math.max(0, ...lightWaits) };
}

// Fails when: the Inbox or History draws the worst change's whole page outside the heavy-render turn (0.4.0 of fix9: only /changes/<id> takes it).
test('PG-PA4-02 (E5): eight loads of the Inbox, and then of History, while the worst change is the one they draw: in turns, serve grows by at most two heavy renders and a quarter (709 MiB) and stays under 1.5 GiB, a light page within 2 s', async (t) => {
  const worst = answer(await post(proposeBody('public.w', Array.from({ length: 320 }, (_, j) => ({ key: { id: String(j + 1) }, set: { [COLUMNS[0]!]: 'h' } })))));
  assert.ok(!worst.isError, worst.text.slice(0, 200));
  const worstId = JSON.parse(worst.text).change_id as string;
  // The light change is decided first, so the worst one is the newest in both lists.
  const light = answer(await post(proposeBody('public.u', [{ key: { k: '2' }, set: { n: 'light again' } }])));
  const lightId = JSON.parse(light.text).change_id as string;
  await reject([lightId]);
  const inbox = await eightLoads('/', lightId);
  await reject([worstId]);
  const history = await eightLoads('/history', lightId);
  for (const [what, r] of [['the Inbox', inbox], ['History', history]] as const) {
    t.diagnostic(`${what}: ended at ${r.ends.join(', ')} ms; light at most ${r.light} ms; serve ${Math.round(r.start / MiB)} -> ${Math.round(r.peak / MiB)} MiB`);
    assert.deepEqual(r.statuses, [200, 200, 200, 200, 200, 200, 200, 200], `${what}: every load is answered`);
    assert.ok(r.light <= 2000, `${what}: a light page waited ${r.light} ms`);
    assert.ok(r.ends[0]! <= 0.5 * r.ends[7]!, `${what}: the renders did not take turns: the first answer came at ${r.ends[0]} ms and the last at ${r.ends[7]} ms`);
    assertGrowth(`${what}: `, r.start, r.peak);
    assert.ok(r.peak < 1536 * MiB, `${what}: serve reached ${Math.round(r.peak / MiB)} MiB`);
  }
});
