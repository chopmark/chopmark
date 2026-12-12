// Database connections.
//
// The driver rule: every value arrives as Postgres's own text or as null.
// Every type parser of the driver is replaced by the identity function, so no
// value is ever turned into a number, a date, an object or a buffer.

import pg from 'pg';

/** A cell: Postgres's text for a value, or null. Nothing else, anywhere. */
export type Cell = string | null;

const identity = (value: string): string => value;

/** Type configuration that returns every value exactly as the server sent it. */
export const textOnlyTypes = {
  getTypeParser: () => identity,
} as unknown as pg.CustomTypesConfig;

/**
 * Fixed session settings, set on every connection before anything else runs.
 * Text forms depend on these, so they must never vary between preview and apply.
 */
export const SESSION_SETTINGS: ReadonlyArray<readonly [string, string]> = [
  ['TimeZone', 'UTC'],
  ['DateStyle', 'ISO, YMD'],
  ['IntervalStyle', 'iso_8601'],
  ['bytea_output', 'hex'],
  ['extra_float_digits', '3'],
  ['lc_monetary', 'C'],
  ['client_encoding', 'UTF8'],
];

const SESSION_SQL = SESSION_SETTINGS.map(([name, value]) => `SET ${name} = '${value}'`).join('; ');

export interface OpenOptions {
  purpose: string;
  connectTimeoutMs?: number;
}

/** Opens one connection with the text-only types and the fixed session settings. */
export async function openConnection(connectionString: string, options: OpenOptions): Promise<pg.Client> {
  const client = new pg.Client({
    connectionString,
    types: textOnlyTypes,
    application_name: `chopmark ${options.purpose}`,
    connectionTimeoutMillis: options.connectTimeoutMs ?? 10_000,
  });
  // A lost connection also rejects the pending query; this listener only keeps
  // the process from treating the event as unhandled.
  client.on('error', () => {});
  await client.connect();
  try {
    await client.query(SESSION_SQL);
  } catch (error) {
    await closeQuietly(client);
    throw error;
  }
  return client;
}

export async function closeQuietly(client: pg.Client | undefined): Promise<void> {
  if (!client) return;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      client.end(),
      new Promise<void>((resolveTimer) => {
        timer = setTimeout(() => {
          destroyQuietly(client);
          resolveTimer();
        }, 2000);
      }),
    ]);
  } catch {
    // already gone
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Ends the connection at once, without waiting for the server. */
export function destroyQuietly(client: pg.Client | undefined): void {
  if (!client) return;
  try {
    const connection = (client as unknown as { connection?: { stream?: { destroy: () => void } } }).connection;
    connection?.stream?.destroy();
  } catch {
    // already gone
  }
}

export function isDatabaseError(error: unknown): error is pg.DatabaseError {
  return error instanceof pg.DatabaseError;
}

/**
 * True when an error means the conversation with the server was lost, so the
 * client cannot know what the server did with the last thing it sent.
 * A plain error reported by the server on a live connection is not a loss.
 */
export function conversationLost(error: unknown): boolean {
  if (isDatabaseError(error)) {
    if (error.severity === 'FATAL' || error.severity === 'PANIC') return true;
    const code = error.code ?? '';
    return code.startsWith('08') || code === '57P01' || code === '57P02' || code === '57P03';
  }
  return true;
}

export function describeError(error: unknown): string {
  if (isDatabaseError(error)) {
    const parts = [error.message];
    if (error.detail) parts.push(error.detail);
    if (error.code) parts.push(`(SQLSTATE ${error.code})`);
    return parts.join(' ');
  }
  if (error instanceof Error) return error.message;
  return String(error);
}

/** Runs a query and returns rows as arrays of cells. */
export async function queryRows(client: pg.Client, text: string, values: Cell[] = []): Promise<{ rows: Cell[][]; fields: pg.FieldDef[]; rowCount: number }> {
  const result = await client.query({ text, values, rowMode: 'array' });
  return { rows: result.rows as Cell[][], fields: result.fields, rowCount: result.rowCount ?? 0 };
}

/** Runs a query and returns rows as objects of cells. For catalog reads. */
export async function queryObjects(client: pg.Client, text: string, values: Cell[] = []): Promise<Record<string, Cell>[]> {
  const result = await client.query({ text, values });
  return result.rows as Record<string, Cell>[];
}

/** Replaces the user and password of a postgres:// URL. */
export function withCredentials(connectionString: string, user: string, password: string): string {
  const url = new URL(connectionString);
  url.username = encodeURIComponent(user);
  url.password = encodeURIComponent(password);
  return url.toString();
}

/** A connection string with the password removed, for messages and labels. */
export function redact(connectionString: string): string {
  try {
    const url = new URL(connectionString);
    if (url.password) url.password = 'xxxxx';
    return url.toString();
  } catch {
    return '(connection string)';
  }
}

export function isPostgresUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'postgres:' || url.protocol === 'postgresql:';
  } catch {
    return false;
  }
}
