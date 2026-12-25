// MCP clients that give a name, for client-name.test.ts and mysql/client-name.test.ts (rulings
// R-CN-1 to R-CN-4): each is a client of its own, over plain HTTP, all with the one agent token.
//
// A client of the 2025 revisions gives its name on `initialize`. When serve's answer carries an
// Mcp-Session-Id, the client sends it on every later request, as the protocol asks; when there is
// none, it sends none. So these clients hold for a serve with sessions and for one without.

import assert from 'node:assert/strict';
import { httpMcp } from './bridge.ts';
import type { Browser } from './chopmark.ts';
import { changeFiles } from './scenario.ts';

/** What these helpers need of a scenario, on either engine. */
export interface Place {
  port: number;
  token: string;
  dataDir: string;
  browser: Browser;
}

export interface Reply {
  status: number;
  session: string | undefined;
  json: any;
}

let lastId = 0;

/** One request with the agent token. `headers` adds to the usual ones. */
export async function request(at: { port: number; token: string }, method: string, params: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const r = await httpMcp(at.port, at.token, JSON.stringify({ jsonrpc: '2.0', id: ++lastId, method, params }), headers);
  const session = r.headers['mcp-session-id'];
  return { status: r.status, session: Array.isArray(session) ? session[0] : session, json: r.text.startsWith('{') ? JSON.parse(r.text) : null };
}

/** The params of an `initialize`; with no name, the client gives none. */
export function introduction(name: string | undefined): any {
  return { protocolVersion: '2025-11-25', capabilities: {}, ...(name === undefined ? {} : { clientInfo: { name, version: '1' } }) };
}

/** `_meta` of the 2026-07-28 revision; with no name, the request gives none. */
export function modernMeta(name?: string): any {
  return {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
    ...(name === undefined ? {} : { 'io.modelcontextprotocol/clientInfo': { name, version: '1' } }),
  };
}

/** The text of a tool's answer, which must not be a refusal. */
export function answered(r: Reply): string {
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(r.json.result && !r.json.result.isError, JSON.stringify(r.json));
  return r.json.result.content[0].text;
}

/** A client of the 2025 revisions, which gives its name once, when it connects. */
export class NamedClient {
  readonly at: { port: number; token: string };
  readonly name: string | undefined;
  /** The session serve gave it, when serve gives any. */
  session: string | undefined;

  constructor(at: { port: number; token: string }, name: string | undefined) {
    this.at = at;
    this.name = name;
  }

  static async connect(at: { port: number; token: string }, name: string | undefined): Promise<NamedClient> {
    const client = new NamedClient(at, name);
    await client.initialize();
    return client;
  }

  async initialize(): Promise<void> {
    const r = await request(this.at, 'initialize', introduction(this.name));
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.result.serverInfo.name, 'chopmark');
    this.session = r.session;
    const said = await httpMcp(this.at.port, this.at.token, JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), this.headers());
    assert.equal(said.status, 202, said.text);
  }

  headers(): Record<string, string> {
    return { 'MCP-Protocol-Version': '2025-11-25', ...(this.session === undefined ? {} : { 'Mcp-Session-Id': this.session }) };
  }

  tool(name: string, args: unknown, meta?: unknown): Promise<Reply> {
    return request(this.at, 'tools/call', { name, arguments: args, ...(meta === undefined ? {} : { _meta: meta }) }, this.headers());
  }

  /** Proposes a change, or an undo, without saying its name again; gives the change's id. */
  async propose(args: unknown, tool: 'propose' | 'propose_undo' = 'propose'): Promise<string> {
    return JSON.parse(answered(await this.tool(tool, args))).change_id;
  }
}

/** The record of a change in the data directory. */
export function recordOf(at: Place, id: string): any {
  const record = changeFiles(at.dataDir).find((c) => c.id === id);
  assert.ok(record, `no record of ${id}`);
  return record;
}

/**
 * The names a change's page gives for the agent that proposed it. The sidebar is left out: it shows
 * the client heard last, whoever proposed the change (ruling R-CN-3).
 */
export function namesOnPage(html: string): string[] {
  const page = withoutSidebar(html);
  return [...page.matchAll(/<span class="mono an">([\s\S]*?)<\/span>/g)].map((m) => m[1]!);
}

export function withoutSidebar(html: string): string {
  const page = html.replace(/<a class="side-agent"[\s\S]*?<\/a>/g, '');
  assert.notEqual(page, html, 'the page has the sidebar\'s agent block');
  return page;
}

/** A change is recorded and shown under exactly this name (plain letters, digits and dashes). */
export async function assertNamed(at: Place, id: string, name: string, what: string): Promise<void> {
  assert.equal(recordOf(at, id).agentName, name, `${what}: the name on the record`);
  const { html, status } = await at.browser.open(id);
  assert.equal(status, 200);
  const names = namesOnPage(html);
  assert.ok(names.length > 0, `${what}: the page names no agent`);
  assert.deepEqual([...new Set(names)], [name], `${what}: the names on the page`);
}

/**
 * A change is recorded with no name, and its page says "the agent", as it does today for a change
 * whose client gave none (ruling R-CN-2). `others`: names that must be nowhere on it but in the sidebar.
 */
export async function assertUnnamed(at: Place, id: string, others: string[], what: string): Promise<void> {
  const record = recordOf(at, id);
  assert.ok(!('agentName' in record), `${what}: the record has the name ${JSON.stringify(record.agentName)}`);
  const { html, status } = await at.browser.open(id);
  assert.equal(status, 200);
  assert.deepEqual(namesOnPage(html), [], `${what}: the page names an agent`);
  const page = withoutSidebar(html);
  assert.ok(page.includes('Reason from the agent</div>'), `${what}: the reason is "the agent"'s`);
  assert.ok(page.includes('<b>The agent</b> proposed this change'), `${what}: the Timeline says "The agent"`);
  for (const other of others) assert.ok(!page.includes(other), `${what}: the page holds ${other}`);
}

/**
 * Ruling R-CN-1, for a change of a client that gave its name when it connected: under its own name
 * when serve gave the client a session, and else under its own name or none. Never under a name of
 * `others`.
 */
export async function assertOwnOrNone(at: Place, id: string, client: { name: string | undefined; session?: string | undefined }, others: string[], what: string): Promise<void> {
  const recorded = recordOf(at, id).agentName;
  assert.ok(!others.includes(recorded), `${what}: proposed by ${client.name}, recorded as ${recorded}`);
  if (client.name !== undefined && (client.session !== undefined || recorded !== undefined)) await assertNamed(at, id, client.name, what);
  else await assertUnnamed(at, id, others, what);
}
