// Shared checks for the narrow read (ruling R3-1, fix round 3), used by the older files that the
// sixth round brought in line with it (TESTCASES.md, "Sixth round"). The same machinery as
// round3-read-shape.test.ts, in one place:
//
//   refusedBeforeAnyConnection  the read is refused by Chopmark; then an accepted read (the
//                               positive anchor) must be in the reader's general log exactly once,
//                               with no new reader connection and no statement of the reader's
//                               before it: so the refused read opened no connection and an empty
//                               log cannot pass by accident;
//   within                      a promise that must settle within a short deadline, so that no
//                               wait can run to the runner's 600 s limit;
//   carries                     a text as Chopmark may write it in SQL (itself, or the hex of its
//                               UTF-8 bytes: A-R3-4).

import assert from 'node:assert/strict';
import { waitFor, type Agent } from '../../helpers/chopmark.ts';
import { generalLogOf, type LogEntry } from './inspect.ts';
import { READER, type MysqlScenario } from './scenario.ts';

export const REFUSED_PREFIX = /^Chopmark refused the read: /;

/** A text as Chopmark may write it in SQL: itself, or the hex of its UTF-8 bytes, either case. */
export function carries(sql: string, text: string): boolean {
  const hex = Buffer.from(text, 'utf8').toString('hex');
  return sql.includes(text) || sql.toLowerCase().includes(hex);
}

/** A RegExp that matches a statement carrying `marker` as text or as the hex of its UTF-8 bytes. */
export function carrying(marker: string): RegExp {
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`${escaped}|${Buffer.from(marker, 'utf8').toString('hex')}`, 'i');
}

/** Statements (text protocol, or a prepared statement's execution) in a slice of the log. */
export function statementsOf(entries: LogEntry[]): LogEntry[] {
  return entries.filter((e) => e.command === 'Query' || e.command === 'Execute');
}

/** A promise that must settle within `ms`, or the test fails naming what it waited for. */
export async function within<T>(ms: number, what: string, p: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`no ${what} within ${ms} ms`)), ms)));
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Refused by Chopmark before any connection is opened. `anchor(token)` is a read the narrow read
 * accepts that carries `token` in a literal and matches no row (for example
 * `SELECT id FROM t WHERE v = '<token>'`): it must be in the reader's general log exactly once,
 * with nothing of the reader's before its connection (no new connection, no statement other than a
 * process-list read of Chopmark's watcher). Returns the refusal's text.
 */
export async function refusedBeforeAnyConnection(
  s: Pick<MysqlScenario, 'db' | 'agent'>,
  sql: string,
  anchor: (token: string) => string,
  options: { why?: string; reader?: string; agent?: Agent } = {},
): Promise<string> {
  const why = options.why ?? '';
  const reader = options.reader ?? READER;
  const agent = options.agent ?? s.agent;
  const mark = (await generalLogOf(s.db, reader)).length;
  const answer = await within(30_000, `answer to ${sql.slice(0, 60)}`, agent.raw('read', { sql }));
  assert.ok(answer.isError, `accepted${why ? ` (${why})` : ''}: ${sql.slice(0, 200)} -> ${answer.text.slice(0, 300)}`);
  assert.match(answer.text, REFUSED_PREFIX, `${sql.slice(0, 200)} -> ${answer.text}`);
  const token = `anchor_${Math.random().toString(36).slice(2, 10)}`;
  const accepted = await within(30_000, 'answer to the anchor read', agent.raw('read', { sql: anchor(token) }));
  assert.ok(!accepted.isError, `the anchor read was refused: ${anchor(token)} -> ${accepted.text.slice(0, 300)}`);
  assert.deepEqual(JSON.parse(accepted.text).rows, [], 'the anchor read matches no row');
  const window = (await generalLogOf(s.db, reader)).slice(mark);
  const anchors = statementsOf(window).filter((e) => carries(e.argument, token));
  assert.equal(anchors.length, 1, `the accepted read is in the reader's general log exactly once: ${JSON.stringify(window).slice(0, 800)}`);
  const first = window.findIndex((e) => e.thread === anchors[0]!.thread);
  const opened = new Set(window.filter((e) => e.command === 'Connect').map((e) => e.thread));
  const earlier = window
    .slice(0, first)
    .filter((e) => opened.has(e.thread) || ((e.command === 'Query' || e.command === 'Execute') && !/^\s*SELECT\b[^;]*\bFROM\s+information_schema\.PROCESSLIST\b/i.test(e.argument)));
  assert.deepEqual(earlier, [], `the refused read reached the server${why ? ` (${why})` : ''}: ${sql.slice(0, 200)}`);
  return answer.text;
}

/**
 * A refusal must not give a reason that is false for its input: a call or an operator it names
 * as the cause must be in the text the agent sent (ruling R3-1: "No refusal names a wrong reason").
 * The forms checked are the ones the narrow read's refusals use: `NAME(...) is a call`,
 * `it calls NAME`, `it holds NAME`.
 */
export function namesOnlyWhatItHolds(sql: string, refusal: string): void {
  const plain = sql.replaceAll('`', '');
  for (const m of refusal.matchAll(/\b([A-Z][A-Z0-9_]*)\(\.\.\.\) is a call|\bit (?:calls|holds) `?([A-Z][A-Z0-9_]*)`?/g)) {
    const name = m[1] ?? m[2]!;
    assert.ok(new RegExp(`\\b${name}\\b`, 'i').test(plain), `the refusal names ${name}, which the read does not hold: ${sql.slice(0, 120)} -> ${refusal}`);
  }
  assert.doesNotMatch(refusal, /^The database refused/, `nothing reached the database: ${refusal}`);
}

/**
 * The session values of the reader's connection while it runs a read, seen from outside: a root
 * session holds `LOCK TABLES <table> WRITE`, so the read's statement waits on the table's metadata
 * lock; meanwhile root reads `performance_schema.variables_by_thread` for that thread, then lets
 * the table go. (The narrow read takes no `@@` variable any more, so the read cannot show them
 * itself.) Booleans read as ON or OFF there. The read's own answer is returned as it came (it may
 * be a lock-wait refusal if lockTimeoutMs passed first; callers read rows with a second read).
 */
export async function readerSessionDuringRead(s: MysqlScenario, table: string, sql: string, names: string[]): Promise<{ variables: Record<string, string | null>; userVariables: string[]; thread: string; user: string; answer: { isError: boolean; text: string } }> {
  const holder = await s.mysql.root();
  let reply: Promise<{ isError: boolean; text: string }> | null = null;
  try {
    await holder.exec(`LOCK TABLES ${table} WRITE`);
    reply = s.agent.raw('read', { sql });
    // Whoever waits on the table's metadata lock now is the read (the holder holds it, nobody else uses the table).
    const waiting = await waitFor(
      'the read to wait on the table\'s metadata lock',
      async () => (await s.db.objects("SELECT CAST(ID AS CHAR) AS id, USER AS user FROM information_schema.PROCESSLIST WHERE STATE LIKE '%metadata lock%' ORDER BY ID"))[0] as { id: string; user: string } | undefined,
      10_000,
      10,
    );
    const list = names.map((n) => `'${n}'`).join(', ');
    const rows = names.length === 0 ? [] : await s.db.rows(
      `SELECT v.VARIABLE_NAME, v.VARIABLE_VALUE FROM performance_schema.variables_by_thread v JOIN performance_schema.threads t ON t.THREAD_ID = v.THREAD_ID WHERE t.PROCESSLIST_ID = ${waiting.id} AND v.VARIABLE_NAME IN (${list})`,
    );
    const users = await s.db.rows(
      `SELECT u.VARIABLE_NAME FROM performance_schema.user_variables_by_thread u JOIN performance_schema.threads t ON t.THREAD_ID = u.THREAD_ID WHERE t.PROCESSLIST_ID = ${waiting.id} ORDER BY 1`,
    );
    await holder.exec('UNLOCK TABLES');
    const answer = await within(30_000, 'the read after the table was let go', reply);
    return { variables: Object.fromEntries(rows.map((r) => [r[0] as string, r[1]])), userVariables: users.map((r) => r[0] as string), thread: waiting.id, user: waiting.user, answer };
  } finally {
    await holder.exec('UNLOCK TABLES').catch(() => {});
    await holder.end();
    await reply?.catch(() => {});
  }
}
