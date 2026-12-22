// Addendum 2 of the rulings on the page states (X1 to X4, 20 December 2026), with Addendum 4 (Y1,
// Y2), on Postgres: who says that deciding is off, and what a decision posted then is told. Written
// by the test author before the build. The cases on the states themselves are in
// page-states.test.ts; these have a file of their own so that each file stays well inside the
// runner's time for one file (Y2).
//
//   PG-X1-01  the reader role ends its own sessions, the health check's among them, again and
//             again: deciding stays on, the form shows, an approval is applied; the session named
//             "chopmark health" runs as the writer
//   PG-X1-02  the reader cannot log in, the writer can: deciding stays on; the health answer has a
//             field of its own that says the reader cannot log in; the bar says so and that the
//             person can still decide, not that the database is not reachable; an approval applies
//   PG-X1-03  the writer cannot log in, the reader can: deciding is off; the form does not show; an
//             approval posted anyway is answered "nothing was decided" and waits; it applies once
//             the writer can log in again
//   PG-X1-04  no page asked for the health since the database went away: an approval posted then
//             is answered "nothing was decided", with no attempt, and applies once it is back
//   PG-X3-01  while deciding is off, a decision posted for an applied or a rejected change gets
//             the answer it gets while deciding is on, which says what happened to it
//   PG-X4-01  not reachable: on the "nothing was decided" page, "Try now" leads to the change's
//             own page with a GET, and the banner and the bars name one state
//   PG-X4-02  refused: on the "nothing was decided" page the banner and the bars name one state
//
// Rulings of the owner's decisions (21 December 2026, R1-rulings-owner-decisions.md), added here
// because page-states.test.ts is near the 120 seconds a file may take:
//
//   PG-R5-01  the reading role cannot log in: the Database page's banner says to find out what
//             changed for that role, then to stop serve and run `npx chopmark init --replace`,
//             which gives both roles new passwords; the table list says the tables cannot be read
//             until the reading role can log in, and not to reload; the sidebar label names the
//             reading role
//   PG-R6-01  refused: the Database page's banner says what happened, then to find out why if the
//             person did not change the database, then to stop serve and start it again; the
//             Server fact names the server as the normal page does; the problem is said at most
//             twice at the top of the page; the decision bar's sentence is at most 100 characters
//             (one line at 1440)
//
// Addendum 11 of the owner's decisions (four reviews of the new screens, 22 December 2026), ruling
// R52 (accessibility), written by the test author before the build:
//
//   PG-R52-01 not reachable: the "nothing was decided" banner carries a data-say (the words the page
//             script speaks on load) that starts "Nothing was decided." and holds "Nothing was written"
//   PG-R52-02 the reading role cannot log in: the banner's command block is
//             <pre role="region" aria-label="The command for this setup" tabindex="0">, and holds the
//             command
//
// R2 (Reject works while deciding is off) changed PG-X1-03: its off bar has Approve greyed and
// Reject live. R6 ("Nothing was decided" also says that nothing was written) is added to PG-X4-01
// and PG-X4-02.
//
// The health answer (Y1): "reachable" is about the writer, and false means deciding is off
// because the writer cannot log in; a "refused" text means deciding is off because serve refuses
// the writer's sessions. The reader's state is a field of its own, whose name these cases do not
// fix (any key that holds "read").
//
// How the states are made: serve reaches Postgres through a gate (a TCP listener of this file)
// and the version proxy (helpers/version-proxy.ts), as page-states.test.ts does. Refused: the
// proxy names another major version at login. Not reachable: the gate stops listening. A role
// that cannot log in: the cluster's owner takes its LOGIN away (ALTER ROLE) and gives it back.
// The reader ends its own sessions in a loop in the database, logged in with the password of
// Chopmark's configuration. serve checks the database at most once every 5 s.

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { Browser, connectAgent, runCli, sleep, startServer, waitFor, type Agent, type HttpResponse, type RunningServer } from './helpers/chopmark.ts';
import { PG_MAJOR, createAppDatabase, freePort, startCluster, type Cluster } from './helpers/cluster.ts';
import * as P from './helpers/page-states.ts';
import { PASSPHRASE, changeFiles, unwrapped } from './helpers/scenario.ts';
import { VersionProxy } from './helpers/version-proxy.ts';

const SCHEMA = `
CREATE TABLE customers (id integer PRIMARY KEY, plan text, note text);
INSERT INTO customers SELECT g, 'free', 'note ' || g FROM generate_series(1, 20) g;
`;

/** A login version of another major version than the server's (as PG-F1-01). */
const STALE = PG_MAJOR === 14 ? '15.8' : '14.12';
/** The most text the bar across the app may hold (as in page-states.test.ts). */
const BAR_MAX = 160;
/** serve checks the database at most this often (design section 26.12; HEALTH_EVERY in the code). */
const HEALTH_EVERY_MS = 5000;

/** Says that serve must be started again: "restart", "stop ... start", or "start(ed) ... again". */
const saysStartAgain = (text: string) => /\brestart/i.test(text) || /\bstop\b[^.]*\bstart\b/i.test(text) || /\bstart(?:ed|ing)?\b[^.]*\bagain\b/i.test(text);
/** Where a text says that nothing was decided, or -1. */
const notDecidedAt = (text: string) => text.search(/\bnothing\b[^.]{0,30}\bdecided\b|\bnot\b[^.]{0,30}\bdecided\b/i);
/** The words around that place (300 characters each way): where the answer says why. */
const around = (text: string, at: number) => text.slice(Math.max(0, at - 300), at + 300);
const downReason = (text: string) => /not reachable/i.test(text);

/**
 * A TCP gate in front of the version proxy. Open, it passes every connection on. Shut, nothing
 * listens on its port, so a connection is refused, as by a database server that is down.
 */
class Gate {
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();
  port = 0;
  private readonly target: () => number;

  constructor(target: () => number) {
    this.target = target;
  }

  async open(): Promise<void> {
    if (this.server) return;
    const server = createServer((client) => {
      const upstream = connect(this.target(), '127.0.0.1');
      for (const [a, b] of [[client, upstream], [upstream, client]] as const) {
        this.sockets.add(a);
        a.on('error', () => {});
        a.on('close', () => {
          this.sockets.delete(a);
          b.destroy();
        });
        a.pipe(b);
      }
    });
    await new Promise<void>((resolveListen, reject) => {
      server.once('error', reject);
      server.listen(this.port, '127.0.0.1', () => resolveListen());
    });
    this.port = (server.address() as AddressInfo).port;
    this.server = server;
  }

  async shut(): Promise<void> {
    const server = this.server;
    this.server = null;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    if (server) await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
}

let cluster: Cluster;
let su: pg.Client;
let proxy: VersionProxy;
let gate: Gate;
let dataDir: string;
let client: string;
let port: number;
let server: RunningServer;
let browser: Browser;
let agent: Agent | undefined;

before(async () => {
  cluster = await startCluster();
  const appUrl = await createAppDatabase(cluster, 'app', SCHEMA);
  su = await cluster.connect('app');
  proxy = new VersionProxy(cluster.port);
  await proxy.start();
  gate = new Gate(() => proxy.port);
  gate.port = await freePort();
  await gate.open();
  const project = join(cluster.dir, 'project');
  mkdirSync(project);
  dataDir = join(project, 'decide');
  client = join(project, 'decide.mcp.json');
  port = await freePort();
  const init = await runCli(
    ['init', '--dir', dataDir, '--role-prefix', 'decide', '--tables', 'public.customers', '--port', String(port), '--approver', 'test reviewer', '--client', 'claude', '--client-config', client, '--apply'],
    { cwd: project, env: { CHOPMARK_DATABASE_URL: appUrl.replace(`:${cluster.port}/`, `:${gate.port}/`), CHOPMARK_PASSPHRASE: PASSPHRASE } },
  );
  assert.equal(init.code, 0, unwrapped(init.stdout + init.stderr));
  server = await startServer({ cwd: project, dir: dataDir, port });
  browser = await Browser.unlocked(port, PASSPHRASE);
});

after(async () => {
  await agent?.close().catch(() => {});
  await server?.stop().catch(() => {});
  await gate?.shut().catch(() => {});
  await proxy?.stop().catch(() => {});
  await su?.end().catch(() => {});
  cluster?.stop();
});

// ---- the states and the person ------------------------------------------------------------------

type State = 'normal' | 'refused' | 'down';
type HealthAnswer = Record<string, unknown> & { reachable?: boolean; refused?: unknown };

async function health(): Promise<HealthAnswer> {
  const r = await browser.get(browser.path('/health'));
  assert.equal(r.status, 200, r.text.slice(0, 200));
  return JSON.parse(r.text);
}

/** Whether a health answer says that deciding is off (Y1): "reachable" is false, or it holds a "refused" text. */
const saysOff = (h: HealthAnswer) => h.reachable === false || typeof h.refused === 'string';

/** Waits until serve's health answer says the state. */
async function reach(state: State): Promise<void> {
  await waitFor(
    `serve's health answer to say ${state}`,
    async () => {
      const h = await health();
      if (state === 'normal') return h.reachable === true;
      if (state === 'refused') return h.reachable === false && typeof h.refused === 'string';
      return h.reachable === false && typeof h.refused !== 'string';
    },
    30_000,
    500,
  );
}

async function enter(state: State): Promise<void> {
  if (state === 'down') {
    proxy.set({});
    await gate.shut();
  } else {
    await gate.open();
    proxy.set(state === 'refused' ? { login: STALE } : {});
  }
  await reach(state);
}

/** Runs `body` in a state and goes back to normal after it, whatever happens. */
async function inState(state: State, body: () => Promise<void>): Promise<void> {
  await enter(state);
  try {
    await body();
  } finally {
    await enter('normal');
  }
}

/** A health answer from a check made after this call: it waits until a new check is due, then asks. */
async function freshHealth(): Promise<HealthAnswer> {
  await sleep(HEALTH_EVERY_MS + 500);
  return health();
}

/** Asks for the health every 250 ms for `ms`; the answers. */
async function pollHealth(ms: number): Promise<HealthAnswer[]> {
  const answers: HealthAnswer[] = [];
  for (const until = Date.now() + ms; Date.now() < until; ) {
    await sleep(250);
    answers.push(await health());
  }
  return answers;
}

async function page(path: string): Promise<string> {
  const r = await browser.get(browser.path(path));
  assert.equal(r.status, 200, `${path}: ${r.status} ${r.text.slice(0, 200)}`);
  return r.text;
}

async function propose(id: number, plan: string): Promise<string> {
  if (!agent) {
    const token = JSON.parse(readFileSync(client, 'utf8')).mcpServers.chopmark.headers.Authorization.replace(/^Bearer /, '');
    agent = await connectAgent(server.base, token);
  }
  return (await agent.call('propose', { table: 'public.customers', reason: `Move customer ${id} to ${plan}.`, operations: [{ key: { id: String(id) }, set: { plan } }] })).change_id;
}

/** A pending change's approval form, opened while deciding is on. */
async function approvalForm(id: string): Promise<{ csrf: string; digest: string }> {
  const form = await browser.open(id, '?decide=approve');
  assert.ok(form.digest, `the approval form of ${id}, opened while deciding was on`);
  return { csrf: form.csrf, digest: form.digest };
}

/** Posts an approval with a form opened earlier. */
function approve(id: string, form: { csrf: string; digest: string }): Promise<HttpResponse> {
  return browser.post(browser.path(`/changes/${id}/approve`), { csrf: form.csrf, digest: form.digest, passphrase: PASSPHRASE });
}

/** What a person reads after posting a form: the answer, and the page it leads to when it is a redirect. */
async function answerTo(r: HttpResponse, path: string): Promise<string> {
  const location = r.headers.location;
  if (r.status >= 300 && r.status < 400 && location) {
    const to = new URL(String(location), `http://localhost:${port}${path}`);
    const next = await browser.get(to.pathname + to.search);
    return `${P.text(r.text)} ${P.text(next.text)}`;
  }
  return P.text(r.text);
}

/** The change's record as serve keeps it. */
function recordOf(id: string): any {
  const record = changeFiles(dataDir).find((c) => c.id === id);
  assert.ok(record, `the record of ${id}`);
  return record;
}

/** Problems with a change that must still be waiting, untouched: no decision, no attempt (a pending record holds null). */
function stillWaiting(id: string, what: string): string[] {
  const r = recordOf(id);
  const problems: string[] = [];
  if (r.status !== 'pending') problems.push(`${what}: the change is ${r.status}, not pending: ${r.statusReason ?? ''}`);
  if (r.authorisation !== undefined && r.authorisation !== null) problems.push(`${what}: the record holds an approval`);
  if (r.attempt !== undefined && r.attempt !== null) problems.push(`${what}: the record holds an attempt`);
  if (r.personMessage !== undefined && r.personMessage !== null) problems.push(`${what}: the record kept the message of the rejection`);
  const decided = (r.history ?? []).filter((h: { status: string }) => ['approved', 'applied', 'not applied', 'rejected', 'unknown', 'stale'].includes(h.status));
  if (decided.length > 0) problems.push(`${what}: its history holds ${JSON.stringify(decided)}`);
  return problems;
}

/** Problems with a change that must now be applied, its row written. */
async function appliedProblems(id: string, row: number, when: string): Promise<string[]> {
  const problems: string[] = [];
  const record = recordOf(id);
  if (record.status !== 'applied') problems.push(`${when}: the change's status is "${record.status}", not "applied": ${record.statusReason ?? ''}`);
  if ((await planOf(row)) !== 'pro') problems.push(`${when}: the row was not written`);
  return problems;
}

async function planOf(id: number): Promise<string> {
  return (await su.query('SELECT plan FROM customers WHERE id = $1', [id])).rows[0].plan;
}

/** The decision bar's text, for a message. */
const barText = (html: string) => JSON.stringify(P.text(P.byClass(html, 'decide', 'div')[0] ?? '').slice(0, 300));

/** Whether a change's page shows the passphrase form of an approval. */
const approveForm = (html: string) => /type="password"/.test(html) && /<form\b[^>]*\saction="[^"]*\/approve"/.test(html);

/** Problems with a pending change's page asked with ?decide=approve while deciding is off: the off bar, not the form. */
function offBarProblems(html: string): string[] {
  const problems: string[] = [];
  if (/type="password"/.test(html)) problems.push('?decide=approve: the page holds a passphrase field');
  if (/<form\b[^>]*\saction="[^"]*\/(?:approve|reject)"/.test(html)) problems.push('?decide=approve: the page holds a decision form');
  const bar = P.byClass(html, 'decide')[0];
  if (!bar) return [...problems, '?decide=approve: the page has no decision bar'];
  const named = [...bar.matchAll(/<button\b[^>]*\baria-disabled="true"[^>]*>/g)].map((m) => P.text(P.outer(bar, m.index!)));
  // Ruling R2 (21 December 2026) changed what stood here (Reject greyed beside Approve): Reject
  // works while deciding is off; only Approve waits.
  if (!named.some((t) => /^Approve/.test(t))) problems.push(`?decide=approve: the bar has no greyed Approve: ${JSON.stringify(named)}`);
  if (named.some((t) => /^Reject/.test(t))) problems.push(`?decide=approve: Reject is greyed; it works while deciding is off (R2): ${JSON.stringify(named)}`);
  const live = [...bar.matchAll(/<(a|button)\b[^>]*>/g)].map((m) => P.outer(bar, m.index!)).filter((el) => /^Reject\b/.test(P.text(el)) && P.attrsOfElement(el)['aria-disabled'] !== 'true' && !('disabled' in P.attrsOfElement(el)));
  if (live.length === 0) problems.push('?decide=approve: the bar has no live Reject (R2)');
  return problems;
}

// ---- the roles ----------------------------------------------------------------------------------

interface Login {
  name: string;
  password: string;
}

/** Chopmark's two roles and their passwords, as its configuration holds them. */
function logins(): { reader: Login; writer: Login } {
  const config = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8'));
  const login = (url: string): Login => {
    const u = new URL(url);
    return { name: decodeURIComponent(u.username), password: decodeURIComponent(u.password) };
  };
  return { reader: login(config.readerUrl), writer: login(config.writerUrl) };
}

/** Takes a role's LOGIN away, or gives it back, as the cluster's owner. */
async function canLogIn(role: Login, can: boolean): Promise<void> {
  await su.query(`ALTER ROLE ${su.escapeIdentifier(role.name)} ${can ? 'LOGIN' : 'NOLOGIN'}`);
}

/**
 * The roles of the sessions named "chopmark health" (the writer's check keeps that name, Y1), as
 * the cluster's owner sees them in pg_stat_activity for `ms`. A check's session lasts a few
 * milliseconds, so a loop in the database looks again and again. The caller makes a check run.
 */
async function watchHealthSessions(ms: number): Promise<string[]> {
  const owner = await cluster.connect('app');
  try {
    await owner.query(`DO $$
DECLARE
  deadline timestamptz := clock_timestamp() + make_interval(secs => ${ms / 1000});
  seen text := '';
  r record;
BEGIN
  LOOP
    PERFORM pg_catalog.pg_stat_clear_snapshot();
    FOR r IN SELECT DISTINCT usename::text AS u FROM pg_catalog.pg_stat_activity WHERE application_name = 'chopmark health' AND usename IS NOT NULL LOOP
      IF position('|' || r.u || '|' IN seen) = 0 THEN
        seen := seen || '|' || r.u || '|';
      END IF;
    END LOOP;
    EXIT WHEN clock_timestamp() > deadline;
  END LOOP;
  PERFORM pg_catalog.set_config('chopmark_test.seen', seen, false);
END $$`);
    const r = await owner.query("SELECT pg_catalog.current_setting('chopmark_test.seen', true) AS seen");
    return [...new Set(String(r.rows[0]?.seen ?? '').split('|').filter(Boolean))];
  } finally {
    await owner.end().catch(() => {});
  }
}

/**
 * As the reader role, on a session of its own: ends every other session of the reader, whatever
 * its name, again and again, for `ms`, as anything that holds the reader's login can. What
 * Postgres answered: how often pg_terminate_backend said yes, how many sessions that was, and how
 * many of them were named "chopmark health".
 */
async function endReaderSessions(reader: Login, ms: number): Promise<{ yes: number; sessions: number; health: number }> {
  const c = await cluster.connect('app', reader.name, reader.password);
  c.on('error', () => {});
  try {
    await c.query(`DO $$
DECLARE
  deadline timestamptz := clock_timestamp() + make_interval(secs => ${ms / 1000});
  yes integer := 0;
  pids integer[] := '{}';
  health integer := 0;
  r record;
BEGIN
  LOOP
    PERFORM pg_catalog.pg_stat_clear_snapshot();
    FOR r IN SELECT pid, application_name FROM pg_catalog.pg_stat_activity WHERE usename = current_user AND pid <> pg_catalog.pg_backend_pid() LOOP
      IF pg_catalog.pg_terminate_backend(r.pid) THEN
        yes := yes + 1;
        IF NOT r.pid = ANY (pids) THEN
          pids := pids || r.pid;
          IF r.application_name = 'chopmark health' THEN
            health := health + 1;
          END IF;
        END IF;
      END IF;
    END LOOP;
    EXIT WHEN clock_timestamp() > deadline;
  END LOOP;
  PERFORM pg_catalog.set_config('chopmark_test.ended', yes || ' ' || cardinality(pids) || ' ' || health, false);
END $$`);
    const r = await c.query("SELECT pg_catalog.current_setting('chopmark_test.ended') AS v");
    const [yes, sessions, health] = String(r.rows[0].v).split(' ').map(Number);
    return { yes: yes!, sessions: sessions!, health: health! };
  } finally {
    await c.end().catch(() => {});
  }
}

/** The health answer's fields about the reader (Y1: a field of its own, any key that holds "read"). */
const readerFields = (h: HealthAnswer) => Object.entries(h).filter(([key]) => /read/i.test(key));
/** Whether a reader field says that the reader cannot log in: false, a text, or an object that holds false or a text. */
const saysReaderDown = (v: unknown): boolean =>
  v === false || (typeof v === 'string' && v.trim() !== '') || (typeof v === 'object' && v !== null && Object.values(v).some((x) => x === false || (typeof x === 'string' && x.trim() !== '')));

/** Says that Chopmark's reading role cannot log in. */
const saysReaderCannotLogIn = (text: string) => /\bread(?:ing|er|s)?\b/i.test(text) && /\blog\s*in\b|\blogin\b/i.test(text);
/** Says that the person can still decide, and not that deciding waits. */
const saysCanDecide = (text: string) => /\bcan\b[^.;]*\b(?:decide|approve)\b/i.test(text) && !/\b(?:approving|deciding)\b[^.;]*\bwait/i.test(text);

// ---- the "nothing was decided" page ----------------------------------------------------------------

/** The states a text names: not reachable, serve must be started again, the reading role cannot log in. */
function stateWords(text: string): string {
  const kinds: string[] = [];
  if (/not reachable/i.test(text)) kinds.push('not reachable');
  if (/\bserve\b/i.test(text) && saysStartAgain(text)) kinds.push('serve must be started again');
  if (saysReaderCannotLogIn(text)) kinds.push('the reading role cannot log in');
  return kinds.join(' and ') || 'no state';
}

/** Problems with a "nothing was decided" page: its banner, the bar across the app and the decision bar must name one state, `expected`. */
function sameStateProblems(html: string, expected: string): string[] {
  const banner = P.byClass(html, 'banner').find((b) => notDecidedAt(P.text(b)) >= 0);
  if (!banner) return ['no banner says that nothing was decided'];
  const sysbar = P.byId(html, 'sysbar');
  const said = [
    ['the banner', P.text(banner)],
    ['the bar across the app', sysbar && !('hidden' in P.attrsOfElement(sysbar)) ? P.text(sysbar) : ''],
    ['the decision bar', P.text(P.byClass(html, 'decide', 'div')[0] ?? '')],
  ].map(([where, words]) => [where!, stateWords(words!)] as const);
  const wrong = said.filter(([, state]) => state !== expected);
  return wrong.length === 0 ? [] : [`the banner and the bars do not all name "${expected}": ${said.map(([where, state]) => `${where}: ${state}`).join('; ')}`];
}

/** Problems with the "Try now" controls of a page answered at `path`: each must lead to the change's own page, which a GET opens. */
async function tryNowProblems(html: string, path: string, id: string): Promise<string[]> {
  const problems: string[] = [];
  const own = browser.path(`/changes/${id}`);
  for (const m of html.matchAll(/<a\b[^>]*\bdata-act="try-now"[^>]*>/g)) {
    const href = P.attrsOfElement(m[0]).href;
    if (!href) {
      problems.push(`"Try now" has an empty address (href="${href ?? ''}"), so it leads back to ${path}, which a GET cannot open`);
      continue;
    }
    const to = new URL(href, `http://localhost:${port}${path}`);
    if (to.pathname !== own) problems.push(`"Try now" leads to ${to.pathname}, not to the change's own page ${own}`);
    const got = await browser.get(to.pathname + to.search);
    if (got.status !== 200) problems.push(`"Try now" leads to an address that answers a GET with ${got.status}`);
  }
  return problems;
}

/** Problems with a "nothing was decided" page whose banner does not also say that nothing was written (ruling R6). */
function nothingWrittenProblems(html: string): string[] {
  const banner = P.byClass(html, 'banner').find((b) => notDecidedAt(P.text(b)) >= 0);
  if (!banner) return ['no banner says that nothing was decided'];
  return /\b(?:nothing|not)\b[^.]{0,40}\bwritten\b/i.test(P.text(banner)) ? [] : [`the "nothing was decided" banner does not say that nothing was written (R6): ${JSON.stringify(P.text(banner))}`];
}

/** What an answer says happened to a decided change: its "decided elsewhere" banner (or else its banners) and the decision bar's bold lead, with numbers left out. */
function outcomeWords(html: string): string {
  const banners = P.byClass(html, 'banner');
  const elsewhere = banners.filter((b) => 'data-elsewhere' in P.attrsOfElement(b));
  const lead = /<(b|strong)\b[^>]*>([\s\S]*?)<\/\1>/.exec(P.byClass(html, 'decide', 'div')[0] ?? '')?.[2] ?? '';
  return [...(elsewhere.length > 0 ? elsewhere : banners).map((b) => P.text(b)), P.text(lead)].join(' | ').replace(/\d+/g, '#');
}

// ---- X1: deciding is off for the writer, and for nothing else ---------------------------------------

test('PG-X1-01 (X1, Y1): the reader role ends its own sessions, the health check\'s among them, again and again: deciding stays on, the page shows the passphrase form and an approval is applied; the session named "chopmark health" runs as the writer', async (t) => {
  const id = await propose(1, 'pro');
  const form = await approvalForm(id);
  const { reader, writer } = logins();
  const problems: string[] = [];
  // For 8 s the reader ends its own sessions in a loop. Meanwhile the cluster's owner notes whose
  // sessions are named "chopmark health", and the page asks for the health for 6 s, so that at
  // least one check runs (there is one every 5 s at most).
  const watching = watchHealthSessions(6500);
  const ending = endReaderSessions(reader, 8000);
  watching.catch(() => {});
  ending.catch(() => {});
  const answers = await pollHealth(6000);
  const off = answers.filter(saysOff);
  if (off.length > 0) problems.push(`${off.length} of ${answers.length} health answers said deciding is off while the reader ended its sessions: ${JSON.stringify(off[0])}`);
  const opened = await browser.open(id, '?decide=approve');
  if (!approveForm(opened.html)) problems.push(`?decide=approve shows no passphrase form while the reader ended its sessions: ${barText(opened.html)}`);
  const r = await approve(id, form);
  if (r.status !== 303) problems.push(`the approval was answered ${r.status}: ${JSON.stringify(P.text(r.text).slice(0, 400))}`);
  try {
    const seen = await watching;
    t.diagnostic(`sessions named "chopmark health" ran as: ${seen.join(', ') || 'none seen'}`);
    if (!seen.includes(writer.name)) problems.push(`the session named "chopmark health" runs as ${seen.join(' and ') || '(none seen)'}, not as the writer ${writer.name}`);
  } catch (error) {
    problems.push(`the cluster's owner could not watch the sessions: ${(error as Error).message}`);
  }
  try {
    const ended = await ending;
    t.diagnostic(`as the reader, pg_terminate_backend said yes ${ended.yes} times, to ${ended.sessions} sessions of the reader, ${ended.health} of them named "chopmark health"`);
  } catch (error) {
    problems.push(`Postgres refused the reader's loop: ${(error as Error).message}`);
  }
  await reach('normal');
  problems.push(...(await appliedProblems(id, 1, 'after the approval')));
  assert.deepEqual(problems, []);
});

test('PG-X1-02 (X1, X2, Y1): the reader cannot log in while the writer can: deciding stays on; the health answer has a field of its own that says the reader cannot log in; the bar says so and that the person can still decide, not that the database is not reachable; an approval is applied', async () => {
  const id = await propose(2, 'pro');
  const form = await approvalForm(id);
  const { reader } = logins();
  const problems: string[] = [];
  const before = await health();
  if (readerFields(before).some(([, v]) => saysReaderDown(v))) problems.push(`while the reader can log in, the health answer says it cannot: ${JSON.stringify(before)}`);
  await canLogIn(reader, false);
  try {
    const h = await freshHealth();
    if (saysOff(h)) problems.push(`the health answer says deciding is off: ${JSON.stringify(h)}`);
    const fields = readerFields(h);
    if (fields.length === 0) problems.push(`the health answer has no field about the reader (no key that holds "read"): ${JSON.stringify(h)}`);
    else if (!fields.some(([, v]) => saysReaderDown(v))) problems.push(`the health answer's field about the reader does not say it cannot log in: ${JSON.stringify(Object.fromEntries(fields))}`);
    for (const [where, path] of [['the Inbox', '/'], ['the pending change', `/changes/${id}`]] as const) {
      const bar = P.byId(await page(path), 'sysbar');
      if (!bar || 'hidden' in P.attrsOfElement(bar)) {
        problems.push(`${where}: no bar across the app says that the reading role cannot log in`);
        continue;
      }
      const words = P.text(bar);
      if (words.length > BAR_MAX) problems.push(`${where}: the bar holds ${words.length} characters of text, more than ${BAR_MAX}: ${JSON.stringify(words)}`);
      if (/not reachable/i.test(words)) problems.push(`${where}: the bar says the database is not reachable: ${JSON.stringify(words)}`);
      if (!saysReaderCannotLogIn(words)) problems.push(`${where}: the bar does not say that the reading role cannot log in: ${JSON.stringify(words)}`);
      if (!saysCanDecide(words)) problems.push(`${where}: the bar does not say that the person can still decide: ${JSON.stringify(words)}`);
      if (!/\bagent\b/i.test(words)) problems.push(`${where}: the bar does not say that the agent cannot read or propose until then: ${JSON.stringify(words)}`);
    }
    const opened = await browser.open(id, '?decide=approve');
    if (!approveForm(opened.html)) problems.push(`?decide=approve shows no passphrase form: ${barText(opened.html)}`);
    const r = await approve(id, form);
    if (r.status !== 303) problems.push(`the approval was answered ${r.status}: ${JSON.stringify(P.text(r.text).slice(0, 400))}`);
    problems.push(...(await appliedProblems(id, 2, 'while the reader could not log in')));
  } finally {
    await canLogIn(reader, true);
  }
  await reach('normal');
  assert.deepEqual(problems, []);
});

test('PG-X1-03 (X1, Y1, R2): the writer cannot log in while the reader can: deciding is off ("reachable" is false), the approval form does not show (Approve greyed, Reject live), an approval posted anyway is answered "nothing was decided" and the change stays pending; once the writer can log in again, the approval applies', async () => {
  const id = await propose(3, 'pro');
  const form = await approvalForm(id);
  const { writer } = logins();
  const problems: string[] = [];
  await canLogIn(writer, false);
  try {
    let h: HealthAnswer;
    try {
      h = await waitFor('the health answer to say the writer cannot log in', async () => {
        const a = await health();
        return a.reachable === false ? a : undefined;
      }, HEALTH_EVERY_MS + 1000, 250);
    } catch {
      h = await health();
    }
    if (h.reachable !== false) problems.push(`the health answer does not say deciding is off ("reachable" is not false): ${JSON.stringify(h)}`);
    problems.push(...offBarProblems((await browser.open(id, '?decide=approve')).html));
    const path = browser.path(`/changes/${id}/approve`);
    const r = await approve(id, form);
    const said = await answerTo(r, path);
    if (notDecidedAt(said) < 0) problems.push(`the answer (${r.status}) does not say that nothing was decided: ${JSON.stringify(said.slice(0, 600))}`);
    problems.push(...stillWaiting(id, 'approve'));
    if ((await planOf(3)) !== 'free') problems.push('the row was written');
  } finally {
    await canLogIn(writer, true);
  }
  await reach('normal');
  const approved = await browser.decide(id, 'approve', PASSPHRASE);
  if (approved.status !== 303) problems.push(`approving once the writer could log in again gave ${approved.status}`);
  problems.push(...(await appliedProblems(id, 3, 'once the writer could log in again')));
  assert.deepEqual(problems, []);
});

test('PG-X1-04 (X1, X4): a decision posted when no page has asked for the health since the database went away is answered "nothing was decided" and why; no attempt; the change stays pending and is approved once the database is back', async () => {
  const id = await propose(4, 'pro');
  // Opening the form runs a check, and the database answers it.
  const form = await approvalForm(id);
  const problems: string[] = [];
  proxy.set({});
  await gate.shut();
  try {
    // Past the check's interval, and nothing asks for the health meanwhile: the last check serve
    // made found the database answering.
    await sleep(HEALTH_EVERY_MS + 1000);
    const path = browser.path(`/changes/${id}/approve`);
    const r = await approve(id, form);
    const said = await answerTo(r, path);
    const at = notDecidedAt(said);
    if (at < 0) problems.push(`the answer (${r.status}) does not say that nothing was decided: ${JSON.stringify(said.slice(0, 600))}`);
    else if (!downReason(around(said, at))) problems.push(`the answer does not say why beside it (the database is not reachable): ${JSON.stringify(around(said, at))}`);
    else problems.push(...sameStateProblems(r.text, 'not reachable').map((p) => `the "nothing was decided" page (X4): ${p}`));
    problems.push(...stillWaiting(id, 'approve'));
  } finally {
    await gate.open();
  }
  await reach('normal');
  const approved = await browser.decide(id, 'approve', PASSPHRASE);
  if (approved.status !== 303) problems.push(`approving once the database was back gave ${approved.status}`);
  problems.push(...(await appliedProblems(id, 4, 'once the database was back')));
  assert.deepEqual(problems, []);
});

// ---- X3: "nothing was decided" only for a change that still waits --------------------------------

test('PG-X3-01 (X3): while deciding is off, a decision posted for a change already applied, or already rejected, gets the answer it gets while deciding is on, which says what happened to it; not "nothing was decided"', async () => {
  const appliedId = await propose(5, 'pro');
  const rejectedId = await propose(6, 'pro');
  // Each change is open in two tabs, in both modes, while it waits.
  const forms = new Map<string, { csrf: string; digest: string }>();
  for (const id of [appliedId, rejectedId]) {
    for (const mode of ['approve', 'reject'] as const) {
      const form = await browser.open(id, `?decide=${mode}`);
      assert.ok(form.digest, `the ${mode} form of ${id}`);
      forms.set(`${id} ${mode}`, { csrf: form.csrf, digest: form.digest });
    }
  }
  const pathOf = (id: string, mode: string) => browser.path(`/changes/${id}/${mode}`);
  const post = (id: string, mode: 'approve' | 'reject') => {
    const form = forms.get(`${id} ${mode}`)!;
    return browser.post(pathOf(id, mode), { csrf: form.csrf, digest: form.digest, passphrase: PASSPHRASE, ...(mode === 'reject' ? { message: 'Not now.' } : {}) });
  };
  // Decided in one tab; the page that follows is read, as a browser does.
  for (const [id, mode] of [[appliedId, 'approve'], [rejectedId, 'reject']] as const) await answerTo(await post(id, mode), pathOf(id, mode));
  assert.equal(recordOf(appliedId).status, 'applied', 'the first change was applied');
  assert.equal(recordOf(rejectedId).status, 'rejected', 'the second change was rejected');
  const cases = [
    [appliedId, 'applied', 'approve'],
    [appliedId, 'applied', 'reject'],
    [rejectedId, 'rejected', 'approve'],
    [rejectedId, 'rejected', 'reject'],
  ] as const;
  const problems: string[] = [];
  // The other tab sends its form while deciding is on: the answer as before ruling U2.
  const on = new Map<string, { status: number; words: string }>();
  for (const [id, status, mode] of cases) {
    const r = await post(id, mode);
    const words = outcomeWords(r.text);
    on.set(`${id} ${mode}`, { status: r.status, words });
    if (!(status === 'applied' ? /\b(?:approved|applied)\b/i : /\brejected\b/i).test(words)) problems.push(`while deciding is on, ${mode} posted for the ${status} change is answered (${r.status}) without what happened to it: ${JSON.stringify(words)}`);
  }
  await inState('down', async () => {
    for (const [id, status, mode] of cases) {
      const what = `while deciding is off, ${mode} posted for the ${status} change`;
      const r = await post(id, mode);
      const said = P.text(r.text);
      const at = notDecidedAt(said);
      if (at >= 0) problems.push(`${what} is answered (${r.status}) that nothing was decided: ${JSON.stringify(around(said, at).slice(0, 400))}`);
      if (/\bstill waits for you\b/i.test(said)) problems.push(`${what} is answered that the change still waits`);
      const before = on.get(`${id} ${mode}`)!;
      if (r.status !== before.status) problems.push(`${what} is answered ${r.status}; while deciding is on, ${before.status}`);
      const words = outcomeWords(r.text);
      if (words !== before.words) problems.push(`${what} is answered ${JSON.stringify(words)}; while deciding is on, ${JSON.stringify(before.words)}`);
      if (recordOf(id).status !== status) problems.push(`${what}: the change is now ${recordOf(id).status}`);
    }
  });
  assert.deepEqual(problems, []);
});

// ---- X4: the "nothing was decided" page ------------------------------------------------------------

test('PG-X4-01 (X4, R6): not reachable: on the "nothing was decided" page, "Try now" is a link to the change\'s own page that answers a GET, the banner and the bars name one state, and the banner says that nothing was written', async () => {
  const id = await propose(7, 'pro');
  const form = await approvalForm(id);
  const problems: string[] = [];
  await inState('down', async () => {
    const path = browser.path(`/changes/${id}/approve`);
    const r = await approve(id, form);
    assert.ok(notDecidedAt(P.text(r.text)) >= 0, `the answer (${r.status}) is the "nothing was decided" page: ${JSON.stringify(P.text(r.text).slice(0, 400))}`);
    if (!/\bdata-act="try-now"/.test(r.text)) problems.push('the page has no "Try now"');
    problems.push(...nothingWrittenProblems(r.text));
    problems.push(...(await tryNowProblems(r.text, path, id)));
    problems.push(...sameStateProblems(r.text, 'not reachable'));
  });
  problems.push(...stillWaiting(id, 'approve'));
  assert.deepEqual(problems, []);
});

test('PG-X4-02 (X4, R6): refused: on the "nothing was decided" page the banner and the bars name one state, a "Try now", if there is one, leads to the change\'s own page, and the banner says that nothing was written', async () => {
  const id = await propose(8, 'pro');
  const form = await approvalForm(id);
  const problems: string[] = [];
  await inState('refused', async () => {
    const path = browser.path(`/changes/${id}/approve`);
    const r = await approve(id, form);
    assert.ok(notDecidedAt(P.text(r.text)) >= 0, `the answer (${r.status}) is the "nothing was decided" page: ${JSON.stringify(P.text(r.text).slice(0, 400))}`);
    problems.push(...(await tryNowProblems(r.text, path, id)));
    problems.push(...sameStateProblems(r.text, 'serve must be started again'));
    problems.push(...nothingWrittenProblems(r.text));
  });
  problems.push(...stillWaiting(id, 'approve'));
  assert.deepEqual(problems, []);
});

// ---- R5: the reading role cannot log in ----------------------------------------------------------

/** The section of the Database page that lists the tables the agent may change (its heading's id is tblH), whole. */
function tablesSection(html: string): string {
  const m = /<section\b[^>]*\baria-labelledby="tblH"[^>]*>/.exec(html);
  return m ? P.outer(html, m.index) : '';
}

test('PG-R5-01 (R5): the reading role cannot log in: the Database page\'s banner says to find out what changed for that role, then to stop serve and run `npx chopmark init --replace`, which gives both roles new passwords; the table list says the tables cannot be read until the reading role can log in, and not to reload; the sidebar label names the reading role', async () => {
  const { reader } = logins();
  const problems: string[] = [];
  await canLogIn(reader, false);
  try {
    await waitFor('the health answer to say that the reader cannot log in', async () => readerFields(await health()).some(([, v]) => saysReaderDown(v)), HEALTH_EVERY_MS * 3, 250);
    const db = await page('/database');
    const banner = P.byClass(db, 'banner').find((b) => saysReaderCannotLogIn(P.text(b)));
    if (!banner) problems.push('the Database page has no banner that says the reading role cannot log in');
    else {
      const words = P.text(banner);
      const find = words.search(/\bfind out\b[^.]*\bchanged\b/i);
      const command = words.indexOf('npx chopmark init --replace');
      if (find < 0) problems.push(`the banner does not say to find out what changed for that role: ${JSON.stringify(words)}`);
      for (const [what, re] of [['its password', /\bpassword\b/i], ['whether it may log in', /\bmay log in\b|\bcan log in\b|\blog in\b/i], ['the database\'s rules for logins', /\brules?\b[^.]*\blog\s*ins?\b/i]] as const) {
        if (!re.test(words)) problems.push(`the banner does not name ${what} among what may have changed: ${JSON.stringify(words)}`);
      }
      if (command < 0) problems.push(`the banner does not give the command \`npx chopmark init --replace\`: ${JSON.stringify(words)}`);
      else {
        if (find >= 0 && command < find) problems.push(`the banner gives the command before it says to find out what changed: ${JSON.stringify(words)}`);
        const around = words.slice(Math.max(0, command - 200), command + 200);
        if (!/\bstop\b[^.]*\bserve\b/i.test(around)) problems.push(`the banner does not say to stop serve before the command: ${JSON.stringify(around)}`);
        if (!/\bboth roles\b/i.test(around) || !/\bnew passwords?\b/i.test(around)) problems.push(`the banner does not say that the command gives both roles new passwords: ${JSON.stringify(around)}`);
      }
    }
    const tables = P.text(tablesSection(db));
    if (!tables) problems.push('the Database page has no list of the tables the agent may change');
    else {
      if (/\breload\b/i.test(tables)) problems.push(`the table list says to reload, which does not help: ${JSON.stringify(tables)}`);
      if (!/\b(?:cannot|can't|can not|not)\b[^.]*\bread\b/i.test(tables) || !/\b(?:until|once|when)\b[^.]*\breading role\b[^.]*\blog\s*in\b/i.test(tables)) problems.push(`the table list does not say that the tables cannot be read until the reading role can log in: ${JSON.stringify(tables)}`);
    }
    for (const [where, html] of [['the Database page', db], ['the Inbox', await page('/')]] as const) {
      const label = P.text(P.byClass(P.byClass(html, 'ws', 'a')[0] ?? '', 'ws-s')[0] ?? '');
      if (!/\breading role\b/i.test(label)) problems.push(`${where}: the sidebar label does not name the reading role: ${JSON.stringify(label)}`);
    }
  } finally {
    await canLogIn(reader, true);
  }
  await reach('normal');
  assert.deepEqual(problems, []);
});

// ---- R6: the refused Database page, and the decision bar ---------------------------------------------

/** The value of the Server fact of a Database page, as text. */
function serverFact(html: string): string {
  const fact = P.byClass(html, 'fact', 'div').find((f) => /^Server\b/.test(P.text(P.byClass(f, 'fact-l')[0] ?? '')));
  return P.text(P.byClass(fact ?? '', 'fact-v')[0] ?? '');
}

/** Whether a text says the server's version changed. */
const VERSION_CHANGED = /\bversion\b[^.]{0,20}\bchanged\b/i;
const sentencesOf = (text: string) => text.split(/(?<=[.!?:])\s+/).filter(Boolean);

test('PG-R6-01 (R6): refused: the Database page\'s banner says what happened, then to find out why if the person did not change the database, then to stop serve and start it again; the Server fact names the server as the normal page does; the problem is said at most twice at the top of the page; the decision bar\'s sentence is at most 100 characters', async () => {
  const id = await propose(9, 'pro');
  const normal = serverFact(await page('/database'));
  const name = /^(\S+)\s+(\d+(?:\.\d+)*)/.exec(normal);
  assert.ok(name, `the normal Database page names the server: ${JSON.stringify(normal)}`);
  const problems: string[] = [];
  await inState('refused', async () => {
    const db = await page('/database');
    const banner = P.byClass(db, 'banner').find((b) => /pooler/i.test(P.text(b)));
    if (!banner) problems.push('the Database page has no banner that explains the refusal');
    else {
      const all = sentencesOf(P.text(banner));
      if (!VERSION_CHANGED.test(all[0] ?? '') || saysStartAgain(all[0] ?? '')) problems.push(`the banner does not begin with what happened (the server's version changed), or begins with what to do: ${JSON.stringify(all[0])}`);
      const why = all.findIndex((x) => /\bfind out\b[^.]*\bwhy\b/i.test(x));
      const restart = all.findIndex((x, i) => i !== why && (/\bstop\b[^.]*\bserve\b|\bserve\b[^.]*\bstop\b/i.test(x) || /\brestart/i.test(x)) && saysStartAgain(x));
      if (why < 0) problems.push(`the banner does not say to find out why: ${JSON.stringify(all)}`);
      else if (!/\b(?:did not|didn't|have not|haven't)\b[^.]*\bchange/i.test(`${all[why - 1] ?? ''} ${all[why]}`)) problems.push(`the banner does not say to find out why if the person did not change the database: ${JSON.stringify(all[why])}`);
      if (restart < 0) problems.push(`the banner does not say to stop serve and start it again: ${JSON.stringify(all)}`);
      if (why >= 0 && restart >= 0 && !(0 < why && why < restart)) problems.push(`the banner is not in the order: what happened, then find out why, then stop serve and start it again (find out why is sentence ${why + 1}, stop and start ${restart + 1}): ${JSON.stringify(all)}`);
    }
    const value = serverFact(db);
    if (!value.includes(`${name[1]} ${name[2]}`)) problems.push(`the Server fact does not name the server as the normal page does (${JSON.stringify(`${name[1]} ${name[2]}`)}): ${JSON.stringify(value)}`);
    if (!value.includes(STALE)) problems.push(`the Server fact does not show the version named at login (${STALE}): ${JSON.stringify(value)}`);
    // The top third: the bar across the app, the line beside the status chip, the banner's heading.
    const sysbar = P.byId(db, 'sysbar');
    const heading = banner ? P.text(/<h[2-4]\b[^>]*>[\s\S]*?<\/h[2-4]>/.exec(banner)?.[0] ?? '') : '';
    const top = [sysbar && !('hidden' in P.attrsOfElement(sysbar)) ? P.text(sysbar) : '', P.text(P.byClass(db, 'd-meta')[0] ?? ''), heading];
    const times = top.filter((x) => VERSION_CHANGED.test(x)).length;
    if (times > 2) problems.push(`the top of the page says that the version changed ${times} times (the bar, the line beside the chip, the banner's heading): ${JSON.stringify(top)}`);
    // The decision bar's sentence fits one line at 1440: at most 100 characters.
    const bar = P.byClass(await page(`/changes/${id}`), 'decide', 'div')[0] ?? '';
    const approve = [...bar.matchAll(/<button\b[^>]*\baria-disabled="true"[^>]*>/g)].map((m) => P.outer(bar, m.index!)).find((b) => /^Approve/.test(P.text(b)));
    const describedBy = approve ? P.attrsOfElement(approve)['aria-describedby'] : undefined;
    const sentence = P.text((describedBy ? P.byId(bar, describedBy) : undefined) ?? P.byClass(bar, 'decide-info')[0] ?? '');
    if (!sentence) problems.push('the decision bar has no sentence');
    else if (sentence.length > 100) problems.push(`the decision bar's sentence is ${sentence.length} characters, more than 100 (one line at 1440): ${JSON.stringify(sentence)}`);
  });
  assert.deepEqual(problems, []);
});

// ---- Addendum 11: R52 (accessibility) ------------------------------------------------------------------

test('PG-R52-01 (R52): not reachable: the "nothing was decided" banner carries a data-say that starts "Nothing was decided." and holds "Nothing was written", so that the answer is announced', async () => {
  const id = await propose(10, 'pro');
  const form = await approvalForm(id);
  const problems: string[] = [];
  await inState('down', async () => {
    const r = await approve(id, form);
    assert.ok(notDecidedAt(P.text(r.text)) >= 0, `the answer (${r.status}) is the "nothing was decided" page: ${JSON.stringify(P.text(r.text).slice(0, 400))}`);
    const banner = P.byClass(r.text, 'banner').find((b) => notDecidedAt(P.text(b)) >= 0);
    if (!banner) problems.push('no banner says that nothing was decided');
    else {
      const say = P.attrsOfElement(banner)['data-say'];
      if (say === undefined) problems.push(`the "nothing was decided" banner carries no data-say: ${JSON.stringify(/^<[^>]*>/.exec(banner)![0])}`);
      else if (!say.startsWith('Nothing was decided.') || !say.includes('Nothing was written')) problems.push(`the banner's data-say is ${JSON.stringify(say)}, not "Nothing was decided. ... Nothing was written ..."`);
    }
  });
  problems.push(...stillWaiting(id, 'approve'));
  assert.deepEqual(problems, []);
});

test('PG-R52-02 (R52): the reading role cannot log in: the banner\'s command block is a named region a keyboard can reach and scroll (<pre role="region" aria-label="The command for this setup" tabindex="0">) and holds the command', async () => {
  const { reader } = logins();
  const problems: string[] = [];
  await canLogIn(reader, false);
  try {
    await waitFor('the health answer to say that the reader cannot log in', async () => readerFields(await health()).some(([, v]) => saysReaderDown(v)), HEALTH_EVERY_MS * 3, 250);
    const db = await page('/database');
    const banner = P.byClass(db, 'banner').find((b) => saysReaderCannotLogIn(P.text(b)));
    const pre = banner ? /<pre\b[^>]*>[\s\S]*?<\/pre>/.exec(banner)?.[0] : undefined;
    if (!pre) problems.push('the banner holds no command block (pre)');
    else {
      const a = P.attrsOfElement(pre);
      if (a.role !== 'region' || a['aria-label'] !== 'The command for this setup' || a.tabindex !== '0') problems.push(`the command block is ${JSON.stringify(/^<pre\b[^>]*>/.exec(pre)![0])}, not <pre role="region" aria-label="The command for this setup" tabindex="0">`);
      // This setup's own command (the suite's binary and --dir), as the existing pin of R5 has it.
      if (!/\binit --replace\b/.test(P.text(pre))) problems.push(`the command block does not hold this setup's \`init --replace\`: ${JSON.stringify(P.text(pre))}`);
    }
  } finally {
    await canLogIn(reader, true);
  }
  await reach('normal');
  assert.deepEqual(problems, []);
});
