// chopmark init and serve from the command line (sections 8 and 9): the
// capability check comes first; the SQL runs only after "apply"; the client
// configuration is written only where told; serve refuses a different database.
// Section 14's rough edges: the client file is kept out of git; a taken port is
// said in a plain sentence.
//
// Design section 21.2: init no longer prints a command that would make an
// unsupported table supported; it prints the reason. The options that did
// (--acknowledge-trigger, --automatic, --accept-unseen-effects) and
// --allow-unencrypted-remote-database are refused by name, and a configuration
// written by an earlier build that holds what they set is refused at serve start.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { isAbsolute, join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { chopmarkCommand, runCli, startServer } from './helpers/chopmark.ts';
import { APP_OWNER, APP_OWNER_PASSWORD, createAppDatabase, freePort, startCluster, type Cluster } from './helpers/cluster.ts';
import { reportOf, unwrapped } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE customers (id integer PRIMARY KEY, plan text);
INSERT INTO customers VALUES (1, 'free');
CREATE TABLE orders (id integer PRIMARY KEY, total numeric);
INSERT INTO orders VALUES (1, 10);
`;
const PASSPHRASE = 'a passphrase long enough';

let cluster: Cluster;
let appUrl: string;
let owner: pg.Client;
let project: string;

before(async () => {
  cluster = await startCluster();
  appUrl = await createAppDatabase(cluster, 'app', SCHEMA);
  owner = await cluster.connect('app');
  await owner.query("CREATE ROLE plain_user LOGIN PASSWORD 'plain-password'");
  await owner.query('GRANT SELECT ON customers TO plain_user');
  project = join(cluster.dir, 'project');
  mkdirSync(project);
});

after(async () => {
  await owner?.end().catch(() => {});
  cluster?.stop();
});

async function roleExists(name: string): Promise<boolean> {
  return ((await owner.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [name])).rowCount ?? 0) > 0;
}

function init(args: string[], env: Record<string, string>, input?: string) {
  return runCli(['init', ...args], { cwd: project, env: { CHOPMARK_PASSPHRASE: PASSPHRASE, ...env }, input });
}

test('init refuses, before asking anything else, when the connecting user cannot create roles; nothing is changed', async () => {
  const result = await init(['--dir', join(project, 'd1'), '--role-prefix', 'refused', '--apply'], { CHOPMARK_DATABASE_URL: cluster.url('plain_user', 'plain-password', 'app') });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /^chopmark: plain_user cannot set Chopmark up in app\.\n/m);
  assert.match(result.stderr, /\n {2}plain_user cannot create roles\.\n/);
  assert.match(result.stderr, /\n {2}Nothing was changed\.\n\nTo fix\n {2}A superuser can allow it:\n {4}ALTER ROLE "plain_user" CREATEROLE;\n/);
  assert.doesNotMatch(result.stdout, /Tables|CREATE ROLE/);
  assert.equal(await roleExists('refused_reader'), false);
  assert.equal(existsSync(join(project, 'd1')), false);
});

test('init prints the role and schema SQL and runs nothing unless "apply" is typed', async () => {
  const result = await init(['--dir', join(project, 'd2'), '--role-prefix', 'declined', '--tables', 'public.customers'], { CHOPMARK_DATABASE_URL: appUrl }, 'no\n');
  assert.equal(result.code, 1);
  assert.match(result.stdout, /CREATE ROLE "declined_reader" WITH LOGIN NOSUPERUSER/);
  // Design section 23, D2: each action the table supports is granted.
  assert.match(result.stdout, /GRANT SELECT, UPDATE, INSERT, DELETE ON TABLE "public"."customers" TO "declined_writer"/);
  assert.match(result.stdout, /GRANT INSERT, SELECT ON TABLE chopmark\.applied TO "declined_writer"/);
  assert.doesNotMatch(result.stdout, /SCRAM-SHA-256\$/, 'the printed SQL does not include the verifier');
  assert.match(result.stdout, /\nNothing has changed yet\.\nType apply to run these \d+ statements, anything else to stop: no\n/);
  assert.match(result.stderr, /^chopmark: Nothing was changed\.\n {2}The SQL runs only when you type apply\. Run init again when you are ready\.\n/m);
  assert.equal(await roleExists('declined_reader'), false);
  assert.equal(existsSync(join(project, 'd2', 'config.json')), false);
});

test('init runs the SQL after "apply" is typed, stores the passphrase only as a salted scrypt hash, and writes its data directory privately', async () => {
  const dir = join(project, 'd3');
  const result = await init(['--dir', dir, '--role-prefix', 'typed', '--tables', 'public.customers', '--port', '7999'], { CHOPMARK_DATABASE_URL: appUrl }, 'apply\n');
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.equal(await roleExists('typed_reader'), true);
  assert.equal(await roleExists('typed_writer'), true);
  const configText = readFileSync(join(dir, 'config.json'), 'utf8');
  assert.ok(!configText.includes(PASSPHRASE), 'the passphrase is not stored');
  const config = JSON.parse(configText);
  assert.equal(config.passphrase.algorithm, 'scrypt');
  assert.ok(config.passphrase.N >= 2 ** 17);
  assert.equal(config.tokenSha256.length, 64);
  assert.equal(statSync(join(dir, 'config.json')).mode & 0o777, 0o600);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(readFileSync(join(dir, '.gitignore'), 'utf8').trim().split('\n').pop(), '*');
  // The address and the header each stand alone on a line, ready to paste.
  assert.match(
    result.stdout,
    /\nAgent\n {2}Shown once\. Chopmark keeps only a hash of the agent token\. Copy both now\.\n {2}Address\n {4}http:\/\/localhost:7999\/mcp\n {2}Header\n {4}Authorization: Bearer [A-Za-z0-9_-]{43}\n {2}Lost the agent token: run init again with --replace\.\n/,
  );
});

test('init --client claude writes the Claude Code configuration only into the file it was told, keeping other servers', async () => {
  const path = join(project, 'client', 'mcp.json');
  mkdirSync(join(project, 'client'));
  writeFileSync(path, JSON.stringify({ mcpServers: { other: { type: 'stdio', command: 'x' } } }));
  const result = await init(
    ['--dir', join(project, 'd4'), '--role-prefix', 'client', '--tables', 'public.customers', '--port', '7998', '--client', 'claude', '--client-config', path, '--apply'],
    { CHOPMARK_DATABASE_URL: appUrl },
  );
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const written = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(written.mcpServers.other, { type: 'stdio', command: 'x' });
  assert.equal(written.mcpServers.chopmark.type, 'http');
  assert.equal(written.mcpServers.chopmark.url, 'http://localhost:7998/mcp');
  assert.match(written.mcpServers.chopmark.headers.Authorization, /^Bearer [A-Za-z0-9_-]{43}$/);
  assert.doesNotMatch(result.stdout, /Bearer |\nAgent\n/, 'the token is written to the file, not printed');
  assert.ok(!result.stdout.includes(written.mcpServers.chopmark.headers.Authorization.slice('Bearer '.length)), 'the token is not printed');
  // Without --client-config the file goes into the directory init runs in.
  const result2 = await init(['--dir', join(project, 'd5'), '--role-prefix', 'clienttwo', '--tables', 'public.customers', '--client', 'claude', '--apply'], { CHOPMARK_DATABASE_URL: appUrl });
  assert.equal(result2.code, 0, result2.stdout + result2.stderr);
  assert.equal(statSync(join(project, '.mcp.json')).mode & 0o777, 0o600);
});

test('init refuses to overwrite an existing configuration unless --replace; with --replace the grants follow the new table list', async () => {
  const dir = join(project, 'd6');
  const first = await init(['--dir', dir, '--role-prefix', 'again', '--tables', 'public.customers,public.orders', '--apply'], { CHOPMARK_DATABASE_URL: appUrl });
  assert.equal(first.code, 0, first.stdout + first.stderr);
  const refused = await init(['--dir', dir, '--role-prefix', 'again', '--tables', 'public.customers', '--apply'], { CHOPMARK_DATABASE_URL: appUrl });
  assert.equal(refused.code, 1);
  assert.match(unwrapped(refused.stderr), /already exists\. Pass --replace/);
  const second = await init(['--dir', dir, '--role-prefix', 'again', '--tables', 'public.customers', '--apply', '--replace'], { CHOPMARK_DATABASE_URL: appUrl });
  assert.equal(second.code, 0, second.stdout + second.stderr);
  assert.match(second.stdout, /ALTER ROLE "again_writer"/);
  assert.match(second.stdout, /REVOKE ALL ON TABLE "public"."orders" FROM "again_writer"/);
  const grants = await owner.query("SELECT has_table_privilege('again_writer', 'orders', 'UPDATE')::text AS upd, has_table_privilege('again_writer', 'customers', 'UPDATE')::text AS cust");
  assert.deepEqual(grants.rows[0], { upd: 'false', cust: 'true' });
});

test('init prints the reason for each table it cannot support, and no command or option that would make it supported', async () => {
  const app = await cluster.connect('app', APP_OWNER, APP_OWNER_PASSWORD);
  try {
    await app.query(`
      CREATE TABLE audited (id integer PRIMARY KEY, v text, updated_at timestamptz NOT NULL DEFAULT now());
      CREATE FUNCTION touch_audited() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at := clock_timestamp(); RETURN NEW; END $$;
      CREATE TRIGGER touch_audited BEFORE UPDATE ON audited FOR EACH ROW EXECUTE FUNCTION touch_audited();
      CREATE TABLE loose (id integer, v text);
    `);
  } finally {
    await app.end();
  }
  const dir = join(project, 'd7');
  const first = await init(['--dir', dir, '--role-prefix', 'nextcmd', '--tables', 'public.audited,public.loose', '--apply'], { CHOPMARK_DATABASE_URL: appUrl });
  assert.equal(first.code, 0, first.stdout + first.stderr);
  assert.deepEqual(reportOf(first.stdout, 'public.audited'), {
    status: 'insert, delete',
    text: 'No update: trigger "touch_audited" runs on update (a row trigger); changing a table with a trigger that runs on update is not supported in this release',
  });
  assert.deepEqual(reportOf(first.stdout, 'public.loose'), { status: 'nothing (it can read the table)', text: 'Not supported: it has no primary key' });
  assert.match(unwrapped(first.stdout), /Only changing the table itself lifts what it does not support; init cannot\./);
  // No table takes an update: step 3 names the first that takes any change.
  assert.match(unwrapped(first.stdout), / 3\. Ask it to read a row of public\.audited, then to propose one small change to it\./);
  // A table that takes an update is named before one listed earlier that takes only inserts and deletes.
  const both = await init(['--dir', join(project, 'd7b'), '--role-prefix', 'stepthree', '--tables', 'public.audited,public.customers', '--apply'], { CHOPMARK_DATABASE_URL: appUrl });
  assert.equal(both.code, 0, both.stdout + both.stderr);
  assert.match(unwrapped(both.stdout), / 3\. Ask it to read a row of public\.customers, then to propose one small change to it\./);
  for (const gone of ['To set Chopmark up again', 'init --replace', '--acknowledge-trigger', '--automatic', '--accept-unseen-effects', 'read from its source']) {
    assert.ok(!first.stdout.includes(gone), `init printed ${gone}:\n${first.stdout}`);
  }
  // Design section 15.3: run directly, the command printed names the program by its absolute path.
  const lines = first.stdout.split('\n');
  const next = lines[lines.indexOf('  1. Start Chopmark and leave it running:') + 1]!;
  assert.match(next, /^ {7}\S/, `the command stands alone on its line: ${JSON.stringify(next)}`);
  const words = next.trim().split(' ');
  assert.ok(isAbsolute(words[0]!), `the command does not name the program by its absolute path: ${words[0]}`);
  assert.equal(words[0], chopmarkCommand().at(-1), 'the command names the program that ran');
  // The data directory, under the folder init ran in, is named from it.
  assert.deepEqual(words.slice(1), ['serve', '--dir', 'd7']);
});

test('the options removed in this release are refused by name, before anything is asked or connected to; nothing is changed', async () => {
  for (const [option, reason] of [
    ['--acknowledge-trigger', 'changing a table with a trigger that runs on update is not supported in this release'],
    ['--automatic', 'changing a table whose columns a trigger sets on update is not supported in this release'],
    ['--accept-unseen-effects', 'changing a table where code Chopmark cannot show runs on update is not supported in this release'],
  ] as const) {
    const dir = join(project, `removed${option}`);
    const result = await init(['--dir', dir, '--role-prefix', 'removed', '--tables', 'public.customers', option, 'public.customers.x', '--apply'], { CHOPMARK_DATABASE_URL: appUrl });
    assert.equal(result.code, 2, result.stdout + result.stderr);
    assert.equal(unwrapped(result.stderr), `chopmark: The option ${option} was removed: ${reason}. Run "${chopmarkCommand().at(-1)} help" for usage.\n`);
    assert.equal(result.stdout, '');
    assert.equal(existsSync(dir), false);
  }
  const result = await init(['--dir', join(project, 'removed-tls'), '--tables', 'public.customers', '--allow-unencrypted-remote-database', '--apply'], { CHOPMARK_DATABASE_URL: appUrl });
  assert.equal(result.code, 2, result.stdout + result.stderr);
  assert.match(unwrapped(result.stderr), /^chopmark: The option --allow-unencrypted-remote-database was removed: a database on another machine is reached only with sslmode=verify-full, and an unencrypted connection to one is not supported in this release\. Run "[^"]+ help" for usage\.\n$/);
  assert.equal(await roleExists('removed_reader'), false);
  // serve refuses them too, and the help text no longer offers them.
  const serve = await runCli(['serve', '--dir', join(project, 'd3'), '--automatic', 'public.customers.x'], { cwd: project });
  assert.equal(serve.code, 2);
  assert.match(unwrapped(serve.stderr), /The option --automatic was removed/);
  const help = await runCli(['help'], { cwd: project });
  for (const option of ['--acknowledge-trigger', '--automatic', '--accept-unseen-effects', '--allow-unencrypted-remote-database']) {
    assert.ok(!help.stdout.includes(option), `help offers ${option}`);
  }
});

test('serve refuses a configuration written by an earlier version that holds a removed setting, says what it holds and to run init --replace; init --replace sets it up again', async () => {
  const dir = join(project, 'd-earlier');
  const first = await init(['--dir', dir, '--role-prefix', 'earlier', '--tables', 'public.customers', '--apply'], { CHOPMARK_DATABASE_URL: appUrl });
  assert.equal(first.code, 0, first.stdout + first.stderr);
  const configPath = join(dir, 'config.json');
  const current = readFileSync(configPath, 'utf8');
  for (const [change, said] of [
    [(c: any) => Object.assign(c.tables[0], { automaticColumns: ['plan'], acknowledgedTriggers: [], acceptUnseenEffects: false }), 'automatic columns (public.customers.plan)'],
    [(c: any) => Object.assign(c.tables[0], { automaticColumns: [], acknowledgedTriggers: ['touch'], acceptUnseenEffects: false }), 'acknowledged triggers (public.customers.touch)'],
    [(c: any) => Object.assign(c.tables[0], { automaticColumns: [], acknowledgedTriggers: [], acceptUnseenEffects: true }), 'accept unseen effects (public.customers)'],
    [(c: any) => Object.assign(c, { allowUnencryptedRemoteDatabase: true }), 'an unencrypted connection to a database on another machine (--allow-unencrypted-remote-database)'],
  ] as const) {
    const config = JSON.parse(current);
    change(config);
    writeFileSync(configPath, JSON.stringify(config));
    const result = await runCli(['serve', '--dir', dir, '--port', String(await freePort())], { cwd: project });
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.match(unwrapped(result.stderr), /^chopmark: \S+config\.json was written by an earlier version of Chopmark and holds settings that are not supported in this release: /);
    assert.ok(unwrapped(result.stderr).includes(said), `${said}: ${result.stderr}`);
    assert.match(unwrapped(result.stderr), /chopmark init --replace/);
    assert.doesNotMatch(result.stdout, /Review page:/);
  }
  const again = await init(['--dir', dir, '--role-prefix', 'earlier', '--tables', 'public.customers', '--apply', '--replace'], { CHOPMARK_DATABASE_URL: appUrl });
  assert.equal(again.code, 0, again.stdout + again.stderr);
  const replaced = readFileSync(configPath, 'utf8');
  for (const gone of ['automaticColumns', 'acknowledgedTriggers', 'acceptUnseenEffects', 'allowUnencryptedRemoteDatabase']) assert.ok(!replaced.includes(gone), gone);
  const server = await startServer({ cwd: project, dir, port: await freePort() });
  await server.stop();
});

test('serve refuses role connection strings that reach another machine with any mode but verify-full, before connecting, and says to run init --replace', async () => {
  const dir = join(project, 'd-earlier-tls');
  const first = await init(['--dir', dir, '--role-prefix', 'earliertls', '--tables', 'public.customers', '--apply'], { CHOPMARK_DATABASE_URL: appUrl });
  assert.equal(first.code, 0, first.stdout + first.stderr);
  const configPath = join(dir, 'config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  // As an earlier build could write them: another machine (a documentation address), sslmode=require.
  for (const key of ['readerUrl', 'writerUrl']) config[key] = config[key].replace(/@127\.0\.0\.1:/, '@192.0.2.1:').replace(/sslmode=[a-z-]+/, 'sslmode=require');
  writeFileSync(configPath, JSON.stringify(config));
  const started = Date.now();
  const result = await runCli(['serve', '--dir', dir, '--port', String(await freePort())], { cwd: project });
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.ok(Date.now() - started < 5000, 'serve tried to connect');
  assert.match(unwrapped(result.stderr), /The connection string asks for sslmode=require, but 192\.0\.2\.1 is not this machine/);
  assert.match(unwrapped(result.stderr), /not supported in this release/);
  assert.match(unwrapped(result.stderr), /chopmark init --replace/);
  assert.ok(!unwrapped(result.stderr).includes(config.readerUrl.split('@')[0]), 'a connection string was printed');
});

test('init --client claude adds the client file to the .gitignore beside it, creating that file when absent, and says so', async () => {
  const dir = join(project, 'gitproj');
  mkdirSync(dir);
  const run = (replace: boolean) =>
    init(
      ['--dir', join(dir, '.chopmark'), '--role-prefix', 'gitignored', '--tables', 'public.customers', '--client', 'claude', '--client-config', join(dir, '.mcp.json'), '--apply', ...(replace ? ['--replace'] : [])],
      { CHOPMARK_DATABASE_URL: appUrl },
    );
  const entries = () => readFileSync(join(dir, '.gitignore'), 'utf8').split('\n').filter((line) => line === '/.mcp.json' || line === '.mcp.json').length;
  const first = await run(false);
  assert.equal(first.code, 0, first.stdout + first.stderr);
  assert.equal(entries(), 1);
  assert.match(first.stdout, /\.gitignore/);
  assert.match(first.stdout, /\/\.mcp\.json/);
  // An existing .gitignore keeps its lines and gains the entry once.
  writeFileSync(join(dir, '.gitignore'), 'node_modules/');
  const second = await run(true);
  assert.equal(second.code, 0, second.stdout + second.stderr);
  assert.equal(entries(), 1);
  assert.ok(readFileSync(join(dir, '.gitignore'), 'utf8').startsWith('node_modules/\n'));
  const third = await run(true);
  assert.equal(third.code, 0, third.stdout + third.stderr);
  assert.equal(entries(), 1, 'not added twice');
  // And git agrees, where git is installed.
  if (spawnSync('git', ['--version']).status === 0) {
    spawnSync('git', ['init', '-q'], { cwd: dir });
    assert.equal(spawnSync('git', ['check-ignore', '-q', '.mcp.json'], { cwd: dir }).status, 0, 'git ignores the client file');
  }
});

test('serve says in a plain sentence when its port is taken, and exits 1', async () => {
  const blocker = createServer();
  await new Promise<void>((resolveListen) => blocker.listen(0, '127.0.0.1', () => resolveListen()));
  const port = (blocker.address() as AddressInfo).port;
  try {
    const result = await runCli(['serve', '--dir', join(project, 'd4'), '--port', String(port)], { cwd: project });
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.match(unwrapped(result.stderr), new RegExp(`^chopmark: Port ${port} on 127\\.0\\.0\\.1 is already in use`));
    assert.match(unwrapped(result.stderr), /Stop it, or use --port <n> and give your agent http:\/\/localhost:<n>\/mcp\./);
    assert.doesNotMatch(unwrapped(result.stderr), /EADDRINUSE|os error|errno|Address already in use/i);
    assert.doesNotMatch(result.stdout, /Review page:/);
  } finally {
    await new Promise<void>((resolveClose) => blocker.close(() => resolveClose()));
  }
});

test('serve prints the database and tables and the review address, and refuses a database other than the one init saw', async () => {
  const dir = join(project, 'd3');
  const port = await freePort();
  const server = await startServer({ cwd: project, dir, port });
  try {
    assert.match(server.output(), new RegExp(`\\nDatabase\\n {2}app on 127\\.0\\.0\\.1:${cluster.port}, Postgres [^\\n]+\\n\\nTables for the agent\\n {2}public\\.customers {3}update, insert, delete\\n`));
    assert.match(server.output(), new RegExp(`Review page: http://localhost:${port}`));
  } finally {
    await server.stop();
  }
  // Point the stored connection strings at another database with the same tables.
  const admin = await cluster.connect();
  await admin.query(`CREATE DATABASE other OWNER ${APP_OWNER} TEMPLATE app`).catch(async () => {
    await admin.query(`CREATE DATABASE other OWNER ${APP_OWNER}`);
  });
  await admin.end();
  const configPath = join(dir, 'config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  // The role strings carry sslmode since design section 15 (finding 11), so the database name may be followed by "?".
  config.readerUrl = config.readerUrl.replace(/\/app(\?|$)/, '/other$1');
  config.writerUrl = config.writerUrl.replace(/\/app(\?|$)/, '/other$1');
  assert.match(config.readerUrl, /\/other(\?|$)/);
  writeFileSync(configPath, JSON.stringify(config));
  const result = await runCli(['serve', '--dir', dir, '--port', String(await freePort())], { cwd: project });
  assert.equal(result.code, 1);
  assert.match(unwrapped(result.stderr), /This is not the database Chopmark was set up for: database name is other, expected app/);
});

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}

test('finding 11: an owner password given as a query parameter is stored nowhere in the data directory, and the stored role strings still work', async () => {
  const dir = join(project, 'd9');
  const url = `postgres://127.0.0.1:${cluster.port}/app?user=${APP_OWNER}&password=${APP_OWNER_PASSWORD}`;
  const result = await init(['--dir', dir, '--role-prefix', 'queryparams', '--tables', 'public.customers', '--apply'], { CHOPMARK_DATABASE_URL: url });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const holding = filesUnder(dir).filter((file) => readFileSync(file, 'utf8').includes(APP_OWNER_PASSWORD));
  assert.deepEqual(holding, [], `the owner's password is stored in ${holding.join(', ')}`);
  assert.ok(!result.stdout.includes(APP_OWNER_PASSWORD), 'the password was printed');
  const server = await startServer({ cwd: project, dir, port: await freePort() });
  await server.stop();
});
