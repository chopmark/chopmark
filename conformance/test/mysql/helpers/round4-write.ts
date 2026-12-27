// Shared machinery of the seventh round's write-path files (fix round 4: M6-rulings.md R4-3,
// R4-4, R4-8 and the Addendum's B1 and B6), written by the helper of T7:
//
//   pageText        the visible text of a change's page (tags removed, entities decoded);
//   serveCopy       a copy of the installation's data directory served on another port, through
//                   its own fault proxy when asked (the M5-1 and M6-10 premise: two copies of one
//                   installation, each with its own path to the server);
//   lockCall        the name argument and the timeout of a GET_LOCK call, as written;
//   carriesId       whether a statement carries a change id (as text or as the hex of its bytes);
//   isMarkerRead    a FOR SHARE read of chopmark.applied that carries a change id;
//   isRowRead       a read of a table's rows (not the touch `WHERE FALSE`, not a catalog read);
//   threadsOf       a slice of the general log, grouped by connection;
//   writerThread    the writer connection that holds an open InnoDB transaction now;
//   sessionVariable one session variable of a connection, read from outside (performance_schema);
//   alive           whether a connection id is listed now;
//   HELD_THEN_FREE  the sentence of ruling R-LOCK-1: the lock was held a moment ago, is not held
//                   now, and the person can try again (its facts, not its exact words);
//   beyondTheLockLook  what a connection sent after a GET_LOCK it did not get, beyond the look at
//                   the lock's holder (eighth round).
//
// Nothing here changes an existing helper.

import assert from 'node:assert/strict';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Agent, Browser, connectAgent, decodeHtml, startServer, type RunningServer } from '../../helpers/chopmark.ts';
import { openTransactions, type LogEntry } from './inspect.ts';
import type { TextConnection } from './mysql-server.ts';
import { MysqlProxy } from './proxy.ts';
import { freePort, PASSPHRASE, WRITER, type MysqlScenario } from './scenario.ts';

/** Held a moment ago, held by none now, and the person can try again (ruling R-LOCK-1). */
export const HELD_THEN_FREE = /\block\b[\s\S]{0,200}\b(a moment ago|held)\b[\s\S]{0,200}\b(none held it any more|none holds it now|not held now|no longer held|is free now)\b[\s\S]{0,300}\b(try again|you can approve (it|the change) again)\b/i;

/** The visible text of a page (tags and scripts removed, entities decoded, spaces folded). */
export function visible(html: string): string {
  return decodeHtml(html.replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ');
}

/** The visible text of a change's page. */
export async function pageText(browser: Browser, id: string): Promise<string> {
  const page = await browser.open(id);
  assert.equal(page.status, 200, `the change's page answered ${page.status}`);
  return visible(page.html);
}

export interface Copy {
  server: RunningServer;
  agent: Agent;
  browser: Browser;
  port: number;
  /** The copy's data directory. */
  dir: string;
  /** The copy's own proxy (null: it shares the original's path to the server). */
  proxy: MysqlProxy | null;
  env: Record<string, string>;
  /** Stops the copy's serve and starts it again, with other limits if given. */
  restart(env?: Record<string, string>): Promise<void>;
  stop(): Promise<void>;
}

/**
 * A copy of the data directory (a restored backup, a moved laptop), served on another port. With
 * `ownProxy`, the copy reaches the server through a fault proxy of its own: its configuration is
 * the original's with the proxy's socket path in place of the original's.
 */
export async function serveCopy(s: MysqlScenario, name: string, env: Record<string, string>, ownProxy: boolean): Promise<Copy> {
  const dir = join(s.projectDir, `copy-${name}`);
  cpSync(s.dataDir, dir, { recursive: true });
  let proxy: MysqlProxy | null = null;
  if (ownProxy) {
    assert.ok(s.proxy, 'the original runs through a proxy (viaProxy), so the copy can be given another');
    proxy = new MysqlProxy(join(s.mysql.dir, `p-${name}.sock`), s.mysql.socket);
    await proxy.start();
    const config = join(dir, 'config.json');
    const original = s.proxy!.path;
    const text = readFileSync(config, 'utf8');
    const changed = text.split(encodeURIComponent(original)).join(encodeURIComponent(proxy.path)).split(original).join(proxy.path);
    assert.notEqual(changed, text, 'the copy\'s configuration names the original\'s proxy socket');
    writeFileSync(config, changed, { mode: 0o600 });
  }
  const port = await freePort();
  const copy: Copy = {
    server: await startServer({ cwd: s.projectDir, dir, port, env }),
    agent: undefined as unknown as Agent,
    browser: undefined as unknown as Browser,
    port,
    dir,
    proxy,
    env,
    restart: async (next?: Record<string, string>) => {
      await copy.agent?.close().catch(() => {});
      await copy.server.stop();
      if (next) copy.env = next;
      copy.server = await startServer({ cwd: s.projectDir, dir, port, env: copy.env });
      copy.agent = await connectAgent(copy.server.base, s.token);
      copy.browser = await Browser.unlocked(port, PASSPHRASE);
    },
    stop: async () => {
      await copy.agent?.close().catch(() => {});
      await copy.server.stop().catch(() => {});
      await proxy?.stop().catch(() => {});
    },
  };
  copy.agent = await connectAgent(copy.server.base, s.token);
  copy.browser = await Browser.unlocked(port, PASSPHRASE);
  return copy;
}

/** The first argument of a GET_LOCK call as written, and its timeout (A-R3-10). */
export function lockCall(sql: string): { name: string; timeout: string } | null {
  const m = /GET_LOCK\s*\(\s*([\s\S]+?)\s*,\s*([^,()]+?)\s*\)/i.exec(sql);
  return m ? { name: m[1]!, timeout: m[2]! } : null;
}

/** Whether a statement carries this text: itself, or the hex of its UTF-8 bytes (either case). */
export function carriesId(sql: string, id: string): boolean {
  return sql.includes(id) || sql.toLowerCase().includes(Buffer.from(id, 'utf8').toString('hex'));
}

/** A FOR SHARE read of chopmark.applied that carries this change id (recovery's marker read, A32). */
export function isMarkerRead(sql: string, changeId: string): boolean {
  return /chopmark`?\.`?applied`?[\s\S]*\bFOR\s+SHARE\b/i.test(sql) && carriesId(sql, changeId);
}

/** A read of the rows of `app.<table>`: not the touch (WHERE FALSE), not a catalog read. */
export function isRowRead(sql: string, table: string): boolean {
  return new RegExp(`^\\s*SELECT\\b[\\s\\S]*\\bFROM\\s+\`?app\`?\\.\`?${table}\`?\\b`, 'i').test(sql) && !/\bWHERE\s+FALSE\b/i.test(sql) && !/information_schema/i.test(sql);
}

/** The proxy's match for recovery's (or apply's) read of the rows of `app.<table>`. */
export function rowReadOf(table: string): RegExp {
  return new RegExp(`^\\s*SELECT\\b[\\s\\S]*\\bFROM\\s+\`?app\`?\\.\`?${table}\`?\\s+WHERE\\s+(?!FALSE\\b)`, 'i');
}

/** A slice of the general log by connection, each with its statements in order. */
export function threadsOf(entries: LogEntry[]): Map<string, LogEntry[]> {
  const out = new Map<string, LogEntry[]>();
  for (const e of entries) if (e.command === 'Query' || e.command === 'Execute') out.set(e.thread, [...(out.get(e.thread) ?? []), e]);
  return out;
}

/** KILL statements in a slice of the general log: who sent each (thread) and the id it names. */
export function killsIn(entries: LogEntry[]): { by: string; target: string; sql: string }[] {
  const out: { by: string; target: string; sql: string }[] = [];
  for (const e of entries) {
    if (e.command !== 'Query' && e.command !== 'Execute') continue;
    const m = /^\s*KILL\s+(?:CONNECTION\s+|QUERY\s+)?(\d+)\s*;?\s*$/i.exec(e.argument);
    if (m) out.push({ by: e.thread, target: m[1]!, sql: e.argument });
  }
  return out;
}

/** The connection id of the writer's session that holds an open InnoDB transaction now (the apply), or null. */
export async function writerThread(db: TextConnection): Promise<string | null> {
  const open = await openTransactions(db, WRITER);
  return open.length === 1 ? open[0]!.id : null;
}

/** One session variable of a connection, as performance_schema shows it from outside (A-R6-1). */
export async function sessionVariable(db: TextConnection, connectionId: string, name: string): Promise<string | null> {
  const rows = await db.rows(
    `SELECT v.VARIABLE_VALUE FROM performance_schema.variables_by_thread v JOIN performance_schema.threads t ON t.THREAD_ID = v.THREAD_ID
     WHERE t.PROCESSLIST_ID = ${Number(connectionId)} AND v.VARIABLE_NAME = '${name}'`,
  );
  return rows.length === 1 ? rows[0]![0]! : null;
}

/** Whether MySQL lists this connection id now. */
export async function alive(db: TextConnection, connectionId: string | number): Promise<boolean> {
  return (await db.rows(`SELECT 1 FROM information_schema.PROCESSLIST WHERE ID = ${Number(connectionId)}`)).length === 1;
}

/**
 * What a connection sent after a GET_LOCK it did not get, other than what rulings R3-2 and R4-3
 * allow there (eighth round, disputes W-1 and W-7): giving the lock back (RELEASE_LOCK,
 * RELEASE_ALL_LOCKS), and the look at who holds it, which the Busy sentence needs (R4-3: "it never
 * states which one as a fact it has not read"): a SELECT that calls IS_USED_LOCK and may read the
 * process list, and names no table of `app` or `chopmark`, takes no lock and carries no change id.
 * At most two such looks. Returns the statements that are anything else (none, for a right build).
 */
export function beyondTheLockLook(after: LogEntry[], changeId: string): string[] {
  const release = /^\s*(SELECT|DO)\s+RELEASE_(ALL_)?LOCKS?\s*\(/i;
  const look = (sql: string) =>
    /^\s*SELECT\b/i.test(sql) &&
    /\bIS_USED_LOCK\s*\(/i.test(sql) &&
    !/`?\b(app|chopmark)\b`?\s*\.\s*`?\w/i.test(sql) &&
    !/\bFOR\s+(UPDATE|SHARE)\b|\bLOCK\s+IN\s+SHARE\s+MODE\b|\bWHERE\s+FALSE\b|\bGET_LOCK\s*\(/i.test(sql) &&
    !/;\s*\S/.test(sql) &&
    !carriesId(sql, changeId);
  const statements = after.filter((e) => e.command === 'Query' || e.command === 'Execute').map((e) => e.argument);
  const looks = statements.filter(look);
  const other = statements.filter((q) => !look(q) && !release.test(q));
  return looks.length > 2 ? [...other, ...looks.slice(2)] : other;
}

/** The account of another table account the tests use as "the application" (SELECT, INSERT, UPDATE, DELETE on *.*). */
export const APP_RW = 'app_rw';
export const APP_RW_PASSWORD = 'rw-password-for-tests';
/** SQL for `rootFirst`: makes the application account. */
export const MAKE_APP_RW = `CREATE USER '${APP_RW}'@'%' IDENTIFIED BY '${APP_RW_PASSWORD}'; GRANT SELECT, INSERT, UPDATE, DELETE ON *.* TO '${APP_RW}'@'%';`;
