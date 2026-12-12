// A throwaway Postgres cluster for one test file: its own temporary directory,
// a random port on 127.0.0.1, password (SCRAM) logins over TCP, removed afterwards.
// The cluster owner is used only to create the test schema and to act as
// "another session"; Chopmark never connects as it.

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';

export const PG_BIN = process.env.CHOPMARK_TEST_PG_BIN ?? '/opt/homebrew/opt/postgresql@16/bin';
export const TEMP_PREFIX = 'chopmark-test-';
const OWNER = 'owner';
const OWNER_PASSWORD = 'owner-password-for-tests';

const identity = (value: string) => value;
/** The test's own connections also take every value as text. */
export const textTypes = { getTypeParser: () => identity } as unknown as pg.CustomTypesConfig;

export function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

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
  let started = false;
  let settings = '';
  for (let attempt = 0; attempt < 5 && !started; attempt++) {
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
      ...(options.settings ?? []).map((setting) => `-c ${setting}`),
    ].join(' ');
    const result = spawnSync(join(PG_BIN, 'pg_ctl'), ['-D', data, '-l', logFile, '-w', '-t', '60', '-o', settings, 'start'], { stdio: 'ignore' });
    started = result.status === 0;
  }
  if (!started) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error('Could not start a throwaway Postgres cluster.');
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
