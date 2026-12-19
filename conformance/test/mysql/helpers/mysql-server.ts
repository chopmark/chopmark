// A throwaway MySQL server for one test file (engines plan, sections 8.2 and 8.5).
//
// Started by hand from the mysqld binary with --no-defaults (Homebrew's my.cnf stays out),
// on a data directory of its own made with --initialize-insecure, never as a Homebrew or
// login service and never on Homebrew's own data directory. It listens on 127.0.0.1 on a
// port from 33200 to 33299 and on a Unix socket in its directory; the X plugin is off; the
// general log is on (a file and the table mysql.general_log); secure_file_priv is a folder
// of its own, so INTO OUTFILE and LOAD_FILE fail for want of privilege, not of a folder;
// performance_schema keeps the long statement history. root has no password and is reached
// only through the socket.
//
// The directory is named chopmark-test-*, under CHOPMARK_TEST_SCRATCH when that is set (the
// runner in this folder sets it), else the system's temporary folder, so the leftover checks
// find it. Everything is removed by stop(), and on process exit.
//
// The test's own connections (root, or any account) read every value as the exact text the
// server sent: binary strings (BINARY, VARBINARY, BLOB, BIT and any binary expression) as
// "\x" and lower-case hex, every other value as its UTF-8 text, NULL as null. Nothing is
// parsed into a number or a date.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import mysql from 'mysql2/promise';

export const MYSQLD = process.env.CHOPMARK_TEST_MYSQLD ?? '/opt/homebrew/bin/mysqld';
export const MYSQLBINLOG = process.env.CHOPMARK_TEST_MYSQLBINLOG ?? '/opt/homebrew/bin/mysqlbinlog';
export const TEMP_PREFIX = 'chopmark-test-';
export const FIRST_PORT = 33200;
export const LAST_PORT = 33299;

/** Where throwaway directories go. */
export function scratchBase(): string {
  const base = process.env.CHOPMARK_TEST_SCRATCH?.trim();
  return base ? base : tmpdir();
}

/**
 * A new empty chopmark-test-* directory. When the runner in this folder runs the tests, it
 * names a log file in CHOPMARK_TEST_MYSQL_RUN_LOG, and every directory made here is written
 * to it: the runner's leftover check looks only at those directories and at processes that
 * name them, never at another suite's (the Postgres suite uses the same prefix).
 */
export function scratchDir(): string {
  const base = scratchBase();
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, TEMP_PREFIX));
  const log = process.env.CHOPMARK_TEST_MYSQL_RUN_LOG;
  if (log) appendFileSync(log, dir + '\n');
  return dir;
}

/** Column types whose values are bytes when the column's character set is binary (63). */
const BINARY_CAPABLE = new Set([
  15, // VARCHAR
  16, // BIT
  249, // TINY_BLOB
  250, // MEDIUM_BLOB
  251, // LONG_BLOB
  252, // BLOB
  253, // VAR_STRING
  254, // STRING
  255, // GEOMETRY
]);
const BINARY_CHARSET = 63;

export type Cell = string | null;

interface Field {
  name: string;
  characterSet: number;
  columnType: number;
}

/** The exact text of one value: UTF-8 text, or "\x" and hex for a binary string, or null. */
function cellText(value: unknown, field: Field): Cell {
  if (value === null || value === undefined) return null;
  const bytes = value as Buffer;
  if (field.characterSet === BINARY_CHARSET && BINARY_CAPABLE.has(field.columnType)) return '\\x' + bytes.toString('hex');
  return bytes.toString('utf8');
}

export interface ExecResult {
  affectedRows: number;
  changedRows: number;
  insertId: number;
  info: string;
  warningStatus: number;
  serverStatus: number;
}

/** A connection of the test's own, every value read as exact text. */
export class TextConnection {
  readonly raw: mysql.Connection;
  /** The connection id (what PROCESSLIST and KILL use). */
  readonly id: number;
  /** The performance_schema thread id of this connection. */
  readonly threadId: string;

  constructor(raw: mysql.Connection, id: number, threadId: string) {
    this.raw = raw;
    this.id = id;
    this.threadId = threadId;
  }

  /** The result rows of one statement, each an array of cells, and the column names. */
  async query(sql: string): Promise<{ columns: string[]; rows: Cell[][] }> {
    const [rows, fields] = (await this.raw.query({ sql, rowsAsArray: true })) as unknown as [unknown[][], Field[]];
    if (!Array.isArray(fields)) throw new Error(`Not a statement that returns rows: ${sql.slice(0, 200)}`);
    return { columns: fields.map((f) => f.name), rows: rows.map((row) => row.map((v, i) => cellText(v, fields[i]!))) };
  }

  /** The rows of one statement as arrays of cells. */
  async rows(sql: string): Promise<Cell[][]> {
    return (await this.query(sql)).rows;
  }

  /** The rows of one statement as objects keyed by column name (names must be distinct). */
  async objects(sql: string): Promise<Record<string, Cell>[]> {
    const { columns, rows } = await this.query(sql);
    if (new Set(columns).size !== columns.length) throw new Error(`Columns with the same name in: ${sql.slice(0, 200)}`);
    return rows.map((row) => Object.fromEntries(columns.map((c, i) => [c, row[i]!])));
  }

  /** The one value of a statement that returns exactly one row of one column. */
  async value(sql: string): Promise<Cell> {
    const { rows } = await this.query(sql);
    if (rows.length !== 1 || rows[0]!.length !== 1) throw new Error(`Expected one row of one column, got ${rows.length} rows: ${sql.slice(0, 200)}`);
    return rows[0]![0]!;
  }

  /** Runs one statement that returns no rows (or several, on a connection that allows them). */
  async exec(sql: string): Promise<ExecResult> {
    const [result] = (await this.raw.query(sql)) as unknown as [ExecResult | ExecResult[]];
    const last = Array.isArray(result) ? (result[result.length - 1] as ExecResult) : result;
    return last;
  }

  /** The warnings of the last statement: [level, code, message]. */
  async warnings(): Promise<Cell[][]> {
    return this.rows('SHOW WARNINGS');
  }

  end(): Promise<void> {
    return this.raw.end().catch(() => {});
  }
}

export interface ConnectOptions {
  user: string;
  password?: string;
  database?: string;
  multipleStatements?: boolean;
  /** Connect over TCP to 127.0.0.1 with TLS checked against the server's ca.pem, instead of the socket. */
  tls?: boolean;
  /** Another socket path (a proxy in front of the server, for example). */
  socketPath?: string;
}

const typeCast = (field: { buffer(): Buffer | null }) => field.buffer();

export async function textConnection(options: mysql.ConnectionOptions): Promise<TextConnection> {
  const raw = await mysql.createConnection({
    ...options,
    // The handshake carries a collation number of one byte; the session's results are set to utf8mb4 below.
    charset: 'UTF8MB4_0900_AI_CI',
    typeCast: typeCast as unknown as mysql.ConnectionOptions['typeCast'],
    supportBigNumbers: true,
    bigNumberStrings: true,
    dateStrings: true,
    connectTimeout: 20_000,
  });
  raw.on('error', () => {});
  const [ids] = (await raw.query({ sql: 'SELECT CONNECTION_ID(), PS_CURRENT_THREAD_ID()', rowsAsArray: true })) as unknown as [Buffer[][]];
  const conn = new TextConnection(raw, Number(ids[0]![0]!.toString()), ids[0]![1]!.toString());
  // The test's own sessions read and write in UTC, with every text in utf8mb4.
  await conn.exec("SET time_zone = '+00:00', character_set_results = utf8mb4");
  return conn;
}

export interface MysqlServerOptions {
  /** Extra mysqld options, as on its command line (for example "--sql-mode=", "--default-time-zone=+05:30"). */
  args?: string[];
}

export interface MysqlServer {
  /** The chopmark-test-* directory that holds everything of this server. */
  dir: string;
  dataDir: string;
  port: number;
  socket: string;
  /** The certificate authority the server made for itself at initialisation. */
  caPem: string;
  /** secure_file_priv. */
  filesDir: string;
  generalLog: string;
  slowLog: string;
  errorLog: string;
  /** The options the server runs with now (beyond the fixed ones). */
  args: string[];
  pid(): number;
  /** A connection as root over the socket, several statements allowed. */
  root(database?: string): Promise<TextConnection>;
  /** A connection as an account, over the socket by default. */
  connect(options: ConnectOptions): Promise<TextConnection>;
  /** Stops mysqld as a crash would (SIGKILL), then starts it again on the same directory and port. */
  crashAndRestart(): Promise<void>;
  /** A clean stop (SIGTERM), then a start, with other options or (newServerUuid) auto.cnf removed so @@server_uuid changes. */
  restart(options?: { args?: string[]; newServerUuid?: boolean }): Promise<void>;
  /** Stops the server (SIGKILL) and removes its directory. */
  stop(): Promise<void>;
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

/** A port from 33200 to 33299 that nothing listens on now, tried from a random start. */
export async function freeMysqlPort(): Promise<number> {
  const span = LAST_PORT - FIRST_PORT + 1;
  const start = Math.floor(Math.random() * span);
  for (let i = 0; i < span; i++) {
    const port = FIRST_PORT + ((start + i) % span);
    if (await portFree(port)) return port;
  }
  throw new Error(`No free port from ${FIRST_PORT} to ${LAST_PORT}.`);
}

function fixedArgs(dir: string, port: number): string[] {
  return [
    '--no-defaults',
    `--datadir=${join(dir, 'data')}`,
    `--port=${port}`,
    '--bind-address=127.0.0.1',
    `--socket=${join(dir, 'mysql.sock')}`,
    '--mysqlx=0',
    `--pid-file=${join(dir, 'mysqld.pid')}`,
    `--log-error=${join(dir, 'error.log')}`,
    '--general-log=1',
    `--general-log-file=${join(dir, 'general.log')}`,
    `--slow-query-log-file=${join(dir, 'slow.log')}`,
    '--log-output=FILE,TABLE',
    `--secure-file-priv=${join(dir, 'files')}`,
    '--performance-schema-consumer-events-statements-history-long=ON',
    '--skip-name-resolve',
    '--innodb-redo-log-capacity=16M',
    '--max-connections=200',
  ];
}

function errorTail(dir: string): string {
  const path = join(dir, 'error.log');
  if (!existsSync(path)) return '(no error log)';
  return readFileSync(path, 'utf8').split('\n').filter((l) => /ERROR|\[Server\] Can't|Address already in use/.test(l)).slice(-8).join('\n');
}

async function waitForSocket(dir: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 60_000;
  let exited = false;
  child.once('exit', () => (exited = true));
  for (;;) {
    if (exited) throw new Error(`mysqld stopped while starting:\n${errorTail(dir)}`);
    if (existsSync(join(dir, 'mysql.sock'))) {
      try {
        const c = await mysql.createConnection({ socketPath: join(dir, 'mysql.sock'), user: 'root', connectTimeout: 2000 });
        await c.query('SELECT 1');
        await c.end();
        return;
      } catch {
        // not ready yet
      }
    }
    if (Date.now() > deadline) throw new Error(`mysqld did not start within 60 seconds:\n${errorTail(dir)}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

function exitOf(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolveExit) => child.once('exit', () => resolveExit()));
}

/** Starts a throwaway server. */
export async function startMysql(options: MysqlServerOptions = {}): Promise<MysqlServer> {
  const dir = scratchDir();
  try {
    mkdirSync(join(dir, 'files'));
    // Once in a while, on a loaded machine, the initialising mysqld ends on a signal with nothing
    // in its log; a second try on a fresh data directory has always worked.
    for (let attempt = 1; ; attempt++) {
      const init = spawnSync(
        MYSQLD,
        ['--no-defaults', '--initialize-insecure', `--datadir=${join(dir, 'data')}`, `--log-error=${join(dir, 'init.log')}`, '--innodb-redo-log-capacity=16M'],
        { stdio: 'ignore', timeout: 120_000 },
      );
      if (init.status === 0) break;
      const log = existsSync(join(dir, 'init.log')) ? readFileSync(join(dir, 'init.log'), 'utf8') : '';
      if (attempt === 1 && init.status === null) {
        rmSync(join(dir, 'data'), { recursive: true, force: true });
        continue;
      }
      throw new Error(`mysqld --initialize-insecure failed (${init.status ?? init.signal}):\n${log.split('\n').filter((l) => /ERROR/.test(l)).join('\n')}`);
    }
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  let args = options.args ?? [];
  let port = 0;
  let child: ChildProcess | null = null;
  let entry: { child: ChildProcess; dir: string } | null = null;

  const launch = async (): Promise<void> => {
    child = spawn(MYSQLD, [...fixedArgs(dir, port), ...args], { stdio: 'ignore' });
    entry = { child, dir };
    live.add(entry);
    await waitForSocket(dir, child);
  };

  for (let attempt = 0; ; attempt++) {
    port = await freeMysqlPort();
    try {
      await launch();
      break;
    } catch (error) {
      if (entry) live.delete(entry);
      if (child) {
        (child as ChildProcess).kill('SIGKILL');
        await exitOf(child);
      }
      if (attempt < 4 && /Address already in use|Can't start server/.test(String(error))) continue;
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }

  const stopChild = async (signal: NodeJS.Signals): Promise<void> => {
    const c = child!;
    if (c.exitCode === null && c.signalCode === null) c.kill(signal);
    const timer = setTimeout(() => c.kill('SIGKILL'), 30_000);
    await exitOf(c);
    clearTimeout(timer);
    if (entry) live.delete(entry);
  };

  let stopped = false;
  const server: MysqlServer = {
    dir,
    dataDir: join(dir, 'data'),
    port,
    socket: join(dir, 'mysql.sock'),
    caPem: join(dir, 'data', 'ca.pem'),
    filesDir: join(dir, 'files'),
    generalLog: join(dir, 'general.log'),
    slowLog: join(dir, 'slow.log'),
    errorLog: join(dir, 'error.log'),
    get args() {
      return args;
    },
    pid: () => Number(readFileSync(join(dir, 'mysqld.pid'), 'utf8').trim()),
    root: (database?: string) =>
      textConnection({ socketPath: join(dir, 'mysql.sock'), user: 'root', database, multipleStatements: true }),
    connect: (o: ConnectOptions) =>
      o.tls
        ? textConnection({
            host: '127.0.0.1',
            port,
            user: o.user,
            password: o.password,
            database: o.database,
            multipleStatements: o.multipleStatements ?? false,
            ssl: { ca: readFileSync(join(dir, 'data', 'ca.pem')), rejectUnauthorized: true, checkServerIdentity: () => undefined },
          })
        : textConnection({
            socketPath: o.socketPath ?? join(dir, 'mysql.sock'),
            user: o.user,
            password: o.password,
            database: o.database,
            multipleStatements: o.multipleStatements ?? false,
          }),
    crashAndRestart: async () => {
      await stopChild('SIGKILL');
      await launch();
    },
    restart: async (o = {}) => {
      await stopChild('SIGTERM');
      if (o.args) args = o.args;
      if (o.newServerUuid) unlinkSync(join(dir, 'data', 'auto.cnf'));
      await launch();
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

/** An identifier in backticks, inner backticks doubled. */
export function ident(name: string): string {
  return '`' + name.replaceAll('`', '``') + '`';
}

/** A string literal for the test's own SQL (backslashes and quotes escaped; the server's default sql_mode reads backslashes). */
export function literal(text: string): string {
  return "'" + text.replaceAll('\\', '\\\\').replaceAll("'", "''").replaceAll('\u0000', '\\0') + "'";
}
