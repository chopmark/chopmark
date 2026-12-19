// One MongoDB test file's world, as the Postgres and MySQL scenarios make theirs: a throwaway
// one-member replica set, an application database `shop`, Chopmark set up with `init` and
// running with `serve` as separate processes, an agent (MCP client), a person (browser), and
// the test's own `owner` connection as "another session", every document read as its exact
// bytes. Everything is reached from outside.
//
// How Chopmark reaches the server (ASSUMPTIONS.md, A1 to A3):
//   mongodb://owner:<password>@127.0.0.1:<port>/shop?authSource=admin
// an unencrypted connection to this machine being allowed (plan 7.2, row 17). With viaProxy
// the port is the fault proxy's, in front of the server.

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { Agent, Browser, connectAgent, runCli, startServer, waitFor, type CliResult, type RunningServer } from '../../helpers/chopmark.ts';
import { PASSPHRASE, tokenFrom } from '../../helpers/scenario.ts';
import { decode, doc, encode, get, i32, plain, str, type Field, type Value } from './bson.ts';
import { OWNER, OWNER_PASSWORD, startMongo, type MongoOptions, type MongoServer } from './mongo-server.ts';
import { MongoProxy } from './proxy.ts';
import { TestMongo } from './wire.ts';

export { PASSPHRASE, tokenFrom };
export { changeFiles, reportOf, unwrapped } from '../../helpers/scenario.ts';

export const DATABASE = 'shop';
/** The accounts init makes with the default --role-prefix (A2). */
export const READER = 'chopmark_reader';
export const WRITER = 'chopmark_writer';
/** The marker collections, in the application database (A4). */
export const APPLIED = 'chopmark.applied';
export const INSTALLATION = 'chopmark.installation';

/** A port for serve that is free now, outside the owner's demo range and the MongoDB range. */
export function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => {
        if ((port >= 7400 && port <= 7499) || (port >= 27200 && port <= 27299)) freePort().then(resolvePort, reject);
        else resolvePort(port);
      });
    });
  });
}

export function ownerUrl(port: number, o: { user?: string; password?: string; database?: string; query?: string; host?: string } = {}): string {
  const user = encodeURIComponent(o.user ?? OWNER);
  const password = encodeURIComponent(o.password ?? OWNER_PASSWORD);
  const query = o.query ?? 'authSource=admin';
  return `mongodb://${user}:${password}@${o.host ?? '127.0.0.1'}:${port}/${encodeURIComponent(o.database ?? DATABASE)}${query ? `?${query}` : ''}`;
}

export interface CollectionSpec {
  name: string;
  /** Documents, as fields (written by the kit's BSON writer) or as exact bytes. */
  docs?: (Field[] | Buffer)[];
  /** Options of the create command (capped, validator, timeseries, clusteredIndex, viewOn, ...). */
  create?: Field[];
  /** Index specifications for createIndexes. */
  indexes?: Field[][];
}

export async function createCollections(owner: TestMongo, collections: CollectionSpec[], database = DATABASE): Promise<void> {
  for (const c of collections) {
    await owner.run(database, [['create', str(c.name)], ...(c.create ?? [])]);
    if (c.indexes?.length) await owner.run(database, [['createIndexes', str(c.name)], ['indexes', { t: 'array', v: c.indexes.map((f) => doc(...f)) }]]);
    if (c.docs?.length) await owner.insertRaw(database, c.name, c.docs.map((d) => (Buffer.isBuffer(d) ? d : encode(d))));
  }
}

export interface InitOptions {
  dir?: string;
  tables: string[];
  port?: number;
  url: string;
  args?: string[];
  env?: Record<string, string>;
  clientConfig?: string | null;
  timeoutMs?: number;
}

/** Runs chopmark init as the person would, with --apply (A2). */
export function runInit(projectDir: string, o: InitOptions): Promise<CliResult> {
  const client = o.clientConfig === null ? [] : ['--client', 'claude', '--client-config', join(projectDir, o.clientConfig ?? '.mcp.json')];
  return runCli(
    ['init', '--dir', o.dir ?? join(projectDir, '.chopmark'), '--tables', o.tables.join(','), ...(o.port === undefined ? [] : ['--port', String(o.port)]), '--approver', 'test reviewer', ...client, '--apply', ...(o.args ?? [])],
    { cwd: projectDir, env: { CHOPMARK_DATABASE_URL: o.url, CHOPMARK_PASSPHRASE: PASSPHRASE, ...(o.env ?? {}) }, timeoutMs: o.timeoutMs },
  );
}

export interface MongoScenarioOptions {
  collections: CollectionSpec[];
  /** Collections for init's --tables, with their database: shop.orders. */
  tables: string[];
  initArgs?: string[];
  serveEnv?: Record<string, string>;
  viaProxy?: boolean;
  server?: MongoOptions;
  noAgent?: boolean;
}

export interface MongoScenario {
  mongo: MongoServer;
  /** The test's own connection as `owner` (root): "another session". */
  owner: TestMongo;
  appUrl: string;
  projectDir: string;
  dataDir: string;
  port: number;
  token: string;
  server: RunningServer;
  agent: Agent;
  browser: Browser;
  proxy: MongoProxy | null;
  initOutput: string;
  serveEnv: Record<string, string>;
  stop(): Promise<void>;
}

export async function startMongoScenario(o: MongoScenarioOptions): Promise<MongoScenario> {
  const mongo = await startMongo(o.server);
  let proxy: MongoProxy | null = null;
  let owner: TestMongo | null = null;
  try {
    owner = await mongo.owner();
    await createCollections(owner, o.collections);
    if (o.viaProxy) {
      proxy = new MongoProxy(mongo.port);
      await proxy.start();
    }
    const appUrl = ownerUrl(proxy ? proxy.port : mongo.port);
    const projectDir = join(mongo.dir, 'project');
    mkdirSync(projectDir, { recursive: true });
    const dataDir = join(projectDir, '.chopmark');
    const port = await freePort();
    const init = await runInit(projectDir, { tables: o.tables, port, url: appUrl, args: o.initArgs });
    assert.equal(init.code, 0, `init failed:\n${init.stdout}\n${init.stderr}`);
    const token = tokenFrom(projectDir);
    const serveEnv = o.serveEnv ?? {};
    const server = await startServer({ cwd: projectDir, dir: dataDir, port, env: serveEnv });
    const agent = o.noAgent ? (undefined as unknown as Agent) : await connectAgent(server.base, token);
    const s: MongoScenario = {
      mongo,
      owner,
      appUrl,
      projectDir,
      dataDir,
      port,
      token,
      server,
      agent,
      browser: await Browser.unlocked(port, PASSPHRASE),
      proxy,
      initOutput: init.stdout,
      serveEnv,
      stop: async () => {
        await s.agent?.close().catch(() => {});
        await s.server.stop();
        await s.owner.close();
        await proxy?.stop();
        await mongo.stop();
      },
    };
    return s;
  } catch (error) {
    await owner?.close();
    await proxy?.stop();
    await mongo.stop();
    throw error;
  }
}

export async function restartServe(s: MongoScenario, env?: Record<string, string>): Promise<void> {
  await s.agent?.close().catch(() => {});
  await s.server.stop();
  if (env) s.serveEnv = env;
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port, env: s.serveEnv });
  s.agent = await connectAgent(s.server.base, s.token);
  s.browser = await Browser.unlocked(s.port, PASSPHRASE);
}

export async function approve(s: MongoScenario, changeId: string): Promise<any> {
  const response = await s.browser.decide(changeId, 'approve', PASSPHRASE);
  assert.equal(response.status, 303, `approving gave ${response.status}: ${response.text.slice(0, 300)}`);
  return s.agent.call('status', { change_id: changeId });
}

export function finalStatus(s: MongoScenario, changeId: string, timeoutMs = 60_000): Promise<any> {
  return waitFor(
    'a final status',
    async () => {
      const status = await s.agent.call('status', { change_id: changeId });
      return status.status === 'unknown' || status.status === 'approved' ? undefined : status;
    },
    timeoutMs,
  );
}

export function statuses(status: { history: { status: string }[] }): string[] {
  return status.history.map((h) => h.status);
}

export function readConfig(dataDir: string): any {
  return JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8'));
}

export function writeConfig(dataDir: string, config: unknown): void {
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
}

export async function serveRefuses(projectDir: string, dataDir: string, port: number, env: Record<string, string> = {}): Promise<CliResult> {
  const result = await runCli(['serve', '--dir', dataDir, '--port', String(port)], { cwd: projectDir, env, timeoutMs: 30_000 }).catch((error: Error) => ({ code: -1, stdout: '', stderr: String(error) }));
  if (result.code === -1) assert.fail(`serve started and kept running: ${result.stderr.slice(0, 600)}`);
  return result;
}

// ---- what is in the database ------------------------------------------------------------

/** Every document of a collection, as exact bytes, in _id order. */
export async function allDocs(owner: TestMongo, collection: string): Promise<Buffer[]> {
  return owner.findRaw(DATABASE, collection, [], [['sort', doc(['_id', i32(1)])]]);
}

/** One document's exact bytes, by `_id`. */
export async function docBytes(owner: TestMongo, collection: string, id: Value): Promise<Buffer | null> {
  return owner.byId(DATABASE, collection, id);
}

/** The marker documents (A4), decoded, optionally of one change. */
export async function markers(owner: TestMongo, changeId?: string): Promise<Field[][]> {
  const found = await owner.findRaw(DATABASE, APPLIED, changeId ? [['_id', str(changeId)]] : []);
  return found.map(decode);
}

/** Transactions open on the server now (serverStatus.transactions.currentOpen). */
export async function openTransactions(owner: TestMongo): Promise<number> {
  const s = await owner.run('admin', [['serverStatus', i32(1)]]);
  const t = get(s, 'transactions');
  return t && t.t === 'doc' ? Number(plain(get(t.v, 'currentOpen'))) : -1;
}

/** The operations a user ran, from the profiler (level 2 must be on: profile()). */
export async function profiled(owner: TestMongo, user: string): Promise<Field[][]> {
  const found = await owner.findRaw(DATABASE, 'system.profile', [['user', str(`${user}@admin`)]]);
  return found.map(decode);
}

export async function profile(owner: TestMongo, level: 0 | 2): Promise<void> {
  await owner.run(DATABASE, [['profile', i32(level)]]);
}

/** The oplog entries of the application database's collection since a time (for "nothing was written"). */
export async function oplogCount(owner: TestMongo, collection: string): Promise<number> {
  return owner.count('local', 'oplog.rs', [['ns', str(`${DATABASE}.${collection}`)]]);
}

/**
 * How many committed transactions inserted this change's marker: oplog entries of a
 * transaction (applyOps) holding an insert into shop."chopmark.applied" with that _id. "Written
 * once" on MongoDB is exactly one (a transaction's writes are one oplog entry when small).
 */
export async function markerCommits(owner: TestMongo, changeId: string): Promise<number> {
  return owner.count('local', 'oplog.rs', [['o.applyOps', doc(['$elemMatch', doc(['ns', str(`${DATABASE}.${APPLIED}`)], ['o._id', str(changeId)])])]]);
}

/** Runs an update of one document by the owner, outside any transaction. */
export async function ownerSet(owner: TestMongo, collection: string, id: Value, set: Field[]): Promise<void> {
  await owner.run(DATABASE, [['update', str(collection)], ['updates', { t: 'array', v: [doc(['q', doc(['_id', id])], ['u', doc(['$set', doc(...set)])])] }]]);
}

/** The agent's JSON answer as text, for checks of key order (JSON.parse keeps it for non-number keys). */
export async function rawAnswer(agent: Agent, tool: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
  return agent.raw(tool, args);
}
