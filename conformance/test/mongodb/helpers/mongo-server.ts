// Throwaway MongoDB servers for one test file (engines plan, sections 8.3 and 8.4).
//
// `mongod` comes from CHOPMARK_TEST_MONGO_BIN (the folder that holds it, or its own path). No
// server is downloaded or installed by anything here (the owner decides how MongoDB gets onto
// this machine, plan 8.4). Without the variable, every file that needs a server skips with
// NEEDS_SERVER.
//
// Each server: a chopmark-test-mongo-* directory of its own (under CHOPMARK_TEST_SCRATCH when
// set, else the system's temporary folder), a key file made for it, a port from 27200 to
// 27299 on 127.0.0.1, its Unix socket in its own directory, a one-member replica set "rs0"
// (or a standalone server, or a member of a three-member set), and the first user, `owner`
// with the root role and SCRAM-SHA-256 only, made through the localhost exception.
//
// Cleanup touches only what this process made: it kills only the children it spawned (by
// their process objects, never by a name or a pattern: matching processes by a shared prefix
// once killed another suite's servers), and removes only the directories it created. Every
// directory made is appended to the file named by CHOPMARK_TEST_MONGO_RUN_LOG, so the runner's
// leftover check (run-mongo.mjs) looks at exactly those.

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { arr, doc, i32, plain, get, str, type Field } from './bson.ts';
import { TestMongo } from './wire.ts';

export const NEEDS_SERVER = 'needs a MongoDB server (engines plan 8.4)';
/** For `describe(name, { skip: SKIP_WITHOUT_SERVER }, ...)`: false when a server binary is given. */
export const SKIP_WITHOUT_SERVER: string | false = process.env.CHOPMARK_TEST_MONGO_BIN?.trim() ? false : NEEDS_SERVER;

export const TEMP_PREFIX = 'chopmark-test-mongo-';
export const FIRST_PORT = 27200;
export const LAST_PORT = 27299;
export const REPLICA_SET = 'rs0';
export const OWNER = 'owner';
export const OWNER_PASSWORD = 'owner-password-for-tests';

/** The mongod binary: CHOPMARK_TEST_MONGO_BIN, a folder holding it or its own path. */
export function mongodPath(): string {
  const given = process.env.CHOPMARK_TEST_MONGO_BIN?.trim();
  if (!given) throw new Error(NEEDS_SERVER);
  return existsSync(given) && statSync(given).isDirectory() ? join(given, 'mongod') : given;
}

export function scratchBase(): string {
  const base = process.env.CHOPMARK_TEST_SCRATCH?.trim();
  return base ? base : tmpdir();
}

/** A new empty chopmark-test-mongo-* directory, logged for the runner's leftover check. */
export function scratchDir(): string {
  const base = scratchBase();
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, TEMP_PREFIX));
  const log = process.env.CHOPMARK_TEST_MONGO_RUN_LOG;
  if (log) appendFileSync(log, dir + '\n');
  return dir;
}

const live = new Set<{ child: ChildProcess; dir: string }>();
process.on('exit', () => {
  for (const entry of live) {
    try {
      entry.child.kill('SIGKILL');
    } catch {
      // gone
    }
    rmSync(entry.dir, { recursive: true, force: true });
  }
});

function portFree(port: number): Promise<boolean> {
  return new Promise((resolveFree) => {
    const probe = createServer();
    probe.once('error', () => resolveFree(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolveFree(true)));
  });
}

/** A port from 27200 to 27299 that nothing listens on now, tried from a random start. */
export async function freeMongoPort(avoid: number[] = []): Promise<number> {
  const span = LAST_PORT - FIRST_PORT + 1;
  const start = Math.floor(Math.random() * span);
  for (let i = 0; i < span; i++) {
    const port = FIRST_PORT + ((start + i) % span);
    if (!avoid.includes(port) && (await portFree(port))) return port;
  }
  throw new Error(`No free port from ${FIRST_PORT} to ${LAST_PORT}.`);
}

function exitOf(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((r) => child.once('exit', () => r()));
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((r) => {
    const s = netConnect({ host: '127.0.0.1', port }, () => {
      s.destroy();
      r(true);
    });
    s.once('error', () => r(false));
  });
}

export interface MongoOptions {
  /** A one-member replica set (default), or a standalone server. */
  replicaSet?: boolean;
  /** Extra mongod options, as on its command line (for example "--setParameter", "transactionLifetimeLimitSeconds=5"). */
  args?: string[];
  /** Serve TLS only, with this certificate and key (PEM files), and this authority for clients. */
  tls?: { cert: string; key: string; ca: string };
  /** Make no user (for tests of the localhost exception itself). */
  noOwner?: boolean;
}

export interface MongoServer {
  dir: string;
  port: number;
  host: string;
  /** "rs0", or null for a standalone server. */
  replicaSet: string | null;
  socketPath: string;
  logPath: string;
  pid(): number;
  /** A connection as `owner` (root), every document as its exact bytes. */
  owner(): Promise<TestMongo>;
  connect(user: string, password: string, authSource?: string): Promise<TestMongo>;
  version(): Promise<string>;
  /** Stops mongod as a crash would (SIGKILL), then starts it again on the same directory and port. */
  crashAndRestart(): Promise<void>;
  /** A clean stop, then a start with other options. */
  restart(args?: string[]): Promise<void>;
  /** Stops it (SIGKILL) and removes its directory. */
  stop(): Promise<void>;
}

function keyFile(dir: string): string {
  const path = join(dir, 'key');
  writeFileSync(path, randomBytes(48).toString('base64') + '\n', { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

function fixedArgs(dir: string, port: number, key: string | null, replicaSet: string | null, tls?: MongoOptions['tls']): string[] {
  const out = ['--dbpath', join(dir, 'db'), '--port', String(port), '--bind_ip', '127.0.0.1', '--unixSocketPrefix', dir, '--logpath', join(dir, 'mongod.log'), '--pidfilepath', join(dir, 'mongod.pid')];
  if (replicaSet) out.push('--replSet', replicaSet);
  if (key) out.push('--keyFile', key);
  else out.push('--auth');
  // Clients give no certificate of their own (Chopmark logs in with SCRAM over verified TLS).
  if (tls) out.push('--tlsMode', 'requireTLS', '--tlsCertificateKeyFile', join(dir, 'server.pem'), '--tlsCAFile', tls.ca, '--tlsAllowConnectionsWithoutCertificates');
  return out;
}

/** Starts one mongod in its directory and waits for its port. */
async function launch(dir: string, port: number, args: string[]): Promise<ChildProcess> {
  const child = spawn(mongodPath(), args, { stdio: 'ignore' });
  const entry = { child, dir };
  live.add(entry);
  child.once('exit', () => live.delete(entry));
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`mongod stopped while starting:\n${tail(join(dir, 'mongod.log'))}`);
    if (await portOpen(port)) return child;
    if (Date.now() > deadline) throw new Error(`mongod did not start within 60 seconds:\n${tail(join(dir, 'mongod.log'))}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

function tail(path: string): string {
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').slice(-12).join('\n') : '(no log)';
}

/** Waits until the member at `port` says it is the writable primary. */
export async function waitForPrimary(m: TestMongo, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hello = await m.send('admin', [['hello', i32(1)]]);
    if (plain(get(hello, 'isWritablePrimary')) === true) return;
    if (Date.now() > deadline) throw new Error('no writable primary');
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** Makes the first user through the localhost exception. */
async function makeOwner(port: number, tls?: MongoOptions['tls']): Promise<void> {
  const m = await TestMongo.connect({ port, noAuth: true, tls: tls ? { ca: readFileSync(tls.ca), servername: 'localhost' } : undefined });
  try {
    await m.run('admin', [['createUser', str(OWNER)], ['pwd', str(OWNER_PASSWORD)], ['roles', arr(str('root'))], ['mechanisms', arr(str('SCRAM-SHA-256'))]]);
  } finally {
    await m.close();
  }
}

export async function startMongo(options: MongoOptions = {}): Promise<MongoServer> {
  const dir = scratchDir();
  mkdirSync(join(dir, 'db'));
  const replicaSet = options.replicaSet === false ? null : REPLICA_SET;
  const key = replicaSet ? keyFile(dir) : null;
  if (options.tls) writeFileSync(join(dir, 'server.pem'), readFileSync(options.tls.cert, 'utf8') + readFileSync(options.tls.key, 'utf8'), { mode: 0o600 });
  let args = options.args ?? [];
  let port = 0;
  let child: ChildProcess | null = null;
  for (let attempt = 0; ; attempt++) {
    port = await freeMongoPort();
    try {
      child = await launch(dir, port, [...fixedArgs(dir, port, key, replicaSet, options.tls), ...args]);
      break;
    } catch (error) {
      if (attempt < 4 && /Address already in use/.test(String(error))) continue;
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }
  const tlsClient = options.tls ? { ca: readFileSync(options.tls.ca), servername: 'localhost' } : undefined;
  try {
    if (replicaSet) {
      const m = await TestMongo.connect({ port, noAuth: true, tls: tlsClient });
      try {
        await m.run('admin', [['replSetInitiate', doc(['_id', str(replicaSet)], ['members', arr(doc(['_id', i32(0)], ['host', str(`127.0.0.1:${port}`)]))])]]);
        await waitForPrimary(m);
      } finally {
        await m.close();
      }
    }
    if (!options.noOwner) await makeOwner(port, options.tls);
  } catch (error) {
    child!.kill('SIGKILL');
    await exitOf(child!);
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }

  const stopChild = async (signal: NodeJS.Signals) => {
    const c = child!;
    if (c.exitCode === null && c.signalCode === null) c.kill(signal);
    const timer = setTimeout(() => c.kill('SIGKILL'), 30_000);
    await exitOf(c);
    clearTimeout(timer);
  };
  const relaunch = async () => {
    child = await launch(dir, port, [...fixedArgs(dir, port, key, replicaSet, options.tls), ...args]);
    if (replicaSet) {
      const m = await TestMongo.connect({ port, user: OWNER, password: OWNER_PASSWORD, tls: tlsClient });
      try {
        await waitForPrimary(m);
      } finally {
        await m.close();
      }
    }
  };
  let stopped = false;
  const server: MongoServer = {
    dir,
    port,
    host: '127.0.0.1',
    replicaSet,
    socketPath: join(dir, `mongodb-${port}.sock`),
    logPath: join(dir, 'mongod.log'),
    pid: () => child!.pid!,
    owner: () => TestMongo.connect({ port, user: OWNER, password: OWNER_PASSWORD, tls: tlsClient }),
    connect: (user, password, authSource = 'admin') => TestMongo.connect({ port, user, password, authSource, tls: tlsClient }),
    version: async () => {
      const m = await server.owner();
      try {
        return String(plain(get(await m.run('admin', [['buildInfo', i32(1)]]), 'version')));
      } finally {
        await m.close();
      }
    },
    crashAndRestart: async () => {
      await stopChild('SIGKILL');
      await relaunch();
    },
    restart: async (newArgs?: string[]) => {
      await stopChild('SIGTERM');
      if (newArgs) args = newArgs;
      await relaunch();
    },
    stop: async () => {
      if (stopped) return;
      stopped = true;
      await stopChild('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return server;
}

export interface ReplicaSet {
  members: { port: number; dir: string }[];
  /** The port of the member that is primary now. */
  primaryPort(): Promise<number>;
  /** Asks the primary to step down for `seconds`, and waits for another to be primary. */
  stepDown(seconds?: number): Promise<number>;
  owner(port: number): Promise<TestMongo>;
  stop(): Promise<void>;
}

/** A replica set of `n` members on this machine, one key file, the first member preferred as primary. */
export async function startReplicaSet(n = 3, args: string[] = []): Promise<ReplicaSet> {
  const root = scratchDir();
  const key = keyFile(root);
  const members: { port: number; dir: string; child: ChildProcess }[] = [];
  const ports: number[] = [];
  try {
    for (let i = 0; i < n; i++) {
      const dir = join(root, `m${i}`);
      mkdirSync(join(dir, 'db'), { recursive: true });
      const port = await freeMongoPort(ports);
      ports.push(port);
      const child = await launch(dir, port, [...fixedArgs(dir, port, key, REPLICA_SET), ...args]);
      members.push({ port, dir, child });
    }
    const m = await TestMongo.connect({ port: ports[0]!, noAuth: true });
    try {
      const list = members.map((x, i) => doc(['_id', i32(i)], ['host', str(`127.0.0.1:${x.port}`)], ['priority', i32(i === 0 ? 2 : 1)]));
      await m.run('admin', [['replSetInitiate', doc(['_id', str(REPLICA_SET)], ['members', arr(...list)])]]);
      await waitForPrimary(m);
    } finally {
      await m.close();
    }
    await makeOwner(ports[0]!);
  } catch (error) {
    for (const x of members) x.child.kill('SIGKILL');
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  const owner = (port: number) => TestMongo.connect({ port, user: OWNER, password: OWNER_PASSWORD });
  const set: ReplicaSet = {
    members: members.map(({ port, dir }) => ({ port, dir })),
    primaryPort: async () => {
      for (const x of members) {
        const m = await owner(x.port).catch(() => null);
        if (!m) continue;
        try {
          if (plain(get(await m.send('admin', [['hello', i32(1)]]), 'isWritablePrimary')) === true) return x.port;
        } finally {
          await m.close();
        }
      }
      throw new Error('no primary');
    },
    stepDown: async (seconds = 60) => {
      const before = await set.primaryPort();
      const m = await owner(before);
      try {
        await m.send('admin', [['replSetStepDown', i32(seconds)], ['force', { t: 'bool', v: true }]] as Field[]);
      } catch {
        // the primary closes connections when it steps down
      }
      const deadline = Date.now() + 60_000;
      for (;;) {
        const now = await set.primaryPort().catch(() => before);
        if (now !== before) return now;
        if (Date.now() > deadline) throw new Error('no new primary');
        await new Promise((r) => setTimeout(r, 300));
      }
    },
    owner,
    stop: async () => {
      for (const x of members) {
        x.child.kill('SIGKILL');
        await exitOf(x.child);
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
  return set;
}

export { doc, str, i32 };
