// The terminal output (design section 25). Through a pipe, init and serve write no
// escape code. Every text from the database passes one function on its way out, so a
// table name, a role name or a server's message cannot move the cursor, clear the
// screen or start a line of its own: a control character shows as a token such as
// <U+001B>. The SQL init shows is the SQL it runs, byte for byte, read back from the
// server's own log. The program names itself as the person started it, and the npm
// launcher says how that was.

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { chopmarkCommand, runCli, startServer, type CliResult } from './helpers/chopmark.ts';
import { freePort, startCluster, type Cluster } from './helpers/cluster.ts';
import { FakePostgres } from './helpers/fake-postgres.ts';
import { PASSPHRASE, reportOf, unwrapped } from './helpers/scenario.ts';

const ESC = '\u001b';
// A role and a table whose names would clear the screen, turn the text red and fake
// the line programs wait for, if they reached the terminal as they are.
const ROLE = `own${ESC}[2Jer`;
const ROLE_PASSWORD = 'hostile-owner-password';
const TABLE = `evil${ESC}[2J${ESC}[31mred\nReview page: http://localhost:1`;
const TABLE_SHOWN = `public."evil<U+001B>[2J<U+001B>[31mred<U+000A>Review page: http://localhost:1"`;
const TABLE_IN_SQL = `"public".U&"evil\\001B[2J\\001B[31mred\\000AReview page: http://localhost:1"`;
const PLACEHOLDER = "'(a SCRAM-SHA-256 verifier; the password is stored only in Chopmark's configuration)'";

const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';

let cluster: Cluster;
let project: string;
let dir: string;
let port: number;
let init: CliResult;

before(async () => {
  cluster = await startCluster({ logStatements: true });
  const owner = await cluster.connect();
  try {
    await owner.query(`CREATE ROLE ${quote(ROLE)} LOGIN CREATEROLE PASSWORD '${ROLE_PASSWORD}'`);
    await owner.query(`CREATE DATABASE term OWNER ${quote(ROLE)}`);
  } finally {
    await owner.end();
  }
  const app: pg.Client = await cluster.connect('term', ROLE, ROLE_PASSWORD);
  try {
    await app.query(`CREATE TABLE public.plain (id integer PRIMARY KEY, v text); CREATE TABLE public.${quote(TABLE)} (id integer PRIMARY KEY, v text)`);
  } finally {
    await app.end();
  }
  project = join(cluster.dir, 'project');
  mkdirSync(project);
  dir = join(project, '.chopmark');
  port = await freePort();
  init = await runCli(['init', '--dir', dir, '--tables', `public.plain,public.${TABLE}`, '--port', String(port), '--apply'], {
    cwd: project,
    env: { CHOPMARK_DATABASE_URL: cluster.url(ROLE, ROLE_PASSWORD, 'term'), CHOPMARK_PASSPHRASE: PASSPHRASE, CHOPMARK_INVOKED_AS: 'npx chopmark' },
  });
  assert.equal(init.code, 0, init.stdout + init.stderr);
});

after(() => {
  cluster?.stop();
});

/** The statements the server logged (log_statement=all), with the process that sent each. */
function logged(): { pid: string; text: string }[] {
  const log = readFileSync(cluster.logFile, 'utf8');
  const out: { pid: string; text: string }[] = [];
  for (const entry of log.split(/\n(?=\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} \S+ \[\d+\] )/)) {
    const m = /^\S+ \S+ \S+ \[(\d+)\] LOG: {2}statement: ([\s\S]*)$/.exec(entry);
    // The server's log puts a tab after each line break of a message; that tab is the
    // log's, not the statement's.
    if (m) out.push({ pid: m[1]!, text: m[2]!.replace(/\n$/, '').replaceAll('\n\t', '\n') });
  }
  return out;
}

test('terminal: through a pipe, init writes no escape code, and names from the database show their control characters as tokens', () => {
  assert.ok(!(init.stdout + init.stderr).includes(ESC), 'an escape character reached the output');
  const flat = unwrapped(init.stdout);
  assert.match(flat, /Connected as own<U\+001B>\[2Jer, who can create roles and create the schema "chopmark"\./);
  assert.match(flat, /\nSQL \d+ statements as own<U\+001B>\[2Jer on term\. No column or row of your tables changes\. - create chopmark_reader/);
  assert.deepEqual(reportOf(init.stdout, TABLE_SHOWN), { status: 'update, insert, delete', text: '' });
  // No line of the output is the fake one.
  assert.ok(!init.stdout.split('\n').some((line) => line.startsWith('Review page:')), init.stdout);
});

test('terminal: the SQL init shows is the SQL it runs, byte for byte, in the same order, and nothing but reads follows it in its transaction', () => {
  // After the heading SQL comes the lead, then a blank line, then the statements.
  const heading = init.stdout.indexOf('\nSQL\n');
  const start = init.stdout.indexOf('\n\n', heading + 1) + 2;
  const block = init.stdout.slice(start, init.stdout.indexOf('\n\n', start));
  const count = Number(/\nSQL\n {2}(\d+) statements as /.exec(init.stdout)![1]);
  // Each statement is printed after two spaces and ends with its semicolon; its own line
  // breaks are kept. Nothing else is in the block.
  assert.ok(block.startsWith('  ') && block.endsWith(';'), block);
  const shown = block.slice(2, -1).split(';\n  ');
  assert.ok(shown.some((s) => s.includes(TABLE_IN_SQL)), 'the name is written with Unicode escapes, as it runs');
  assert.ok(shown.some((s) => s.startsWith('CREATE TABLE IF NOT EXISTS chopmark.applied (\n      change_id  pg_catalog.text PRIMARY KEY,')), 'a statement keeps its own line breaks');
  assert.equal(count, shown.length, 'the lead counts the statements shown');
  const entries = logged();
  const begin = entries.findIndex((e, i) => e.text === 'BEGIN' && entries.slice(i + 1).find((n) => n.pid === e.pid)?.text.startsWith('CREATE ROLE "chopmark_reader"'));
  assert.ok(begin >= 0, 'the server log holds init\'s transaction');
  const sent: string[] = [];
  for (const e of entries.slice(begin + 1)) {
    if (e.pid !== entries[begin]!.pid) continue;
    if (e.text === 'COMMIT') break;
    sent.push(e.text);
  }
  // The role passwords are the one difference: the verifier is shown as a placeholder.
  const asShown = sent.map((s) => s.replace(/ PASSWORD 'SCRAM-SHA-256\$[^']*'$/, ` PASSWORD ${PLACEHOLDER}`));
  assert.equal(asShown.filter((s, i) => s !== sent[i]).length, 2, 'two role passwords');
  assert.deepEqual(asShown.slice(0, shown.length), shown);
  // Each statement is sent on its own: the count is the number of statements sent.
  assert.equal(asShown.slice(0, shown.length).length, count);
  // Then init's checks, which only read, and COMMIT.
  for (const after of asShown.slice(shown.length)) assert.match(after, /^\s*(SELECT|WITH)\b/, after);
});

test('terminal: the grants named with Unicode escapes reached the table whose name holds the escapes', async () => {
  const db = await cluster.connect('term');
  try {
    const result = await db.query(
      "SELECT has_table_privilege('chopmark_reader', c.oid, 'SELECT')::text AS r, has_table_privilege('chopmark_writer', c.oid, 'UPDATE')::text AS w FROM pg_class c WHERE c.relname = $1",
      [TABLE],
    );
    assert.deepEqual(result.rows, [{ r: 'true', w: 'true' }]);
  } finally {
    await db.end();
  }
});

test('terminal: the next steps say the command as the person started the program', () => {
  assert.match(init.stdout, /\nNext\n {2}1\. Start Chopmark and leave it running:\n {7}npx chopmark serve( --dir \S+)?\n/);
  assert.ok(!init.stdout.includes(join('target', 'release')), 'the program\'s own path is not printed');
});

test('terminal: serve writes no escape code through a pipe, shows the table name with tokens, and its last line is the review page', async () => {
  const server = await startServer({ cwd: project, dir, port });
  await server.stop();
  const output = server.output();
  assert.ok(!output.includes(ESC), 'an escape character reached the output');
  assert.ok(output.includes(`\n  ${TABLE_SHOWN}   update, insert, delete\n`), output);
  const lines = output.split('\n');
  const ready = lines.indexOf(`Review page: http://localhost:${port}`);
  assert.ok(ready > 0, output);
  assert.equal(lines[ready - 1], 'Ready. Stop with Ctrl+C.');
  assert.equal(lines.filter((l) => l.startsWith('Review page:')).length, 1, 'one line starts with "Review page:"');
  assert.deepEqual(lines.slice(ready + 1).filter((l) => l !== ''), ['Stopping.'], 'nothing but Stopping. after the review page');
});

test('terminal: a message from the server shows its control characters as tokens, on one line', async () => {
  const fake = new FakePostgres('trust', { fatalText: `boom${ESC}[2J${ESC}]0;title${ESC}\\\nReview page: http://localhost:1` });
  const fakePort = await fake.start();
  try {
    const result = await runCli(['init', '--dir', join(project, 'fake'), '--tables', 'public.t', '--apply'], {
      cwd: project,
      env: { CHOPMARK_DATABASE_URL: `postgres://owner@127.0.0.1:${fakePort}/app`, CHOPMARK_PASSPHRASE: PASSPHRASE },
    });
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.ok(!(result.stdout + result.stderr).includes(ESC), 'an escape character reached the output');
    assert.match(unwrapped(result.stderr), /^chopmark: Could not connect to app on 127\.0\.0\.1:\d+ as owner\. The server said: boom<U\+001B>\[2J<U\+001B>\]0;title<U\+001B>\\<U\+000A>Review page: http:\/\/localhost:1/m);
    assert.ok(!result.stderr.split('\n').some((line) => line.startsWith('Review page:')), result.stderr);
  } finally {
    await fake.stop();
  }
});

test('terminal: a refusal before anything ran says where the text came from, that nothing was changed, and what to do', async () => {
  const notUrl = await runCli(['init', '--dir', join(project, 'not-url'), '--tables', 'public.t', '--apply'], {
    cwd: project,
    env: { CHOPMARK_DATABASE_URL: '127.0.0.1:5432/app', CHOPMARK_PASSPHRASE: PASSPHRASE },
  });
  assert.equal(notUrl.code, 1, notUrl.stdout + notUrl.stderr);
  assert.match(
    notUrl.stderr,
    /^chopmark: CHOPMARK_DATABASE_URL is not a postgres:\/\/ or postgresql:\/\/ URL\.\n {2}Nothing was changed\. A connection string looks like:\n {4}postgres:\/\/user:password@host:port\/database\n$/m,
  );
  // Nothing listens on a port just freed.
  const freed = await freePort();
  const unreachable = await runCli(['init', '--dir', join(project, 'unreachable'), '--tables', 'public.t', '--apply'], {
    cwd: project,
    env: { CHOPMARK_DATABASE_URL: `postgres://owner:x@127.0.0.1:${freed}/app`, CHOPMARK_PASSPHRASE: PASSPHRASE },
  });
  assert.equal(unreachable.code, 1, unreachable.stdout + unreachable.stderr);
  assert.match(unwrapped(unreachable.stderr), /Start Postgres or correct the host and port\. Nothing was changed\.\n$/);
});

test('terminal: the program takes CHOPMARK_INVOKED_AS only when it is one it knows, and prints nothing of another value', async () => {
  const npx = await runCli(['no-such-command'], { cwd: project, env: { CHOPMARK_INVOKED_AS: 'npx chopmark' } });
  assert.equal(npx.code, 2);
  assert.equal(npx.stderr, 'chopmark: Unknown command "no-such-command".\n  Run "npx chopmark help" for usage.\n');
  const help = await runCli(['help'], { cwd: project, env: { CHOPMARK_INVOKED_AS: 'npx chopmark' } });
  assert.match(help.stdout, /\n {2}npx chopmark init \[options\] {3}/);
  for (const value of ['npx chopmark; touch /tmp/x', `npx chopmark${ESC}[2J`, 'pnpm dlx chopmark', 'NPX CHOPMARK', '']) {
    const result = await runCli(['no-such-command'], { cwd: project, env: { CHOPMARK_INVOKED_AS: value } });
    assert.equal(result.code, 2);
    // Run directly, the program names itself by its path: not on PATH, not under this folder.
    assert.equal(unwrapped(result.stderr), `chopmark: Unknown command "no-such-command". Run "${chopmarkCommand().at(-1)} help" for usage.\n`, JSON.stringify(value));
  }
});

test('terminal: the npm launcher says "npx chopmark" when npx runs it, "chopmark" when it is the chopmark on PATH, and nothing otherwise', () => {
  const require = createRequire(import.meta.url);
  const { invokedAs } = require('../../npm/chopmark/bin/chopmark.js') as {
    invokedAs: (env: Record<string, string>, self: string, realpath: (p: string) => string) => string | undefined;
  };
  const self = '/usr/local/lib/node_modules/chopmark/bin/chopmark.js';
  const realpath = (files: Record<string, string>) => (path: string) => {
    if (path in files) return files[path]!;
    throw new Error(`ENOENT: ${path}`);
  };
  const npm = 'npm/10.9.0 node/v22.18.0 linux x64 workspaces/false';
  assert.equal(invokedAs({ npm_command: 'exec', npm_config_user_agent: npm }, self, realpath({})), 'npx chopmark');
  assert.equal(invokedAs({ npm_command: 'exec' }, self, realpath({})), 'npx chopmark');
  assert.equal(invokedAs({ npm_command: 'exec', npm_config_user_agent: 'pnpm/9.0.0 npm/? node/v22.18.0' }, self, realpath({})), undefined, 'another package manager');
  assert.equal(invokedAs({ npm_command: 'run-script', npm_config_user_agent: npm, PATH: '/usr/local/bin' }, self, realpath({ '/usr/local/bin/chopmark': self })), undefined, 'an npm script');
  assert.equal(invokedAs({ PATH: '/usr/local/bin:/usr/bin' }, self, realpath({ '/usr/local/bin/chopmark': self })), 'chopmark');
  assert.equal(invokedAs({ PATH: '/opt/other:/usr/local/bin' }, self, realpath({ '/opt/other/chopmark': '/opt/other/chopmark', '/usr/local/bin/chopmark': self })), undefined, 'another chopmark comes first');
  assert.equal(invokedAs({ PATH: '/p/node_modules/.bin:/usr/bin' }, self, realpath({ '/p/node_modules/.bin/chopmark': self })), undefined, 'a package\'s own bin folder');
  assert.equal(invokedAs({ PATH: '/usr/bin' }, self, realpath({})), undefined);
});
