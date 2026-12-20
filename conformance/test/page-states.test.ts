// Rulings U1 to U4 of the page states (20 December 2026), on Postgres: the state in which serve
// refuses its sessions because the server's version changed ("refused"), beside the state in
// which the database does not answer ("not reachable"), and long host values. Written by the
// test author before the build. The MySQL side (U4 to U8) is in mysql/page-states.test.ts; U5's
// "Checking" and U8's "Not applied" on Postgres are in review-pages.test.ts.
//
//   PG-U3-01  the page script re-reads the bar and the sidebar when the health answer moves
//             between "not reachable" and "refused", and announces that move
//   PG-U3-02  the first-run Inbox's line about the database comes from the health state: loaded
//             fresh it says connected, serve must be started again, or not reachable (this part
//             holds already), and the page script re-reads that line with the bar
//   PG-U1-01  refused: the bar across the app is short (at most 160 characters of text), names
//             the database in bold, says serve must be started again and that the server's
//             version changed, and links to the Database page
//   PG-U1-02  refused: the decision bar is a bold lead and one sentence (at most 160
//             characters), and does not repeat the long explanation
//   PG-U1-03  refused: the Database page holds the long explanation once, in a banner; the
//             Server fact shows both versions; the line beside the status chip is short (at most
//             80 characters), so nothing on the page is cut off
//   PG-U1-04  the stylesheet gives the bar across the app no fixed height at any width
//   PG-U1-05  the page script says why when the greyed Approve or Reject, or A or R, is pressed in
//             the refused state, and its announcement of that state is its own short sentence,
//             not the server's text
//   PG-U2-01  refused: a pending change asked with ?decide=approve or ?decide=reject shows the
//             off bar and no passphrase form
//   PG-U2-02  refused: an approval and a rejection posted anyway are answered "nothing was
//             decided" and why; no attempt; the changes stay pending, and are approved and
//             rejected as usual once serve accepts sessions again
//   PG-U2-03  not reachable: as PG-U2-01
//   PG-U2-04  not reachable: an approval posted anyway is answered "nothing was decided" and
//             why; no attempt; the change is approved as usual once the database is back
//   PG-U4-01  a database reached through a Unix socket directory: the Database page lets the
//             long value break inside its box at every width, and the sidebar names the engine
//             and the word "socket", not the path
//
// How the states are made: serve reaches Postgres through a gate (a TCP listener of this file)
// and the version proxy (helpers/version-proxy.ts), as PG-F1-01 does. Refused: the proxy names
// another major version at login. Not reachable: the gate stops listening, so a connection is
// refused as by a database that is down. serve checks the database at most once every 5 s; each
// case waits until the health answer says the state.
//
// What a test without a browser cannot see: how the page looks, and what the script does when it
// runs. PG-U1-04 and PG-U4-01 read the stylesheet's rules, not a drawn page; PG-U1-05,
// PG-U3-01 and PG-U3-02 read the script's source (helpers/page-states.ts says how), not its behaviour.

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { Browser, connectAgent, runCli, startServer, waitFor, type Agent, type HttpResponse, type RunningServer } from './helpers/chopmark.ts';
import { APP_OWNER, APP_OWNER_PASSWORD, PG_MAJOR, createAppDatabase, freePort, startCluster, type Cluster } from './helpers/cluster.ts';
import * as P from './helpers/page-states.ts';
import { PASSPHRASE, changeFiles, unwrapped } from './helpers/scenario.ts';
import { VersionProxy } from './helpers/version-proxy.ts';

const SCHEMA = `
CREATE TABLE customers (id integer PRIMARY KEY, plan text, note text);
INSERT INTO customers SELECT g, 'free', 'note ' || g FROM generate_series(1, 20) g;
`;

/** A login version of another major version than the server's (as PG-F1-01). */
const STALE = PG_MAJOR === 14 ? '15.8' : '14.12';
/** The server's own major version, as a page names it. */
const OWN = new RegExp(`\\b${PG_MAJOR}(?:\\.\\d+)?\\b`);

/** The most text the bar across the app, or the decision bar's sentence, may hold (the "not reachable" bar holds about 157). */
const BAR_MAX = 160;
/** The most text the line beside the Database page's status chip may hold: it is one line that does not wrap. */
const META_MAX = 80;

/** Says that serve must be started again: "restart", "stop ... start", or "start(ed) ... again". */
const saysStartAgain = (text: string) => /\brestart/i.test(text) || /\bstop\b[^.]*\bstart\b/i.test(text) || /\bstart(?:ed|ing)?\b[^.]*\bagain\b/i.test(text);
/** Where a text says that nothing was decided, or -1. */
const notDecidedAt = (text: string) => text.search(/\bnothing\b[^.]{0,30}\bdecided\b|\bnot\b[^.]{0,30}\bdecided\b/i);
/** The words around that place (300 characters each way): where the answer says why. */
const around = (text: string, at: number) => text.slice(Math.max(0, at - 300), at + 300);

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
let project: string;
let dataDir: string;
let client: string;
let port: number;
let server: RunningServer;
let browser: Browser;
let agent: Agent | undefined;

before(async () => {
  // Local (socket) logins with a password, as over TCP: PG-U4-01 reaches the server through its socket directory.
  cluster = await startCluster({ hba: ['local all all scram-sha-256'] });
  const appUrl = await createAppDatabase(cluster, 'app', SCHEMA);
  su = await cluster.connect('app');
  proxy = new VersionProxy(cluster.port);
  await proxy.start();
  gate = new Gate(() => proxy.port);
  gate.port = await freePort();
  await gate.open();
  project = join(cluster.dir, 'project');
  mkdirSync(project);
  dataDir = join(project, 'states');
  client = join(project, 'states.mcp.json');
  port = await freePort();
  const init = await runCli(
    ['init', '--dir', dataDir, '--role-prefix', 'states', '--tables', 'public.customers', '--port', String(port), '--approver', 'test reviewer', '--client', 'claude', '--client-config', client, '--apply'],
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

// ---- the states ---------------------------------------------------------------------------------

type State = 'normal' | 'refused' | 'down';

async function health(): Promise<{ reachable?: boolean; refused?: unknown }> {
  const r = await browser.get(browser.path('/health'));
  assert.equal(r.status, 200, r.text.slice(0, 200));
  return JSON.parse(r.text);
}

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

async function page(path: string): Promise<string> {
  const r = await browser.get(browser.path(path));
  assert.equal(r.status, 200, `${path}: ${r.status} ${r.text.slice(0, 200)}`);
  return r.text;
}

/** The agent, connected the first time a case needs one (PG-U3 needs the first run: no agent heard). */
async function theAgent(): Promise<Agent> {
  if (!agent) {
    const token = JSON.parse(readFileSync(client, 'utf8')).mcpServers.chopmark.headers.Authorization.replace(/^Bearer /, '');
    agent = await connectAgent(server.base, token);
  }
  return agent;
}

async function propose(id: number, plan: string): Promise<string> {
  return (await (await theAgent()).call('propose', { table: 'public.customers', reason: `Move customer ${id} to ${plan}.`, operations: [{ key: { id: String(id) }, set: { plan } }] })).change_id;
}

/** The decision bar of a change's page, whole. */
function decisionBar(html: string): string {
  const bar = P.byClass(html, 'decide', 'div')[0];
  assert.ok(bar, 'the page has a decision bar');
  return bar;
}

/** The greyed buttons of a decision bar: those marked aria-disabled. */
function greyed(bar: string): string[] {
  return [...bar.matchAll(/<button\b[^>]*\baria-disabled="true"[^>]*>/g)].map((m) => P.outer(bar, m.index!));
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

/** Problems with a change that must still be waiting, untouched: no decision, no attempt. */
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

async function planOf(id: number): Promise<string> {
  return (await su.query('SELECT plan FROM customers WHERE id = $1', [id])).rows[0].plan;
}

// ---- U3: a page open when the state changes -------------------------------------------------------

/** The first-run Inbox's line about the database (beside "No agent connected"), as text. */
function firstRunLine(html: string): string {
  const at = html.indexOf('No agent connected');
  assert.ok(at >= 0, 'the Inbox shows the first run');
  const meta = P.ancestorsAt(html, at).reverse().find((el) => (el.attrs.class ?? '').split(/\s+/).includes('d-meta'));
  assert.ok(meta, 'the line beside "No agent connected"');
  return P.text(P.outer(html, meta.start)).replace('No agent connected', '').trim();
}

/** The page script, read; the function that asks for the health answer; the functions that re-read the parts that show it. */
async function healthCode(): Promise<{ s: P.Script; check: P.Fn; parts: P.Fn[]; names: Set<string> }> {
  const s = P.readScript(await P.pageScript(port, await page('/')));
  const checks = P.functionsHolding(s, /\+\s*['"]health['"]/);
  assert.equal(checks.length, 1, `one function asks for the health answer: ${checks.map((f) => f.name).join(', ')}`);
  const parts = P.functionsHolding(s, /['"]sysbar['"]/).filter((f) => /replaceWith|replaceChildren|textContent|innerHTML/.test(P.source(s, f.start, f.end)) && f.name !== checks[0]!.name);
  return { s, check: checks[0]!, parts, names: P.refusedNames(s) };
}

test('PG-U3-01 (U3): the page script re-reads the bar and the sidebar when the health answer moves between "not reachable" and "refused", and announces that move', async () => {
  const { s, check, parts, names } = await healthCode();
  const problems: string[] = [];
  // (a) The parts that show the state are taken again whenever the kind of state changes, not
  // only when the database comes or goes: every call that re-reads them is unguarded, or one of
  // its guards reads the refused state.
  const refreshes = parts.flatMap((f) => P.callsOf(s, f.name, check.start, check.end).map((at) => [f.name, at] as const));
  if (refreshes.length === 0 && !/['"]sysbar['"]/.test(P.source(s, check.start, check.end))) problems.push(`${check.name} never re-reads the bar across the app`);
  for (const [name, at] of refreshes) {
    const g = P.guards(s, at, check.start);
    if (g.length > 0 && !g.some((c) => P.mentionsRefused(c, names))) {
      problems.push(`${check.name} calls ${name} only when ${g.map((c) => `(${c.trim()})`).join(' and ')}: a move between "not reachable" and "refused" leaves the bar, the sidebar and the decision bar as they were`);
    }
  }
  // (b) The move is announced: a call that announces "refused", and one that announces "not
  // reachable", each under an outermost guard that tells the two apart. An announcement with no
  // guard would be made on every check.
  const sayers = new Set(['say', ...[...P.functions(s).values()].filter((f) => /\bsay\s*\(/.test(P.source(s, f.start, f.end))).map((f) => f.name)]);
  const announcements: { kind: string; guard: string | undefined }[] = [];
  for (const name of sayers) {
    for (const at of P.callsOf(s, name, check.start, check.end)) {
      const close = P.closing(s, s.bare.indexOf('(', at));
      const words = P.literals(P.reached(s, at, close + 1, 1)).join(' ');
      const kind = /not reachable/i.test(words) ? 'not reachable' : saysStartAgain(words) ? 'refused' : 'other';
      announcements.push({ kind, guard: P.guards(s, at, check.start)[0] });
    }
  }
  for (const kind of ['refused', 'not reachable']) {
    const found = announcements.filter((a) => a.kind === kind);
    if (found.length === 0) problems.push(`${check.name} never announces "${kind}"`);
    else if (found.some((a) => a.guard === undefined)) problems.push(`${check.name} announces "${kind}" on every check, not once when the state begins`);
    else if (!found.some((a) => P.mentionsRefused(a.guard!, names))) problems.push(`${check.name} announces "${kind}" only when (${found.map((a) => a.guard!.trim()).join(') or (')}): not on a move between "not reachable" and "refused"`);
  }
  assert.deepEqual(problems, []);
});

test('PG-U3-02 (U3): the first-run Inbox\'s line about the database comes from the health state: a fresh load says connected, serve must be started again, or not reachable, and the page script re-reads that line with the bar', async () => {
  const problems: string[] = [];
  const html = await page('/');
  const normal = firstRunLine(html);
  if (!/\bis connected\b/.test(normal)) problems.push(`normal: ${JSON.stringify(normal)}`);
  await inState('refused', async () => {
    const line = firstRunLine(await page('/'));
    if (/\bis connected\b|not reachable/i.test(line) || !saysStartAgain(line)) problems.push(`refused: the line does not say serve must be started again, or says connected or not reachable: ${JSON.stringify(line)}`);
  });
  await inState('down', async () => {
    const line = firstRunLine(await page('/'));
    if (/\bis connected\b/.test(line) || !/not reachable/i.test(line)) problems.push(`not reachable: ${JSON.stringify(line)}`);
  });
  // An Inbox left open: the script must take the line again when the health answer changes.
  const at = html.indexOf(' is connected');
  const chain = P.ancestorsAt(html, at).reverse();
  const below = chain.slice(0, chain.findIndex((el) => el.attrs.id === 'detail'));
  const ids = below.map((el) => el.attrs.id).filter((id): id is string => Boolean(id));
  if (ids.length === 0) {
    problems.push(`an open Inbox keeps the words it was loaded with: neither the line nor an element around it inside the pane has an id the script can find it by (${below.map((el) => `<${el.name} class="${el.attrs.class ?? ''}">`).join(' in ')})`);
  } else {
    const { s, check } = await healthCode();
    const reachedCode = P.reached(s, check.start, check.end, 3);
    if (!ids.some((id) => new RegExp(`['"#]${id}\\b`).test(reachedCode))) problems.push(`an open Inbox keeps the words it was loaded with: the code the health check reaches never names ${ids.map((id) => `#${id}`).join(' or ')}`);
  }
  assert.deepEqual(problems, []);
});

// ---- U1: the refused state ------------------------------------------------------------------------

test(`PG-U1-01 (U1): refused: the bar across the app is short (at most ${BAR_MAX} characters), names the database in bold, says serve must be started again and that the version changed, and links to the Database page`, async () => {
  const id = await propose(1, 'pro');
  const problems: string[] = [];
  await inState('refused', async () => {
    for (const [where, path, link] of [['the Inbox', '/', true], ['a pending change', `/changes/${id}`, true], ['the Database page', '/database', false]] as const) {
      const html = await page(path);
      const bar = P.byId(html, 'sysbar');
      if (!bar) {
        problems.push(`${where}: no bar across the app`);
        continue;
      }
      const words = P.text(bar);
      if ('hidden' in P.attrsOfElement(bar)) problems.push(`${where}: the bar is hidden`);
      if (words.length > BAR_MAX) problems.push(`${where}: the bar holds ${words.length} characters of text, more than ${BAR_MAX}: ${JSON.stringify(words)}`);
      if (!/<(b|strong)\b[^>]*>(?:(?!<\/\1>)[\s\S])*\bapp\b(?:(?!<\/\1>)[\s\S])*<\/\1>/.test(bar)) problems.push(`${where}: the bar does not name the database in bold`);
      if (!/\bserve\b/i.test(words) || !saysStartAgain(words)) problems.push(`${where}: the bar does not say serve must be started again: ${JSON.stringify(words)}`);
      if (!/\bversion/i.test(words)) problems.push(`${where}: the bar does not say the server's version changed: ${JSON.stringify(words)}`);
      if (/not reachable/i.test(words)) problems.push(`${where}: the bar says the database is not reachable`);
      if (link && !bar.includes(`href="${browser.prefix}/database"`)) problems.push(`${where}: the bar has no link or button to the Database page`);
    }
  });
  assert.deepEqual(problems, []);
});

test(`PG-U1-02 (U1): refused: the decision bar is a bold lead and one sentence (at most ${BAR_MAX} characters), and does not repeat the long explanation`, async () => {
  const id = await propose(2, 'pro');
  const problems: string[] = [];
  await inState('refused', async () => {
    const bar = decisionBar(await page(`/changes/${id}`));
    const buttons = greyed(bar);
    const named = buttons.map((b) => P.text(b));
    if (!named.some((t) => /^Reject/.test(t)) || !named.some((t) => /^Approve/.test(t))) problems.push(`Reject and Approve are not both there, greyed: ${JSON.stringify(named)}`);
    const why = buttons.map((b) => P.attrsOfElement(b)['aria-describedby']).find(Boolean);
    const sentence = why ? P.byId(bar, why) : undefined;
    if (!sentence) {
      problems.push('the greyed buttons are not described by a sentence in the bar');
    } else {
      const words = P.text(sentence);
      const inner = sentence.replace(/^<[^>]*>/, '').trimStart();
      const lead = /^<(b|strong)\b[^>]*>([\s\S]*?)<\/\1>/.exec(inner);
      if (!lead || !P.text(lead[2]!)) problems.push(`the sentence does not open with a bold lead: ${JSON.stringify(sentence.slice(0, 200))}`);
      const rest = lead ? words.slice(P.text(lead[2]!).length).trim() : words;
      if (!rest) problems.push('the bold lead has no sentence after it');
      if ((rest.match(/[.!?](?=\s|$)/g) ?? []).length > 1) problems.push(`more than one sentence after the bold lead: ${JSON.stringify(rest)}`);
      if (words.length > BAR_MAX) problems.push(`the decision bar's text is ${words.length} characters, more than ${BAR_MAX}: ${JSON.stringify(words)}`);
      if (!/\bserve\b/i.test(words) || !saysStartAgain(words)) problems.push(`it does not say deciding waits until serve is started again: ${JSON.stringify(words)}`);
    }
    const all = P.text(bar);
    for (const [what, re] of [['the pooler or proxy sentence', /pooler|proxy/i], ['the login version', new RegExp(STALE.replace('.', '\\.'))], ['"at login"', /at login/i], ['"not reachable"', /not reachable/i]] as const) {
      if (re.test(all)) problems.push(`the decision bar repeats ${what}: ${JSON.stringify(all)}`);
    }
  });
  assert.deepEqual(problems, []);
});

test(`PG-U1-03 (U1): refused: the Database page holds the long explanation once, in a banner; the Server fact shows both versions; the line beside the status chip is short (at most ${META_MAX} characters)`, async () => {
  const problems: string[] = [];
  await inState('refused', async () => {
    const html = await page('/database');
    const words = P.text(html);
    const banners = P.byClass(html, 'banner').filter((b) => /pooler/i.test(P.text(b)));
    if (banners.length !== 1) problems.push(`${banners.length} banners hold the explanation, not 1`);
    const banner = P.text(banners[0] ?? '');
    for (const [what, ok] of [
      [`the version the server named at login (${STALE})`, banner.includes(STALE)],
      [`the version serve found when it started (${PG_MAJOR})`, OWN.test(banner)],
      ['to stop serve and start it again', /\bserve\b/i.test(banner) && saysStartAgain(banner)],
      ['that a pooler or proxy may hide or change the version', /pooler/i.test(banner) && /proxy/i.test(banner)],
      ['to find out why the version changed, since another server may be answering', /\bwhy\b/i.test(banner) && /another server/i.test(banner)],
    ] as const) {
      if (!ok) problems.push(`the banner does not say ${what}: ${JSON.stringify(banner)}`);
    }
    for (const [what, re] of [['the pooler sentence', /pooler/gi], ['"another server"', /another server/gi]] as const) {
      const n = (words.match(re) ?? []).length;
      if (n !== 1) problems.push(`the page says ${what} ${n} times, not once`);
    }
    const server = P.byClass(html, 'fact', 'div').find((f) => /^Server\b/.test(P.text(P.byClass(f, 'fact-l')[0] ?? '')));
    const value = P.text(P.byClass(server ?? '', 'fact-v')[0] ?? '');
    if (!value.includes(STALE) || !OWN.test(value)) problems.push(`the Server fact does not show both versions (${STALE} and ${PG_MAJOR}): ${JSON.stringify(value)}`);
    for (const meta of P.byClass(html, 'd-meta')) {
      const line = P.text(meta);
      if (line.length > META_MAX) problems.push(`the line beside the status chip is ${line.length} characters, more than ${META_MAX}, and is cut off: ${JSON.stringify(line)}`);
    }
  });
  assert.deepEqual(problems, []);
});

test('PG-U1-04 (U1): the stylesheet gives the bar across the app no fixed height at any width, so its text is never clipped', async () => {
  const problems: string[] = [];
  await inState('refused', async () => {
    const html = await page('/');
    const rules = P.parseCss(P.styleOf(html));
    const at = html.indexOf('id="sysbar"');
    assert.ok(at >= 0, 'the bar across the app');
    const chain = P.chainAt(html, html.indexOf('>', at) + 1);
    assert.equal(chain[0]?.attrs.id, 'sysbar', 'the bar is the element read');
    for (const width of [390, 1440]) {
      const height = P.computed(rules, chain, ['height'], width, false);
      const max = P.computed(rules, chain, ['max-height'], width, false);
      if (height !== undefined && height !== 'auto') problems.push(`${width} px: the bar's height is fixed (${height})`);
      if (max !== undefined && max !== 'none') problems.push(`${width} px: the bar's height is capped (max-height ${max})`);
    }
  });
  assert.deepEqual(problems, []);
});

/** Whether code reached from a branch says why deciding is off: it calls say, with words of its own that say serve must be started again, or with the bar's own sentence (read by the id the buttons name). */
function saysWhy(code: string, describedBy: string | undefined): boolean {
  if (!/\bsay\s*\(/.test(code)) return false;
  return P.literals(code).some((l) => saysStartAgain(l)) || /aria-describedby/.test(code) || (describedBy !== undefined && new RegExp(`['"#]${describedBy}\\b`).test(code));
}

test('PG-U1-05 (U1): the page script says why when the greyed Approve or Reject, or A or R, is pressed in the refused state; its announcement is its own short sentence, not the server\'s text', async () => {
  const id = await propose(3, 'pro');
  const problems: string[] = [];
  let acts: string[] = [];
  let describedBy: string | undefined;
  await inState('refused', async () => {
    const buttons = greyed(decisionBar(await page(`/changes/${id}`)));
    acts = [...new Set(buttons.map((b) => P.attrsOfElement(b)['data-act'] ?? ''))];
    describedBy = buttons.map((b) => P.attrsOfElement(b)['aria-describedby']).find(Boolean);
  });
  assert.ok(acts.length > 0 && !acts.includes(''), `the greyed buttons name what they do (data-act): ${JSON.stringify(acts)}`);
  const s = P.readScript(await P.pageScript(port, await page('/')));
  const conds = P.conditions(s);
  for (const act of acts) {
    // A click: the branch of the script for this data-act.
    const clicks = [...s.code.matchAll(new RegExp(`===\\s*(['"])${act}\\1`, 'g'))]
      .map((m) => conds.find(([open, close]) => open < m.index! && m.index! < close))
      .filter((c): c is [number, number, string] => c !== undefined);
    if (!clicks.some(([, close]) => saysWhy(P.reached(s, ...P.branchAfter(s, close)), describedBy))) {
      problems.push(`pressing a greyed button (data-act=${act}) in the refused state says nothing: no branch of the script for it says why`);
    }
    // A or R: a branch for the key that finds the greyed buttons.
    const keys = conds.filter(([, , c]) => /(['"])[aA]\1/.test(c) && (c.includes(`data-act=${act}`) || c.includes(`data-act="${act}"`) || c.includes(`data-act=\\"${act}\\"`) || /aria-disabled/.test(c)));
    if (!keys.some(([, close]) => saysWhy(P.reached(s, ...P.branchAfter(s, close)), describedBy))) {
      problems.push(`pressing A or R in the refused state says nothing: no branch for the keys finds the greyed buttons (data-act=${act}) and says why`);
    }
  }
  const long = P.refusedTextSaid(s);
  if (long.length > 0) problems.push(`the script announces the server's own text (the health answer's "refused") instead of a short sentence of its own: ${long.join(' | ')}`);
  assert.deepEqual(problems, []);
});

// ---- U2: no decision while deciding is off --------------------------------------------------------

/** Problems with a pending change's page asked in a mode while deciding is off: it must show the off bar, not the form. */
function offBarProblems(html: string, what: string, reason: (text: string) => boolean): string[] {
  const problems: string[] = [];
  if (/type="password"/.test(html)) problems.push(`${what}: the page holds a passphrase field`);
  if (/<form\b[^>]*\saction="[^"]*\/(?:approve|reject)"/.test(html)) problems.push(`${what}: the page holds a decision form`);
  const bar = P.byClass(html, 'decide')[0];
  if (!bar) return [...problems, `${what}: the page has no decision bar`];
  const named = greyed(bar).map((b) => P.text(b));
  if (!named.some((t) => /^Reject/.test(t)) || !named.some((t) => /^Approve/.test(t))) problems.push(`${what}: the bar has no greyed Reject and Approve: ${JSON.stringify(named)}`);
  if (!reason(P.text(bar))) problems.push(`${what}: the bar does not say why deciding is off: ${JSON.stringify(P.text(bar))}`);
  return problems;
}

const refusedReason = (text: string) => /\bserve\b/i.test(text) && saysStartAgain(text) && !/not reachable/i.test(text);
const downReason = (text: string) => /not reachable/i.test(text);

test('PG-U2-01 (U2): refused: a pending change asked with ?decide=approve or ?decide=reject shows the off bar and no passphrase form', async () => {
  const id = await propose(4, 'pro');
  const problems: string[] = [];
  await inState('refused', async () => {
    for (const mode of ['approve', 'reject']) problems.push(...offBarProblems((await browser.open(id, `?decide=${mode}`)).html, `?decide=${mode}`, refusedReason));
  });
  assert.deepEqual(problems, []);
});

test('PG-U2-02 (U2): refused: an approval and a rejection posted anyway are answered "nothing was decided" and why; no attempt; both stay pending, and are approved and rejected as usual once serve accepts sessions again', async () => {
  const approveId = await propose(5, 'pro');
  const rejectId = await propose(6, 'pro');
  // The person opened the forms before the state began, and sends them after.
  const approving = await browser.open(approveId, '?decide=approve');
  const rejecting = await browser.open(rejectId, '?decide=reject');
  assert.ok(approving.digest && rejecting.digest, 'the forms, opened while deciding was on');
  const problems: string[] = [];
  await inState('refused', async () => {
    for (const [id, mode, form] of [
      [approveId, 'approve', { csrf: approving.csrf, digest: approving.digest, passphrase: PASSPHRASE }],
      [rejectId, 'reject', { csrf: rejecting.csrf, digest: rejecting.digest, passphrase: PASSPHRASE, message: 'Not now.' }],
    ] as const) {
      const path = browser.path(`/changes/${id}/${mode}`);
      const said = await answerTo(await browser.post(path, form), path);
      const at = notDecidedAt(said);
      if (at < 0) problems.push(`${mode}: the answer does not say that nothing was decided: ${JSON.stringify(said.slice(0, 600))}`);
      else if (!refusedReason(around(said, at))) problems.push(`${mode}: the answer does not say why beside it (serve must be started again): ${JSON.stringify(around(said, at))}`);
      problems.push(...stillWaiting(id, mode));
    }
    if ((await planOf(5)) !== 'free') problems.push('the row of the approval was written');
  });
  // Once the state is over, the same changes are decided as usual.
  const approved = await browser.decide(approveId, 'approve', PASSPHRASE);
  if (approved.status !== 303) problems.push(`approving after the state gave ${approved.status}`);
  if (recordOf(approveId).status !== 'applied') problems.push(`after the state the approval did not apply: ${recordOf(approveId).status} ${recordOf(approveId).statusReason ?? ''}`);
  if ((await planOf(5)) !== 'pro') problems.push('after the state the row was not written');
  const rejected = await browser.decide(rejectId, 'reject', PASSPHRASE);
  if (rejected.status !== 303 || recordOf(rejectId).status !== 'rejected') problems.push(`after the state the rejection gave ${rejected.status}, ${recordOf(rejectId).status}`);
  assert.deepEqual(problems, []);
});

test('PG-U2-03 (U2): not reachable: a pending change asked with ?decide=approve or ?decide=reject shows the off bar and no passphrase form', async () => {
  const id = await propose(7, 'pro');
  const problems: string[] = [];
  await inState('down', async () => {
    for (const mode of ['approve', 'reject']) problems.push(...offBarProblems((await browser.open(id, `?decide=${mode}`)).html, `?decide=${mode}`, downReason));
  });
  assert.deepEqual(problems, []);
});

test('PG-U2-04 (U2): not reachable: an approval posted anyway is answered "nothing was decided" and why; no attempt; the change stays pending and is approved as usual once the database is back', async () => {
  const id = await propose(8, 'pro');
  const approving = await browser.open(id, '?decide=approve');
  assert.ok(approving.digest, 'the form, opened while deciding was on');
  const problems: string[] = [];
  await inState('down', async () => {
    const path = browser.path(`/changes/${id}/approve`);
    const said = await answerTo(await browser.post(path, { csrf: approving.csrf, digest: approving.digest, passphrase: PASSPHRASE }), path);
    const at = notDecidedAt(said);
    if (at < 0) problems.push(`the answer does not say that nothing was decided: ${JSON.stringify(said.slice(0, 600))}`);
    else if (!downReason(around(said, at))) problems.push(`the answer does not say why beside it (the database is not reachable): ${JSON.stringify(around(said, at))}`);
    problems.push(...stillWaiting(id, 'approve'));
  });
  const approved = await browser.decide(id, 'approve', PASSPHRASE);
  if (approved.status !== 303) problems.push(`approving after the state gave ${approved.status}`);
  if (recordOf(id).status !== 'applied') problems.push(`after the state the approval did not apply: ${recordOf(id).status} ${recordOf(id).statusReason ?? ''}`);
  if ((await planOf(8)) !== 'pro') problems.push('after the state the row was not written');
  assert.deepEqual(problems, []);
});

// ---- U4: long values --------------------------------------------------------------------------------

test('PG-U4-01 (U4): a database reached through a Unix socket directory: the Database page lets the long value break inside its box at every width, and the sidebar names the engine and "socket", not the path', async () => {
  const dir = join(project, 'sock');
  const sockPort = await freePort();
  const socketDir = cluster.dir;
  const url = `postgres://${APP_OWNER}:${encodeURIComponent(APP_OWNER_PASSWORD)}@/app?host=${encodeURIComponent(socketDir)}&port=${cluster.port}`;
  const init = await runCli(
    ['init', '--dir', dir, '--role-prefix', 'sock', '--tables', 'public.customers', '--port', String(sockPort), '--approver', 'test reviewer', '--client', 'claude', '--client-config', join(project, 'sock.mcp.json'), '--apply'],
    { cwd: project, env: { CHOPMARK_DATABASE_URL: url, CHOPMARK_PASSPHRASE: PASSPHRASE } },
  );
  assert.equal(init.code, 0, unwrapped(init.stdout + init.stderr));
  const other = await startServer({ cwd: project, dir, port: sockPort });
  const problems: string[] = [];
  try {
    const person = await Browser.unlocked(sockPort, PASSPHRASE);
    const db = (await person.get(person.path('/database'))).text;
    const at = db.indexOf(socketDir, db.indexOf('class="facts'));
    assert.ok(at >= 0, `the Database page shows the socket directory ${socketDir} among its facts`);
    const chain = P.chainAt(db, at);
    const rules = P.parseCss(P.styleOf(db));
    for (const width of [390, 1440]) {
      if (!P.breaksLongWords(rules, chain, width)) problems.push(`${width} px: the value ${chain.map((n) => `<${n.name}${n.attrs.class ? ` class="${n.attrs.class}"` : ''}>`).slice(0, 3).join(' in ')} does not break a long value inside its box (no overflow-wrap:anywhere or word-break), so it is drawn over its neighbour`);
    }
    const inbox = (await person.get(person.path('/'))).text;
    const card = P.byClass(inbox, 'ws', 'a')[0] ?? '';
    const words = P.text(card);
    if (!/postgres/i.test(words) || !/\bsocket\b/i.test(words)) problems.push(`the sidebar card does not name the engine and the word "socket": ${JSON.stringify(words)}`);
    if (card.includes(socketDir)) problems.push('the sidebar card shows the socket path');
  } finally {
    await other.stop();
  }
  assert.deepEqual(problems, []);
});
