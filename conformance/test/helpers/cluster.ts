// A throwaway Postgres cluster for one test file: its own temporary directory,
// a random port on 127.0.0.1, password (SCRAM) logins over TCP, removed afterwards.
// The cluster owner is used only to create the test schema and to act as
// "another session"; Chopmark never connects as it.

import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import pg from 'pg';
import { freePort } from './ports.ts';

export const PG_BIN = process.env.CHOPMARK_TEST_PG_BIN ?? '/opt/homebrew/opt/postgresql@16/bin';
export const TEMP_PREFIX = 'chopmark-test-';

/**
 * The major version of the Postgres in PG_BIN, read once from `postgres --version`. A test
 * whose subject does not exist before some version is skipped there by design, with a reason
 * that names the version (`skipBefore`); a test of something a version does differently has
 * its own expectation for each version.
 */
export const PG_MAJOR = Number(/(\d+)/.exec(execFileSync(join(PG_BIN, 'postgres'), ['--version'], { encoding: 'utf8' }))![1]);

/** A test's `skip` option: the reason, when the server is older than `major`; else false. */
export function skipBefore(major: number, what: string): string | false {
  return PG_MAJOR < major ? `Postgres ${PG_MAJOR} has no ${what} (added in ${major})` : false;
}

// Capture for the refactor's proof (tools/prove-refactor.mjs, cases REF-1 and REF-3). Only when
// CHOPMARK_TEST_CAPTURE names a directory: every cluster then logs every statement and every
// session's start and end (the default log line prefix is kept, so tests that read the log
// read it as before), and just before a cluster is removed its log and the files under its
// directory (not Postgres's data directory) are copied to <capture>/<test file>/cluster-<n>/.
// With the variable unset nothing here runs. The variable is read when a cluster starts;
// CHOPMARK_TEST_CAPTURE_NAME, when set, names the folder instead of the test file.
const CAPTURE_SETTINGS = ['-c log_statement=all', '-c log_connections=on', '-c log_disconnections=on'];
// Files larger than this are not copied (and are listed in too-large.txt); logs are always copied.
const CAPTURE_MAX_FILE = 64 * 1024 * 1024;
let clustersStarted = 0;

function captureCluster(root: string, dir: string, index: number): void {
  const name = process.env.CHOPMARK_TEST_CAPTURE_NAME?.trim() || basename(process.argv[1] ?? 'unknown');
  const target = join(root, name, `cluster-${index}`);
  try {
    mkdirSync(join(target, 'files'), { recursive: true });
    // Each path's kind and permission bits, since a copy need not keep them.
    const modes: string[] = [];
    const copy = (from: string, to: string, relative: string) => {
      // Postgres's own data directories (the cluster's, a standby's) are not copied.
      if (existsSync(join(from, 'PG_VERSION'))) return;
      for (const name of readdirSync(from).sort()) {
        if (from === dir && name === 'data') continue;
        const source = join(from, name);
        const path = relative ? `${relative}/${name}` : name;
        const info = lstatSync(source);
        const kind = info.isDirectory() ? 'dir' : info.isFile() ? 'file' : info.isSymbolicLink() ? 'link' : 'other';
        modes.push(`${(info.mode & 0o7777).toString(8).padStart(4, '0')} ${kind} ${path}`);
        if (info.isDirectory()) {
          mkdirSync(join(to, name), { recursive: true });
          copy(source, join(to, name), path);
        } else if (info.isFile() && (info.size <= CAPTURE_MAX_FILE || name.endsWith('.log'))) {
          copyFileSync(source, join(to, name));
        } else if (info.isFile()) {
          tooLarge.push(path);
        }
      }
    };
    const tooLarge: string[] = [];
    copy(dir, join(target, 'files'), '');
    writeFileSync(join(target, 'modes.txt'), modes.join('\n') + '\n');
    if (tooLarge.length > 0) writeFileSync(join(target, 'too-large.txt'), tooLarge.join('\n') + '\n');
  } catch (error) {
    writeFileSync(join(target, 'capture-error.txt'), String(error));
  }
}
const OWNER = 'owner';
const OWNER_PASSWORD = 'owner-password-for-tests';

const identity = (value: string) => value;
/** The test's own connections also take every value as text. */
export const textTypes = { getTypeParser: () => identity } as unknown as pg.CustomTypesConfig;

// The ports the helpers and tests pick: reserved for the test process (helpers/ports.ts).
export { freePort };

export interface Cluster {
  dir: string;
  port: number;
  logFile: string;
  url(user: string, password: string, database: string): string;
  ownerUrl(database?: string): string;
  /** A connection as the cluster owner, with text-only values. */
  connect(database?: string, user?: string, password?: string): Promise<pg.Client>;
  /**
   * Stops the server as a crash would (immediate mode: no shutdown checkpoint, so the
   * next start runs crash recovery, which empties unlogged tables) and starts it again
   * on the same port with the same settings.
   */
  crashAndRestart(): void;
  stop(): void;
}

const running = new Set<Cluster>();
process.on('exit', () => {
  for (const cluster of running) cluster.stop();
});

/**
 * `hba` lines are put before the ones initdb wrote (the first matching line
 * decides), for example to let one role log in with another method.
 */
export async function startCluster(options: { logStatements?: boolean; settings?: string[]; hba?: string[] } = {}): Promise<Cluster> {
  const dir = mkdtempSync(join(tmpdir(), TEMP_PREFIX));
  const captureIndex = ++clustersStarted;
  const capture = process.env.CHOPMARK_TEST_CAPTURE?.trim() ?? '';
  const data = join(dir, 'data');
  const pwfile = join(dir, 'pw');
  writeFileSync(pwfile, OWNER_PASSWORD + '\n', { mode: 0o600 });
  execFileSync(join(PG_BIN, 'initdb'), ['-D', data, '-U', OWNER, `--pwfile=${pwfile}`, '--auth-local=trust', '--auth-host=scram-sha-256', '-E', 'UTF8', '--locale=C', '--no-sync'], {
    stdio: 'ignore',
  });
  if (options.hba && options.hba.length > 0) {
    const hba = join(data, 'pg_hba.conf');
    writeFileSync(hba, options.hba.join('\n') + '\n' + readFileSync(hba, 'utf8'));
  }
  const logFile = join(dir, 'postgres.log');
  let port = 0;
  let settings = '';
  // The port is reserved for this process (freePort), so only a program outside the tests can
  // have taken it since. Postgres then says so in its log, and the helper picks again, at most
  // five times. Any other failure to start is reported at once, with what Postgres wrote.
  const taken: number[] = [];
  for (;;) {
    port = await freePort();
    settings = [
      `-p ${port}`,
      `-k ${dir}`,
      '-c listen_addresses=127.0.0.1',
      '-c fsync=off',
      '-c full_page_writes=off',
      '-c shared_buffers=16MB',
      '-c max_connections=80',
      '-c log_min_messages=warning',
      options.logStatements ? '-c log_statement=all' : '',
      ...(capture ? CAPTURE_SETTINGS : []),
      ...(options.settings ?? []).map((setting) => `-c ${setting}`),
    ].join(' ');
    const logged = existsSync(logFile) ? statSync(logFile).size : 0;
    const result = spawnSync(join(PG_BIN, 'pg_ctl'), ['-D', data, '-l', logFile, '-w', '-t', '60', '-o', settings, 'start'], { stdio: 'ignore' });
    if (result.status === 0) break;
    const said = existsSync(logFile) ? readFileSync(logFile).subarray(logged).toString('utf8') : '';
    if (/could not bind IPv[46] (address|socket)[^\n]*: Address already in use/.test(said) && taken.length + 1 < 5) {
      taken.push(port);
      continue;
    }
    rmSync(dir, { recursive: true, force: true });
    const before = taken.length > 0 ? ` (the ports picked before, ${taken.join(', ')}, were in use)` : '';
    throw new Error(`Could not start a throwaway Postgres cluster on port ${port}${before}:\n${said.trim() || '(its log is empty)'}`);
  }
  let stopped = false;
  const cluster: Cluster = {
    dir,
    port,
    logFile,
    url: (user, password, database) => `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@127.0.0.1:${port}/${database}`,
    ownerUrl: (database = 'postgres') => cluster.url(OWNER, OWNER_PASSWORD, database),
    connect: async (database = 'postgres', user = OWNER, password = OWNER_PASSWORD) => {
      const client = new pg.Client({ connectionString: cluster.url(user, password, database), types: textTypes });
      client.on('error', () => {});
      await client.connect();
      await client.query("SET TimeZone = 'UTC'; SET DateStyle = 'ISO, YMD'; SET IntervalStyle = 'iso_8601'; SET bytea_output = 'hex'; SET extra_float_digits = 3");
      return client;
    },
    crashAndRestart: () => {
      const stopped = spawnSync(join(PG_BIN, 'pg_ctl'), ['-D', data, '-m', 'immediate', '-w', '-t', '30', 'stop'], { stdio: 'ignore' });
      if (stopped.status !== 0) throw new Error('Could not stop the throwaway cluster in immediate mode.');
      const again = spawnSync(join(PG_BIN, 'pg_ctl'), ['-D', data, '-l', logFile, '-w', '-t', '60', '-o', settings, 'start'], { stdio: 'ignore' });
      if (again.status !== 0) throw new Error(`Could not start the throwaway cluster again on port ${port}.`);
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      running.delete(cluster);
      if (existsSync(join(data, 'postmaster.pid'))) {
        spawnSync(join(PG_BIN, 'pg_ctl'), ['-D', data, '-m', 'immediate', '-w', '-t', '30', 'stop'], { stdio: 'ignore' });
      }
      if (capture) captureCluster(capture, dir, captureIndex);
      rmSync(dir, { recursive: true, force: true });
    },
  };
  running.add(cluster);
  return cluster;
}

export const APP_OWNER = 'app_owner';
export const APP_OWNER_PASSWORD = 'app-owner-password';

/**
 * Creates a database owned by a non-superuser role that can create roles (as a
 * database owner usually is), and runs the schema SQL as that role. `superuserSql`,
 * when given, runs first in the new database as the cluster owner (for what only a
 * superuser may create, such as an operator class or an access method).
 */
export async function createAppDatabase(cluster: Cluster, database: string, schemaSql: string, superuserSql?: string): Promise<string> {
  const owner = await cluster.connect();
  try {
    const exists = await owner.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [APP_OWNER]);
    if (exists.rowCount === 0) await owner.query(`CREATE ROLE ${APP_OWNER} LOGIN CREATEROLE PASSWORD '${APP_OWNER_PASSWORD}'`);
    await owner.query(`CREATE DATABASE ${database} OWNER ${APP_OWNER}`);
  } finally {
    await owner.end();
  }
  if (superuserSql) {
    const superuser = await cluster.connect(database);
    try {
      await superuser.query(superuserSql);
    } finally {
      await superuser.end();
    }
  }
  const app = await cluster.connect(database, APP_OWNER, APP_OWNER_PASSWORD);
  try {
    await app.query(schemaSql);
  } finally {
    await app.end();
  }
  return cluster.url(APP_OWNER, APP_OWNER_PASSWORD, database);
}
