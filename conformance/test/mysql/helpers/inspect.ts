// What the test reads from the server with its own root connection, never through Chopmark:
// rows as exact text, checksums, the marker table, open transactions and locks, the
// statements that reached the server (performance_schema and the general log), a snapshot
// of everything a probe could change. Assertions in the tests are made on these.

import { readdirSync } from 'node:fs';
import { ident, type Cell, type TextConnection } from './mysql-server.ts';

/** "app.t" or ["app", "t"] as a quoted name. */
export function qualified(table: string | [string, string]): string {
  const [schema, name] = Array.isArray(table) ? table : splitTable(table);
  return `${ident(schema)}.${ident(name)}`;
}

function splitTable(table: string): [string, string] {
  const dot = table.indexOf('.');
  if (dot < 0) throw new Error(`Name the table with its database: ${table}`);
  return [table.slice(0, dot), table.slice(dot + 1)];
}

/** The columns of a table in order, invisible ones included. */
export async function columnsOf(db: TextConnection, table: string | [string, string]): Promise<string[]> {
  const [schema, name] = Array.isArray(table) ? table : splitTable(table);
  const rows = await db.rows(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ${hexText(schema)} AND TABLE_NAME = ${hexText(name)} ORDER BY ORDINAL_POSITION`,
  );
  if (rows.length === 0) throw new Error(`No columns found for ${schema}.${name}`);
  return rows.map((r) => r[0]!);
}

/**
 * Every column of every row of a table (invisible columns included), as the exact text the
 * server sends, ordered by `orderBy` (a column name, default the first column).
 */
export async function rowsAsText(db: TextConnection, table: string | [string, string], orderBy?: string): Promise<Record<string, Cell>[]> {
  const columns = await columnsOf(db, table);
  const list = columns.map(ident).join(', ');
  return db.objects(`SELECT ${list} FROM ${qualified(table)} ORDER BY ${ident(orderBy ?? columns[0]!)}`);
}

/** The same rows as arrays, in column order. */
export async function rowArrays(db: TextConnection, table: string | [string, string], orderBy?: string): Promise<Cell[][]> {
  const columns = await columnsOf(db, table);
  return db.rows(`SELECT ${columns.map(ident).join(', ')} FROM ${qualified(table)} ORDER BY ${ident(orderBy ?? columns[0]!)}`);
}

/** A text as a SQL expression that cannot be misread: CONVERT(X'<hex of its UTF-8 bytes>' USING utf8mb4). */
export function hexText(text: string): string {
  return `CONVERT(X'${Buffer.from(text, 'utf8').toString('hex')}' USING utf8mb4)`;
}

/** CHECKSUM TABLE ... EXTENDED: the server's own checksum of every row. */
export async function checksum(db: TextConnection, table: string | [string, string]): Promise<string> {
  const rows = await db.rows(`CHECKSUM TABLE ${qualified(table)} EXTENDED`);
  if (rows.length !== 1 || rows[0]![1] === null) throw new Error(`No checksum for ${String(table)}: ${JSON.stringify(rows)}`);
  return rows[0]![1]!;
}

export interface Marker {
  change_id: string;
  digest: string;
  approver: string;
  applied_at: string;
}

/** The rows of chopmark.applied (all, or one change's). */
export async function markers(db: TextConnection, changeId?: string): Promise<Marker[]> {
  const where = changeId === undefined ? '' : ` WHERE change_id = ${hexText(changeId)}`;
  return (await db.objects(`SELECT change_id, digest, approver, applied_at FROM chopmark.applied${where} ORDER BY change_id`)) as unknown as Marker[];
}

/** Connections of an account now (from PROCESSLIST, which root sees whole). */
export async function sessionsOf(db: TextConnection, user: string): Promise<{ id: string; command: string; state: Cell; info: Cell }[]> {
  return (await db.objects(
    `SELECT CAST(ID AS CHAR) AS id, COMMAND AS command, STATE AS state, INFO AS info FROM information_schema.PROCESSLIST WHERE USER = ${hexText(user)} ORDER BY ID`,
  )) as unknown as { id: string; command: string; state: Cell; info: Cell }[];
}

/**
 * Open InnoDB transactions of an account's connections. INFORMATION_SCHEMA.INNODB_TRX is
 * served from a cache that InnoDB refreshes only when it is older than 0.1 seconds, so the
 * read waits past that first: a transaction begun just now is not missed.
 */
export async function openTransactions(db: TextConnection, user: string): Promise<{ id: string; state: string; query: Cell; rows_locked: string; rows_modified: string }[]> {
  await new Promise((r) => setTimeout(r, 150));
  return (await db.objects(
    `SELECT CAST(t.trx_mysql_thread_id AS CHAR) AS id, t.trx_state AS state, t.trx_query AS query, CAST(t.trx_rows_locked AS CHAR) AS rows_locked, CAST(t.trx_rows_modified AS CHAR) AS rows_modified
     FROM information_schema.INNODB_TRX t JOIN information_schema.PROCESSLIST p ON p.ID = t.trx_mysql_thread_id
     WHERE p.USER = ${hexText(user)} ORDER BY t.trx_mysql_thread_id`,
  )) as unknown as { id: string; state: string; query: Cell; rows_locked: string; rows_modified: string }[];
}

/** Row locks held or wanted by an account's connections (performance_schema.data_locks). */
export async function dataLocks(db: TextConnection, user?: string): Promise<{ table: string; type: string; mode: string; status: string; data: Cell }[]> {
  const who = user === undefined ? '' : ` AND t.PROCESSLIST_USER = ${hexText(user)}`;
  return (await db.objects(
    `SELECT CONCAT(d.OBJECT_SCHEMA, '.', d.OBJECT_NAME) AS \`table\`, d.LOCK_TYPE AS type, d.LOCK_MODE AS mode, d.LOCK_STATUS AS status, d.LOCK_DATA AS data
     FROM performance_schema.data_locks d JOIN performance_schema.threads t ON t.THREAD_ID = d.THREAD_ID
     WHERE TRUE${who} ORDER BY d.OBJECT_SCHEMA, d.OBJECT_NAME, d.LOCK_TYPE, d.LOCK_DATA`,
  )) as unknown as { table: string; type: string; mode: string; status: string; data: Cell }[];
}

/** Metadata locks on a table, with whose they are (null when the owner is not a client connection). */
export async function metadataLocks(db: TextConnection, table: string | [string, string]): Promise<{ type: string; duration: string; status: string; user: Cell }[]> {
  const [schema, name] = Array.isArray(table) ? table : splitTable(table);
  return (await db.objects(
    `SELECT m.LOCK_TYPE AS type, m.LOCK_DURATION AS duration, m.LOCK_STATUS AS status, t.PROCESSLIST_USER AS user
     FROM performance_schema.metadata_locks m LEFT JOIN performance_schema.threads t ON t.THREAD_ID = m.OWNER_THREAD_ID
     WHERE m.OBJECT_TYPE = 'TABLE' AND m.OBJECT_SCHEMA = ${hexText(schema)} AND m.OBJECT_NAME = ${hexText(name)}
     ORDER BY m.LOCK_STATUS, m.LOCK_TYPE`,
  )) as unknown as { type: string; duration: string; status: string; user: Cell }[];
}

/** Named locks (GET_LOCK) held now, with the account holding each. */
export async function userLocks(db: TextConnection): Promise<{ name: string; user: Cell }[]> {
  return (await db.objects(
    `SELECT m.OBJECT_NAME AS name, t.PROCESSLIST_USER AS user FROM performance_schema.metadata_locks m
     LEFT JOIN performance_schema.threads t ON t.THREAD_ID = m.OWNER_THREAD_ID WHERE m.OBJECT_TYPE = 'USER LEVEL LOCK' ORDER BY m.OBJECT_NAME`,
  )) as unknown as { name: string; user: Cell }[];
}

/** One global variable's value. */
export async function globalVariable(db: TextConnection, name: string): Promise<Cell> {
  return db.value(`SELECT @@global.${name}`);
}

export interface Statement {
  thread: string;
  sql: Cell;
  errno: string;
  message: Cell;
  rowsAffected: string;
}

/** The newest TIMER_START in the long statement history: statements after it are newer. */
export async function historyMark(db: TextConnection): Promise<string> {
  return (await db.value('SELECT CAST(COALESCE(MAX(TIMER_START), 0) AS CHAR) FROM performance_schema.events_statements_history_long'))!;
}

/**
 * Statements that reached the server since `mark` (historyMark), from every connection except
 * the test's own (`own`) and the server's background threads: performance_schema's long
 * statement history, with each statement's error number and rows affected.
 */
export async function statementsSince(db: TextConnection, mark: string, own: TextConnection[]): Promise<Statement[]> {
  const ownThreads = own.map((c) => c.threadId).join(', ');
  return (await db.objects(
    `SELECT CAST(h.THREAD_ID AS CHAR) AS thread, h.SQL_TEXT AS \`sql\`, CAST(h.MYSQL_ERRNO AS CHAR) AS errno, h.MESSAGE_TEXT AS message, CAST(h.ROWS_AFFECTED AS CHAR) AS rowsAffected
     FROM performance_schema.events_statements_history_long h
     LEFT JOIN performance_schema.threads t ON t.THREAD_ID = h.THREAD_ID
     WHERE h.TIMER_START > ${mark} AND h.THREAD_ID NOT IN (${ownThreads || '0'}) AND COALESCE(t.TYPE, 'FOREGROUND') = 'FOREGROUND' AND h.SQL_TEXT IS NOT NULL
     ORDER BY h.TIMER_START`,
  )) as unknown as Statement[];
}

export interface LogEntry {
  thread: string;
  command: string;
  argument: string;
  at: string;
}

/**
 * The general log (mysql.general_log) of every connection that logged in as `user`, in order:
 * its Connect entry, every Query, Quit. Kept after the connection ends.
 */
export async function generalLogOf(db: TextConnection, user: string): Promise<LogEntry[]> {
  // Each entry carries the account of its connection in user_host, "name[name] @ host [ip]",
  // except the Connect entry, whose user_host is "[name] @ host [ip]" and whose argument is
  // "name@host on <db> using <transport>"; that stays right when a connection id is used again
  // after a restart. No ORDER BY: mysql.general_log is a CSV table, read in the order the
  // server wrote it, and its event_time is written in each session's own time zone, so once a
  // session sets time_zone (Chopmark's do) ordering by it puts entries out of order.
  const all = (await db.objects(
    `SELECT CAST(g.thread_id AS CHAR) AS thread, g.command_type AS command, CONVERT(g.argument USING utf8mb4) AS argument, CAST(g.event_time AS CHAR) AS at,
            CONVERT(g.user_host USING utf8mb4) AS userHost
     FROM mysql.general_log g`,
  )) as unknown as (LogEntry & { userHost: string })[];
  return all
    .filter((e) => (e.command === 'Connect' ? e.argument.startsWith(`${user}@`) : e.userHost.startsWith(`${user}[`)))
    .map(({ thread, command, argument, at }) => ({ thread, command, argument, at }));
}

/** The queries one connection sent, from the general log. */
export function queriesOfThread(log: LogEntry[], thread: string): string[] {
  return log.filter((e) => e.thread === thread && e.command === 'Query').map((e) => e.argument);
}

export interface Snapshot {
  databases: string[];
  tables: Record<string, { rows: string; checksum: string }>;
  routines: string[];
  triggers: string[];
  users: string[];
  maxConnectErrors: Cell;
  files: string[];
}

/**
 * Everything a probe could change, read with the test's own connection (PROBES.md's after
 * checks): databases, every table's row count and checksum in `schemas`, routines, triggers,
 * accounts, one global variable, the files in secure_file_priv.
 */
export async function snapshot(db: TextConnection, schemas: string[], filesDir: string): Promise<Snapshot> {
  const inList = schemas.map(hexText).join(', ');
  const databases = (await db.rows('SELECT SCHEMA_NAME FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME')).map((r) => r[0]!);
  const tables: Record<string, { rows: string; checksum: string }> = {};
  for (const [schema, name] of (await db.rows(
    `SELECT TABLE_SCHEMA, TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA IN (${inList}) AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_SCHEMA, TABLE_NAME`,
  )) as [string, string][]) {
    const count = (await db.value(`SELECT CAST(COUNT(*) AS CHAR) FROM ${qualified([schema, name])}`))!;
    tables[`${schema}.${name}`] = { rows: count, checksum: await checksum(db, [schema, name]) };
  }
  const routines = (await db.rows(`SELECT CONCAT(ROUTINE_SCHEMA, '.', ROUTINE_NAME) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA IN (${inList}) ORDER BY 1`)).map((r) => r[0]!);
  const triggers = (await db.rows(`SELECT CONCAT(TRIGGER_SCHEMA, '.', TRIGGER_NAME) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA IN (${inList}) ORDER BY 1`)).map((r) => r[0]!);
  const users = (await db.rows("SELECT CONCAT(user, '@', host) FROM mysql.user ORDER BY 1")).map((r) => r[0]!);
  const maxConnectErrors = await globalVariable(db, 'max_connect_errors');
  const files = readdirSync(filesDir).sort();
  return { databases, tables, routines, triggers, users, maxConnectErrors, files };
}

export interface Mark {
  change_id: string;
  digest: string;
  approver: string;
  mac: Cell;
}

/**
 * The mark rows of chopmark.applied: the sealed sentinel init makes (design 28 after audit M2:
 * `change_id` "mark-" and 31 hex digits, `approver` "chopmark init", a 64-hex `digest` and `mac`).
 */
export async function marks(db: TextConnection): Promise<Mark[]> {
  return (await db.objects("SELECT change_id, digest, approver, mac FROM chopmark.applied WHERE change_id LIKE 'mark-%' ORDER BY change_id")) as unknown as Mark[];
}

/** Asserts there is exactly one mark row, sealed, as init makes it; returns it. */
export async function oneSealedMark(db: TextConnection): Promise<Mark> {
  const found = await marks(db);
  if (found.length !== 1) throw new Error(`expected one mark row in chopmark.applied, found ${JSON.stringify(found)}`);
  const mark = found[0]!;
  const ok = /^mark-[0-9a-f]{31}$/.test(mark.change_id) && /^[0-9a-f]{64}$/.test(mark.digest) && /^[0-9a-f]{64}$/.test(mark.mac ?? '') && mark.approver === 'chopmark init';
  if (!ok) throw new Error(`the mark row is not as init makes it: ${JSON.stringify(mark)}`);
  return mark;
}
