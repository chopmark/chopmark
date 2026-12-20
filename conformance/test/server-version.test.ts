// Ruling C2 (Addendum 3 of P3-rulings-postgres-13-15.md; audit findings P3A-2 and P3A-3): the
// version is never guessed. When the server's version cannot be read, init refuses ("Chopmark
// could not read the server's version." and that nothing was changed), and serve does not start.
// At init and at serve start, the version given at login and server_version_num must name the
// same major version; if not, Chopmark refuses and names both. In any later session a missing or
// odd login version refuses the call. No check is ever left out because a version was unknown.
// Written by the test author before the build.
//
//   PG-C2-01  server_version_num unreadable: init refuses, says so and that nothing was changed;
//             nothing was changed
//   PG-C2-02  server_version_num unreadable: serve does not start
//   PG-C2-03  the login version names another major version than server_version_num: init
//             refuses and names both; nothing was changed
//   PG-C2-04  the same at serve start: serve does not start, and names both
//   PG-C2-05  no login version, or a stale one, on a later session: a setting granted to everyone
//             (GRANT SET ON PARAMETER, Postgres 15 and later) is still reported, or the call is
//             refused; it is never silently missing
//
// Chopmark reaches the server through a proxy (helpers/version-proxy.ts) that leaves
// server_version out of the login, reports another one, or writes server_version_num as x's in
// every row, as the audit's probe did.
//
// Before the build: PG-C2-01 and -03 fail on every version (init goes on); PG-C2-04 fails (serve
// starts); PG-C2-05 fails on 15 and later (the settings group is left out of the check). PG-C2-02
// states what the ruling requires of serve; whether it fails before the build is said in the
// test author's report. PG-C2-05 is skipped before 15: Postgres 14 has no grants on settings.
//
// Rulings F1 and F6 (Addendum 6; re-check findings P3R-1 and P3R-8), written by the test author
// before the build of that pass:
//
//   PG-F1-01  the login version changes under a running serve (the proxy starts naming another
//             major version): serve's log says so once, and says to stop serve and start it again;
//             the review page, asked in that state, does not say the database is not reachable, and
//             says what the log says (key words: the version, and stop and start, or restart)
//   PG-F6-03  a login version with a leading space, or with a control character, before the
//             server's own: at init, at serve start and on a later session, a refusal never shows it
//             as the server's own major version while saying that it differs, and holds no control
//             character (the text is trimmed and shown through the filter for names). Either
//             outcome is right: refused with a true sentence, or accepted once trimmed.
//
// Before that build: PG-F1-01 fails on every version (the log says nothing; the page says the
// database "is not reachable"); PG-F6-03 fails on every version ("The server named Postgres 15.20
// at login, but its server_version_num is 150020 (Postgres 15).").
//
// Ruling U1 of the page states (20 December 2026) makes the review page's bar short: "serve must
// be started again, the server's version changed". PG-F1-01 takes those words on the page too
// ("start ... again"); the log keeps the full sentence and is checked as before.
// page-states.test.ts holds the cases of that ruling.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { Browser, connectAgent, decodeHtml, runCli, sleep, startServer, waitFor, type CliResult } from './helpers/chopmark.ts';
import { PG_MAJOR, createAppDatabase, freePort, skipBefore, startCluster, type Cluster } from './helpers/cluster.ts';
import { PASSPHRASE, unwrapped } from './helpers/scenario.ts';
import { VersionProxy } from './helpers/version-proxy.ts';

const SCHEMA = `
CREATE TABLE t (id integer PRIMARY KEY, v text);
INSERT INTO t VALUES (1, 'one'), (2, 'two');
`;

/** A login version of another major version than the server's. */
const STALE = PG_MAJOR === 14 ? '15.8' : '14.12';
const STALE_MAJOR = STALE.split('.')[0]!;

let cluster: Cluster;
let su: pg.Client;
let appUrl: string;
let proxyUrl: string;
let proxy: VersionProxy;
let project: string;
/** The server's server_version_num, as it sends it (for example 150020). */
let versionNum: string;

before(async () => {
  cluster = await startCluster();
  appUrl = await createAppDatabase(cluster, 'app', SCHEMA);
  su = await cluster.connect('app');
  versionNum = (await su.query('SHOW server_version_num')).rows[0].server_version_num as string;
  proxy = new VersionProxy(cluster.port);
  const proxyPort = await proxy.start();
  proxyUrl = appUrl.replace(`:${cluster.port}/`, `:${proxyPort}/`);
  project = join(cluster.dir, 'project');
  mkdirSync(project);
});

after(async () => {
  await su?.end().catch(() => {});
  await proxy?.stop().catch(() => {});
  cluster?.stop();
});

const said = (result: CliResult) => unwrapped(result.stdout + result.stderr);

/** init through the proxy, with its own role prefix and data directory; the client file is <prefix>.mcp.json. */
async function init(prefix: string, extra: string[] = []): Promise<{ result: CliResult; dir: string; port: number; client: string }> {
  const dir = join(project, prefix);
  const client = join(project, `${prefix}.mcp.json`);
  const port = await freePort();
  const result = await runCli(
    ['init', '--dir', dir, '--role-prefix', prefix, '--tables', 'public.t', '--port', String(port), '--approver', 'test reviewer', '--client', 'claude', '--client-config', client, '--apply', ...extra],
    { cwd: project, env: { CHOPMARK_DATABASE_URL: proxyUrl, CHOPMARK_PASSPHRASE: PASSPHRASE } },
  );
  return { result, dir, port, client };
}

/** Every role of the cluster and every schema of the database: what init would add to. */
async function rolesAndSchemas(): Promise<string> {
  const roles = await su.query('SELECT rolname::text FROM pg_catalog.pg_roles ORDER BY 1');
  const schemas = await su.query('SELECT nspname::text FROM pg_catalog.pg_namespace ORDER BY 1');
  return JSON.stringify({ roles: roles.rows.map((r) => r.rolname), schemas: schemas.rows.map((r) => r.nspname) });
}

/** The server's real version, named as a person would read it: the major number, alone or with the minor one, or server_version_num itself. */
const realVersion = () => new RegExp(`\\b${PG_MAJOR}(?:\\.\\d+)?\\b|\\b${versionNum}\\b`);

/**
 * serve started on a configuration, expected not to start. How it ended, and its refusal: what it
 * said from its first "chopmark:" line on (all it said when there is none), so that the start-up
 * lines printed before a refusal do not count as the refusal's words. A serve that starts is
 * stopped and the case fails.
 */
async function serveRefused(dir: string, port: number): Promise<{ code: number | null | undefined; output: string }> {
  let server;
  try {
    server = await startServer({ cwd: project, dir, port });
  } catch (error) {
    const e = error as { code?: number | null; output?: string; message: string };
    const output = e.output ?? e.message;
    const at = output.indexOf('chopmark:');
    return { code: e.code, output: unwrapped(at >= 0 ? output.slice(at) : output) };
  }
  const output = server.output();
  await server.stop();
  assert.fail(`serve started:\n${output}`);
}

function tokenIn(client: string): string {
  return JSON.parse(readFileSync(client, 'utf8')).mcpServers.chopmark.headers.Authorization.replace(/^Bearer /, '');
}

test("PG-C2-01 (C2): with server_version_num unreadable, init refuses, saying it could not read the server's version and that nothing was changed; nothing was changed", async () => {
  const before = await rolesAndSchemas();
  proxy.set({ blank: versionNum });
  let run;
  try {
    run = await init('blank');
  } finally {
    proxy.set({});
  }
  const text = said(run.result);
  assert.notEqual(run.result.code, 0, `init went on although the server's version could not be read:\n${text}`);
  assert.match(text, /could not read the server's version/i, text);
  assert.match(text, /Nothing was changed\./, text);
  assert.equal(await rolesAndSchemas(), before, 'a role or a schema was made');
  assert.equal(existsSync(join(run.dir, 'config.json')), false, 'init wrote a configuration');
  assert.equal(existsSync(run.client), false, 'init wrote a client file');
});

test("PG-C2-02 (C2): with server_version_num unreadable, serve does not start", async () => {
  const made = await init('srvblank');
  assert.equal(made.result.code, 0, said(made.result));
  proxy.set({ blank: versionNum });
  try {
    const refused = await serveRefused(made.dir, made.port);
    assert.ok(typeof refused.code === 'number' && refused.code !== 0, `serve did not exit with a failure: ${refused.code}\n${refused.output}`);
    assert.match(refused.output, /version/i, `serve does not say it is about the server's version:\n${refused.output}`);
  } finally {
    proxy.set({});
  }
});

test(`PG-C2-03 (C2): with the login version naming another major version (${STALE}) than server_version_num, init refuses and names both; nothing was changed`, async () => {
  const before = await rolesAndSchemas();
  proxy.set({ login: STALE });
  let run;
  try {
    run = await init('stale');
  } finally {
    proxy.set({});
  }
  const text = said(run.result);
  assert.notEqual(run.result.code, 0, `init went on although the login said ${STALE} and the server is ${versionNum}:\n${text}`);
  // The refusal itself (on standard error) names both; the Database section printed before it does not count.
  const refusal = run.result.stderr.trim() ? unwrapped(run.result.stderr) : text;
  assert.ok(refusal.includes(STALE), `the login version ${STALE} is not named:\n${text}`);
  assert.match(refusal, realVersion(), `the server's version (${versionNum}) is not named in the refusal:\n${text}`);
  assert.equal(await rolesAndSchemas(), before, 'a role or a schema was made');
  assert.equal(existsSync(join(run.dir, 'config.json')), false, 'init wrote a configuration');
  assert.equal(existsSync(run.client), false, 'init wrote a client file');
});

test(`PG-C2-04 (C2): with the login version naming another major version (${STALE}) than server_version_num, serve does not start, and names both`, async () => {
  const made = await init('srvstale');
  assert.equal(made.result.code, 0, said(made.result));
  proxy.set({ login: STALE });
  try {
    const refused = await serveRefused(made.dir, made.port);
    assert.ok(typeof refused.code === 'number' && refused.code !== 0, `serve did not exit with a failure: ${refused.code}\n${refused.output}`);
    assert.ok(refused.output.includes(STALE), `the login version ${STALE} is not named:\n${refused.output}`);
    assert.match(refused.output, realVersion(), `the server's version (${versionNum}) is not named:\n${refused.output}`);
  } finally {
    proxy.set({});
  }
});

test(
  'PG-C2-05 (C2): with no login version, or a stale one, on a later session, a setting granted to everyone is still reported or the call is refused; it is never silently missing',
  { skip: skipBefore(15, 'grants on settings (GRANT SET ON PARAMETER)') },
  async () => {
    await su.query('GRANT SET ON PARAMETER session_replication_role TO PUBLIC');
    try {
      const made = await init('later');
      assert.equal(made.result.code, 0, said(made.result));
      assert.match(made.result.stdout, /session_replication_role/, `init does not report the setting granted to everyone:\n${made.result.stdout}`);
      const server = await startServer({ cwd: project, dir: made.dir, port: made.port, env: { CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '1' } });
      try {
        assert.match(server.output(), /session_replication_role/, `serve does not report the setting at start:\n${server.output()}`);
        const agent = await connectAgent(server.base, tokenIn(made.client));
        try {
          const missing: string[] = [];
          for (const [what, mode] of [
            ['no login version', { login: 'drop' }],
            [`the login version ${STALE}`, { login: STALE }],
          ] as const) {
            // First a session as the server tells it: the check finds the setting.
            proxy.set({});
            const plain = await agent.raw('read', { sql: 'SELECT v FROM public.t ORDER BY id' });
            assert.equal(plain.isError, false, plain.text.slice(0, 300));
            assert.match((await agent.raw('describe', {})).text, /session_replication_role/, 'describe does not report the setting before the case');
            proxy.set(mode);
            try {
              const before = proxy.accepted;
              for (const [call, args] of [
                ['read', { sql: 'SELECT v FROM public.t ORDER BY id' }],
                ['propose', { table: 'public.t', reason: `A change in a session with ${what}.`, operations: [{ key: { id: '1' }, set: { v: 'uno' } }] }],
              ] as const) {
                const answer = await agent.raw(call, args);
                if (answer.isError) continue; // refused: what the ruling asks for
                const described = await agent.raw('describe', {});
                if (described.isError) continue;
                if (!/session_replication_role/.test(described.text)) missing.push(`${what}: ${call} went through, and describe no longer reports the setting granted to everyone: ${described.text.slice(0, 600)}`);
              }
              assert.ok(proxy.accepted > before, `${what}: Chopmark opened no new session through the proxy`);
            } finally {
              proxy.set({});
            }
          }
          assert.deepEqual(missing, []);
        } finally {
          await agent.close();
        }
      } finally {
        await server.stop();
      }
    } finally {
      await su.query('REVOKE SET ON PARAMETER session_replication_role FROM PUBLIC');
    }
  },
);

const READ = { sql: 'SELECT v FROM public.t ORDER BY id' };

/** The review page checks the database at most once every 5 seconds (design section 26.12). */
const HEALTH_EVERY_MS = 5000;

/** Says to stop serve and start it again, or to restart it (ruling F1). */
const saysRestart = (text: string) => /\brestart/i.test(text) || (/\bstop\b/i.test(text) && /\bstart\b/i.test(text));
/**
 * The same instruction on the review page. Ruling U1 of the page states (20 December 2026)
 * gives the bar the words "serve must be started again", so the page may also say it that way;
 * the long sentence with "stop serve and start it again" stands on the Database page.
 */
const pageSaysRestart = (text: string) => saysRestart(text) || /\bstart(?:ed|ing)?\b[^.]*\bagain\b/i.test(text);

/** serve's log as messages: a line at column 0 with the indented lines under it, wrapped lines joined. */
function messages(output: string): string[] {
  const out: string[] = [];
  for (const line of output.split('\n')) {
    if (line.trim() === '') continue;
    if (/^\s/.test(line) && out.length > 0) out[out.length - 1] += `\n${line}`;
    else out.push(line);
  }
  return out.map((m) => unwrapped(m));
}

/**
 * The text of a page in blocks, as a person reads it: scripts and styles left out, split at every
 * block element (a bar, a paragraph, an item), tags taken off, white space joined.
 */
function pageBlocks(html: string): string[] {
  return html
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
    .split(/<\/?(?:div|p|li|ul|ol|section|header|footer|main|aside|nav|h[1-6]|br|tr|td|th|table|form|dl|dt|dd)\b[^>]*>/i)
    .map((block) => decodeHtml(block.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

test(`PG-F1-01 (F1): the login version changes (to ${STALE}) under a running serve: serve's log says so once, and says to stop serve and start it again; the review page does not say the database is not reachable, and says what the log says`, async () => {
  const made = await init('changed');
  assert.equal(made.result.code, 0, said(made.result));
  const problems: string[] = [];
  const server = await startServer({ cwd: project, dir: made.dir, port: made.port });
  try {
    const agent = await connectAgent(server.base, tokenIn(made.client));
    try {
      const browser = await Browser.unlocked(made.port, PASSPHRASE);
      // Before: a session as the server tells it, and a page whose check found the database answering.
      const plain = await agent.raw('read', READ);
      assert.equal(plain.isError, false, plain.text.slice(0, 300));
      const first = await browser.get(browser.path('/'));
      assert.equal(first.status, 200, first.text.slice(0, 300));
      const checked = Date.now();
      assert.deepEqual(pageBlocks(first.text).filter((b) => /not reachable/i.test(b)), [], 'the state before the case: the page found the database answering');
      const mark = server.output().length;
      proxy.set({ login: STALE });
      try {
        const refused = await agent.raw('read', READ);
        assert.equal(refused.isError, true, `the state the case is about: a session whose login names ${STALE} is refused (ruling C2): ${refused.text.slice(0, 300)}`);
        await agent.raw('read', READ);
        await agent.raw('propose', { table: 'public.t', reason: 'A change after the version changed.', operations: [{ key: { id: '1' }, set: { v: 'uno' } }] });
        await agent.raw('describe', {});
        // The page's next check runs once the last is 5 seconds old: asked after that, it checks in this state.
        await sleep(Math.max(0, checked + HEALTH_EVERY_MS + 700 - Date.now()));
        const page = await browser.get(browser.path('/'));
        // One more refused session after the page's check: the log still says it once.
        await agent.raw('read', READ);
        const aboutVersion = () => messages(server.output().slice(mark)).filter((m) => /\bversion/i.test(m));
        await waitFor('a message in serve\'s log about the server\'s version', async () => aboutVersion().length > 0, 3000).catch(() => {});
        const logged = aboutVersion();
        if (logged.length !== 1) {
          problems.push(`serve's log says it ${logged.length} times, not once; after the change it said:\n${server.output().slice(mark)}`);
        }
        if (logged.length > 0 && !saysRestart(logged[0]!)) problems.push(`serve's log does not say to stop serve and start it again: ${JSON.stringify(logged[0])}`);
        const blocks = pageBlocks(page.text);
        const unreachable = blocks.filter((b) => /not reachable/i.test(b));
        if (unreachable.length > 0) problems.push(`the review page says the database is not reachable: ${JSON.stringify(unreachable)}`);
        if (!blocks.some((b) => /\bversion/i.test(b) && pageSaysRestart(b))) {
          problems.push(`the review page does not say what the log says (the server's version, and to stop serve and start it again); what it says: ${JSON.stringify(blocks.slice(0, 40))}`);
        }
      } finally {
        proxy.set({});
      }
    } finally {
      await agent.close();
    }
  } finally {
    await server.stop();
  }
  assert.deepEqual(problems, []);
});

/**
 * The sentences of a text that show the version given at login as one that names the server's own
 * major version, and still say that it differs ("but"): "The server named Postgres 15.20 at login,
 * but its server_version_num is 150020 (Postgres 15)." A version shown as it was given (quoted with
 * its space, or with a token for a character that does not show) does not start with the major
 * version, and is not one of them.
 */
function contradictions(text: string): string[] {
  return unwrapped(text)
    .split(/(?<=\.)\s+/)
    .filter((sentence) => {
      const shown = /\bnamed (?:Postgres )?(.+?) at login\b/.exec(sentence)?.[1];
      const major = shown === undefined ? undefined : /^(\d+)(?!\d)/.exec(shown)?.[1];
      return major !== undefined && Number(major) === PG_MAJOR && /\bbut\b/.test(sentence);
    });
}

/** serve started on a configuration: whether it started (it is stopped again), and what it said. */
async function serveOutcome(dir: string, port: number): Promise<{ started: boolean; output: string }> {
  try {
    const server = await startServer({ cwd: project, dir, port });
    const output = server.output();
    await server.stop();
    return { started: true, output };
  } catch (error) {
    const e = error as { output?: string; message: string };
    if (e.output === undefined) throw error;
    return { started: false, output: e.output };
  }
}

test('PG-F6-03 (F6): a login version with a leading space, or a control character, before the server\'s own: at init, at serve start and on a later session, a refusal does not name it as the server\'s own major version while saying it differs, and holds no control character', async () => {
  const own = (await su.query('SHOW server_version')).rows[0].server_version as string;
  const made = await init('oddlogin');
  assert.equal(made.result.code, 0, said(made.result));
  const problems: string[] = [];
  const check = (where: string, text: string) => {
    for (const sentence of contradictions(text)) problems.push(`${where}: the sentence contradicts itself: ${JSON.stringify(sentence)}`);
    if (/[\x00-\x08\x0b-\x1f\x7f]/.test(text)) problems.push(`${where}: a control character reached the text: ${JSON.stringify(text.slice(0, 600))}`);
  };
  for (const [n, what, login] of [
    [1, 'a leading space', ` ${own}`],
    [2, 'a control character (U+0001) first', `\x01${own}`],
  ] as const) {
    proxy.set({ login });
    let run;
    try {
      run = await init(`oddinit${n}`);
    } finally {
      proxy.set({});
    }
    // The refusal itself is on standard error; the Database section printed before it does not count.
    if (run.result.code !== 0) check(`init, with ${what} in the login version`, run.result.stderr.trim() ? run.result.stderr : run.result.stdout);
    proxy.set({ login });
    try {
      const start = await serveOutcome(made.dir, made.port);
      if (!start.started) {
        const at = start.output.indexOf('chopmark:');
        check(`serve start, with ${what} in the login version`, at >= 0 ? start.output.slice(at) : start.output);
      }
    } finally {
      proxy.set({});
    }
    const server = await startServer({ cwd: project, dir: made.dir, port: made.port });
    try {
      const agent = await connectAgent(server.base, tokenIn(made.client));
      try {
        assert.equal((await agent.raw('read', READ)).isError, false, 'a session as the server tells it');
        proxy.set({ login });
        try {
          const answer = await agent.raw('read', READ);
          if (answer.isError) check(`a later session, with ${what} in the login version`, answer.text);
        } finally {
          proxy.set({});
        }
      } finally {
        await agent.close();
      }
    } finally {
      await server.stop();
    }
  }
  assert.deepEqual(problems, []);
});
