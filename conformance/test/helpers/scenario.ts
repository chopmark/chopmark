// One test file's world: a throwaway cluster, an application database, Chopmark
// set up with `init` and running with `serve` as separate processes, an agent
// (MCP client) and a person (browser). Everything is reached from outside.

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type pg from 'pg';
import { Agent, Browser, connectAgent, runCli, startServer, type RunningServer } from './chopmark.ts';
import { createAppDatabase, freePort, startCluster, type Cluster } from './cluster.ts';
import { FaultProxy } from './proxy.ts';

export const PASSPHRASE = 'tests approve with this passphrase';

export interface ScenarioOptions {
  schema: string;
  /** Run first, as the cluster's superuser, in the application database. */
  superuserSchema?: string;
  tables: string[];
  initArgs?: string[];
  serveEnv?: Record<string, string>;
  viaProxy?: boolean;
  logStatements?: boolean;
  /** Connect no agent: serve has not heard from one (design section 26.13, the first run). */
  noAgent?: boolean;
}

export interface Scenario {
  cluster: Cluster;
  appUrl: string;
  projectDir: string;
  dataDir: string;
  port: number;
  token: string;
  server: RunningServer;
  /** The agent, unless the scenario was started with `noAgent`. */
  agent: Agent;
  browser: Browser;
  /** The test's own session on the application database, as the cluster owner ("another session"). */
  db: pg.Client;
  proxy: FaultProxy | null;
  initOutput: string;
  stop(): Promise<void>;
}

export async function startScenario(options: ScenarioOptions): Promise<Scenario> {
  const cluster = await startCluster({ logStatements: options.logStatements });
  // What a failed start must close again: an open listener, child process or connection keeps
  // the test file's process alive after its tests have failed, and the run waits for it (P3-7).
  let proxy: FaultProxy | null = null;
  let server: RunningServer | undefined;
  let agent: Agent | undefined;
  let db: pg.Client | undefined;
  try {
    const appUrl = await createAppDatabase(cluster, 'app', options.schema, options.superuserSchema);
    let initUrl = appUrl;
    if (options.viaProxy) {
      proxy = new FaultProxy(cluster.port);
      const proxyPort = await proxy.start();
      initUrl = appUrl.replace(`:${cluster.port}/`, `:${proxyPort}/`);
    }
    const projectDir = join(cluster.dir, 'project');
    mkdirSync(projectDir, { recursive: true });
    const dataDir = join(projectDir, '.chopmark');
    const port = await freePort();
    const init = await runCli(
      [
        'init',
        '--dir',
        dataDir,
        '--tables',
        options.tables.join(','),
        '--port',
        String(port),
        '--approver',
        'test reviewer',
        '--client',
        'claude',
        '--client-config',
        join(projectDir, '.mcp.json'),
        '--apply',
        ...(options.initArgs ?? []),
      ],
      { cwd: projectDir, env: { CHOPMARK_DATABASE_URL: initUrl, CHOPMARK_PASSPHRASE: PASSPHRASE } },
    );
    assert.equal(init.code, 0, `init failed:\n${init.stdout}\n${init.stderr}`);
    const token = tokenFrom(projectDir);
    server = await startServer({ cwd: projectDir, dir: dataDir, port, env: options.serveEnv });
    agent = options.noAgent ? undefined : await connectAgent(server.base, token);
    db = await cluster.connect('app');
    const own = { db, proxy };
    const scenario: Scenario = {
      cluster,
      appUrl,
      projectDir,
      dataDir,
      port,
      token,
      server,
      agent: agent as Agent,
      browser: await Browser.unlocked(port, PASSPHRASE),
      db,
      proxy,
      initOutput: init.stdout,
      // Tests may replace the server and agent (restarts); stop whatever is current.
      stop: async () => {
        await scenario.agent?.close().catch(() => {});
        await scenario.server.stop();
        await own.db.end().catch(() => {});
        await own.proxy?.stop();
        cluster.stop();
      },
    };
    return scenario;
  } catch (error) {
    await agent?.close().catch(() => {});
    await server?.stop().catch(() => {});
    await db?.end().catch(() => {});
    await proxy?.stop().catch(() => {});
    cluster.stop();
    throw error;
  }
}

export function tokenFrom(projectDir: string): string {
  const config = JSON.parse(readFileSync(join(projectDir, '.mcp.json'), 'utf8'));
  const header: string = config.mcpServers.chopmark.headers.Authorization;
  return header.replace(/^Bearer /, '');
}

/**
 * One table in init's report, "Tables for the agent" (interface section 1): the
 * row's value (the actions the agent can propose, or "nothing ..."), and the lines
 * under the row joined into one text, with the line breaks of wrapping undone.
 */
export function reportOf(output: string, table: string): { status: string; text: string } {
  const lines = output.split('\n');
  const start = lines.indexOf('Tables for the agent');
  const at = lines.findIndex((line, i) => i > start && line.startsWith(`  ${table} `));
  if (start < 0 || at < 0) return { status: '', text: '' };
  const under: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (!line.startsWith('    ')) break;
    under.push(line.trim());
  }
  return { status: lines[at]!.slice(`  ${table} `.length).trim(), text: under.join(' ') };
}

/** Output with the line breaks of wrapped prose undone: each break and the indent after it become one space. */
export function unwrapped(output: string): string {
  return output.replace(/\n +/g, ' ');
}

/** The change files Chopmark keeps in its data directory. */
export function changeFiles(dataDir: string): any[] {
  const dir = join(dataDir, 'changes');
  return readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => JSON.parse(readFileSync(join(dir, name), 'utf8')));
}

/**
 * Every column of the given rows as Postgres sends it (the type's own output
 * text, the one text form of design section 14), read by the test's own
 * session, whose type parsers return the wire text unchanged.
 */
export async function rowsAsText(db: pg.Client, table: string, orderBy = 'id'): Promise<Record<string, string | null>[]> {
  const columns = await db.query(
    `SELECT a.attname FROM pg_attribute a WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
    [table],
  );
  const list = columns.rows.map((r: { attname: string }) => quote(r.attname)).join(', ');
  const result = await db.query(`SELECT ${list} FROM ${table} ORDER BY ${orderBy}`);
  return result.rows;
}

function quote(name: string): string {
  return '"' + name.replaceAll('"', '""') + '"';
}

/** Fails if any cell anywhere in a value is not a string or null. Cells live under keys named in `cellKeys`. */
export function assertCellsAreText(value: unknown, where: string): number {
  let count = 0;
  const visit = (v: unknown, path: string, inCells: boolean) => {
    if (inCells) {
      if (Array.isArray(v)) {
        v.forEach((x, i) => visit(x, `${path}[${i}]`, true));
        return;
      }
      if (v !== null && typeof v === 'object') {
        for (const [k, x] of Object.entries(v as Record<string, unknown>)) visit(x, `${path}.${k}`, true);
        return;
      }
      assert.ok(v === null || typeof v === 'string', `${where}: ${path} is ${typeof v} (${JSON.stringify(v)}), not a string or null`);
      count++;
      return;
    }
    if (Array.isArray(v)) v.forEach((x, i) => visit(x, `${path}[${i}]`, false));
    else if (v !== null && typeof v === 'object') {
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if (NOT_CELLS.has(k)) continue;
        visit(x, `${path}.${k}`, CELL_KEYS.has(k));
      }
    }
  };
  visit(value, '$', false);
  return count;
}

/** Keys whose values are Chopmark's own numbers and labels, never database values. */
const NOT_CELLS = new Set(['counts', 'limits', 'recovery', 'history', 'columns', 'shape']);

/** Keys under which Chopmark's outputs carry database values. */
export const CELL_KEYS = new Set(['rows', 'before', 'after', 'asked', 'key', 'afterKey', 'set', 'readBack', 'appliedRows', 'cells', 'changed', 'untouched']);
