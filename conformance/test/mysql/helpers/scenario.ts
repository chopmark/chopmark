// One MySQL test file's world, as the Postgres scenario makes one (../../helpers/scenario.ts):
// a throwaway MySQL server, an application database `app`, Chopmark set up with `init` and
// running with `serve` as separate processes, an agent (MCP client) and a person (browser),
// and the test's own root session as "another session". Everything is reached from outside.
//
// How Chopmark reaches the server (engines plan, section 6.4; ASSUMPTIONS.md, A1 to A4):
//   socket (default)  mysql://app_owner:<password>@localhost/app?socket=<absolute path>
//   tls               mysql://app_owner:<password>@127.0.0.1:<port>/app?ssl-mode=VERIFY_CA&ssl-ca=<the server's ca.pem>
// With viaProxy, the socket is the fault proxy's, in front of the server's own socket.
//
// init runs as `app_owner`, an account the test makes as a database owner would be (ALL
// PRIVILEGES ON *.* WITH GRANT OPTION, at host '%'), never as root, so that what init grants
// and creates is its own doing.

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { Agent, Browser, connectAgent, runCli, startServer, waitFor, type CliResult, type RunningServer } from '../../helpers/chopmark.ts';
import { PASSPHRASE, tokenFrom } from '../../helpers/scenario.ts';
import { startMysql, type MysqlServer, type TextConnection } from './mysql-server.ts';
import { MysqlProxy } from './proxy.ts';

export { PASSPHRASE, tokenFrom };
export { assertCellsAreText, CELL_KEYS, changeFiles, reportOf, unwrapped } from '../../helpers/scenario.ts';

export const DATABASE = 'app';
export const APP_OWNER = 'app_owner';
export const APP_OWNER_PASSWORD = 'app-owner-password-for-tests';
/** The accounts init makes with the default --role-prefix. */
export const READER = 'chopmark_reader';
export const WRITER = 'chopmark_writer';

/** A port for serve that is free now, outside the owner's demo range (7400 to 7499) and the MySQL range. */
export function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => {
        if ((port >= 7400 && port <= 7499) || (port >= 33200 && port <= 33299)) freePort().then(resolvePort, reject);
        else resolvePort(port);
      });
    });
  });
}

export type Channel = 'socket' | 'tls';

/** The owner's connection string for init, over the socket (the server's, or another such as a proxy's) or over verified TLS. */
export function ownerUrl(mysql: MysqlServer, options: { channel?: Channel; socketPath?: string; user?: string; password?: string; database?: string } = {}): string {
  const user = encodeURIComponent(options.user ?? APP_OWNER);
  const password = encodeURIComponent(options.password ?? APP_OWNER_PASSWORD);
  const database = encodeURIComponent(options.database ?? DATABASE);
  if ((options.channel ?? 'socket') === 'tls') {
    return `mysql://${user}:${password}@127.0.0.1:${mysql.port}/${database}?ssl-mode=VERIFY_CA&ssl-ca=${encodeURIComponent(mysql.caPem)}`;
  }
  return `mysql://${user}:${password}@localhost/${database}?socket=${encodeURIComponent(options.socketPath ?? mysql.socket)}`;
}

/**
 * Makes the application database and the owner account, then runs `schema` as root in it
 * (several statements in one string are fine; a trigger or routine body is one statement and
 * needs no DELIMITER). `rootFirst`, when given, runs as root before the database exists.
 */
export async function createAppDatabase(mysql: MysqlServer, schema: string, options: { database?: string; rootFirst?: string } = {}): Promise<void> {
  const database = options.database ?? DATABASE;
  const root = await mysql.root();
  try {
    if (options.rootFirst) await root.exec(options.rootFirst);
    await root.exec(`CREATE DATABASE \`${database}\``);
    const owners = await root.rows(`SELECT 1 FROM mysql.user WHERE user = '${APP_OWNER}' AND host = '%'`);
    if (owners.length === 0) {
      await root.exec(`CREATE USER '${APP_OWNER}'@'%' IDENTIFIED WITH caching_sha2_password BY '${APP_OWNER_PASSWORD}'`);
      await root.exec(`GRANT ALL PRIVILEGES ON *.* TO '${APP_OWNER}'@'%' WITH GRANT OPTION`);
    }
    await root.exec(`USE \`${database}\``);
    try {
      if (schema.trim()) await root.exec(schema);
    } catch (error) {
      throw new Error(`fixture SQL failed: ${(error as Error).message}`);
    }
  } finally {
    await root.end();
  }
}

export interface InitOptions {
  /** The data directory (default <project>/.chopmark). */
  dir?: string;
  tables: string[];
  port?: number;
  url: string;
  args?: string[];
  env?: Record<string, string>;
  /** Write an MCP client file at <project>/<name> (default .mcp.json; null: none). */
  clientConfig?: string | null;
  timeoutMs?: number;
}

/** Runs chopmark init as the person would, with --apply. */
export function runInit(projectDir: string, options: InitOptions): Promise<CliResult> {
  const client = options.clientConfig === null ? [] : ['--client', 'claude', '--client-config', join(projectDir, options.clientConfig ?? '.mcp.json')];
  return runCli(
    [
      'init',
      '--dir',
      options.dir ?? join(projectDir, '.chopmark'),
      '--tables',
      options.tables.join(','),
      ...(options.port === undefined ? [] : ['--port', String(options.port)]),
      '--approver',
      'test reviewer',
      ...client,
      '--apply',
      ...(options.args ?? []),
    ],
    { cwd: projectDir, env: { CHOPMARK_DATABASE_URL: options.url, CHOPMARK_PASSPHRASE: PASSPHRASE, ...(options.env ?? {}) }, timeoutMs: options.timeoutMs },
  );
}

export interface MysqlScenarioOptions {
  /** SQL run as root in the database `app`. */
  schema: string;
  /** SQL run as root before the database is made (accounts, global settings). */
  rootFirst?: string;
  /** Tables for init's --tables, named with their database: app.customers. */
  tables: string[];
  initArgs?: string[];
  serveEnv?: Record<string, string>;
  /** Chopmark reaches the server through the fault proxy (a Unix socket in the test's directory). */
  viaProxy?: boolean;
  channel?: Channel;
  /** Extra mysqld options. */
  serverArgs?: string[];
  /** Connect no agent. */
  noAgent?: boolean;
}

export interface MysqlScenario {
  mysql: MysqlServer;
  /** The connection string init was given. */
  appUrl: string;
  projectDir: string;
  dataDir: string;
  /** serve's port. */
  port: number;
  token: string;
  server: RunningServer;
  agent: Agent;
  browser: Browser;
  /** The test's own root session over the server's socket ("another session"), every value as exact text. */
  db: TextConnection;
  proxy: MysqlProxy | null;
  initOutput: string;
  serveEnv: Record<string, string>;
  stop(): Promise<void>;
}

export async function startMysqlScenario(options: MysqlScenarioOptions): Promise<MysqlScenario> {
  const mysql = await startMysql({ args: options.serverArgs });
  let proxy: MysqlProxy | null = null;
  try {
    await createAppDatabase(mysql, options.schema, { rootFirst: options.rootFirst });
    const channel = options.channel ?? 'socket';
    if (options.viaProxy) {
      if (channel !== 'socket') throw new Error('The fault proxy reads the protocol, so it is used over the socket only.');
      proxy = new MysqlProxy(join(mysql.dir, 'proxy.sock'), mysql.socket);
      await proxy.start();
    }
    const appUrl = ownerUrl(mysql, { channel, socketPath: proxy?.path });
    const projectDir = join(mysql.dir, 'project');
    mkdirSync(projectDir, { recursive: true });
    const dataDir = join(projectDir, '.chopmark');
    const port = await freePort();
    const init = await runInit(projectDir, { tables: options.tables, port, url: appUrl, args: options.initArgs });
    assert.equal(init.code, 0, `init failed:\n${init.stdout}\n${init.stderr}`);
    const token = tokenFrom(projectDir);
    const serveEnv = options.serveEnv ?? {};
    const server = await startServer({ cwd: projectDir, dir: dataDir, port, env: serveEnv });
    const agent = options.noAgent ? (undefined as unknown as Agent) : await connectAgent(server.base, token);
    const db = await mysql.root();
    const scenario: MysqlScenario = {
      mysql,
      appUrl,
      projectDir,
      dataDir,
      port,
      token,
      server,
      agent,
      browser: await Browser.unlocked(port, PASSPHRASE),
      db,
      proxy,
      initOutput: init.stdout,
      serveEnv,
      stop: async () => {
        await scenario.agent?.close().catch(() => {});
        await scenario.server.stop();
        await scenario.db.end();
        await proxy?.stop();
        await mysql.stop();
      },
    };
    return scenario;
  } catch (error) {
    await proxy?.stop();
    await mysql.stop();
    throw error;
  }
}

/** Stops serve and starts it again on the same directory and port (with other limits, if given), with a new agent and browser. */
export async function restartServe(s: MysqlScenario, env?: Record<string, string>): Promise<void> {
  await s.agent?.close().catch(() => {});
  await s.server.stop();
  if (env) s.serveEnv = env;
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port, env: s.serveEnv });
  s.agent = await connectAgent(s.server.base, s.token);
  s.browser = await Browser.unlocked(s.port, PASSPHRASE);
}

/** Approves a change as a person would and returns its status as the agent reads it. */
export async function approve(s: MysqlScenario, changeId: string): Promise<any> {
  const response = await s.browser.decide(changeId, 'approve', PASSPHRASE);
  assert.equal(response.status, 303, `approving gave ${response.status}: ${response.text.slice(0, 300)}`);
  return s.agent.call('status', { change_id: changeId });
}

/** Waits until the change has left "approved" and "unknown", and returns its status. */
export function finalStatus(s: MysqlScenario, changeId: string, timeoutMs = 30_000): Promise<any> {
  return waitFor(
    'a final status',
    async () => {
      const status = await s.agent.call('status', { change_id: changeId });
      return status.status === 'unknown' || status.status === 'approved' ? undefined : status;
    },
    timeoutMs,
  );
}

/** The statuses of a change's history, in order. */
export function statuses(status: { history: { status: string }[] }): string[] {
  return status.history.map((h) => h.status);
}

/** The configuration file, parsed. */
export function readConfig(dataDir: string): any {
  return JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8'));
}

export function writeConfig(dataDir: string, config: unknown): void {
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
}

/**
 * Runs serve where it is expected to refuse to start: the result once it exits, or a failure
 * naming what it printed when it starts and keeps running.
 */
export async function serveRefuses(projectDir: string, dataDir: string, port: number, env: Record<string, string> = {}): Promise<CliResult> {
  const result = await runCli(['serve', '--dir', dataDir, '--port', String(port)], { cwd: projectDir, env, timeoutMs: 20_000 }).catch((error: Error) => ({
    code: -1,
    stdout: '',
    stderr: String(error),
  }));
  if (result.code === -1) assert.fail(`serve started and kept running: ${result.stderr.slice(0, 600)}`);
  return result;
}

/** The value of one query parameter of a connection string in the configuration. */
export function urlParameter(url: string, name: string): string | null {
  return new URL(url).searchParams.get(name);
}
