// MY-INIT-01 to MY-INIT-06 (engines plan 8.2 "Init"), with the twins of ../init-replace.test.ts
// in MY-INIT-03, and MY-INIT-04 (= MY-ACC-09). Plan 6.5 and 3.3: init over the socket makes the
// database `chopmark` with exactly two tables, the two accounts at the host it was seen as,
// records the socket peer's user id, and writes a version-2 configuration naming the engine;
// it refuses what it cannot set up before running anything (MySQL's CREATE USER, GRANT and
// CREATE TABLE commit at once and cannot be rolled back, so "nothing was changed" must come
// from checking first); a password crosses only the verified channel and is written into no
// log in clear; 0.3.0 refuses the configuration; a build without MySQL support refuses the
// string before connecting.
//
// Bugs these catch: marker tables made with another character set, collation, type, key or
// engine than the plan's (a case-insensitive change_id would let two changes share a marker);
// an installation id taken from UUID() (it carries the server's node id); accounts at '%';
// a configuration 0.3.0 would load; a refusal that comes after some SQL already committed;
// init --replace running beside a serve, or losing the old records; a role password in the
// general, slow or binary log.
//
// Assumptions: A2, A3, A5, A7, A8, A9, A10, A11, A35, A-D8 (a chopmark database that is not as
// init makes it is refused naming chopmark.applied, with "Nothing was changed").

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Browser, connectAgent, startServer, type CliResult } from '../helpers/chopmark.ts';
import { FakeMysql } from './helpers/fake-mysql.ts';
import { generalLogOf } from './helpers/inspect.ts';
import { MYSQLBINLOG, startMysql, type MysqlServer } from './helpers/mysql-server.ts';
import { APP_OWNER, APP_OWNER_PASSWORD, createAppDatabase, freePort, ownerUrl, PASSPHRASE, readConfig, runInit, unwrapped } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE customers (id INT PRIMARY KEY, plan VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO customers VALUES (1, 'free');
CREATE TABLE orders (id INT PRIMARY KEY, total DECIMAL(10,2)) ENGINE=InnoDB;
INSERT INTO orders VALUES (1, 10.00);
`;

const WITHOUT_MYSQL = 'This build of Chopmark was made without MySQL support. Nothing was changed.';
const EARLIER = process.env.CHOPMARK_TEST_EARLIER_COMMAND?.trim();
const POSTGRES_ONLY = process.env.CHOPMARK_TEST_POSTGRES_ONLY_COMMAND?.trim();

/** Server A logs every statement (general and slow logs) for MY-INIT-04; server B is "another server". */
let a: MysqlServer;
let b: MysqlServer;
let project: string;

before(async () => {
  a = await startMysql({ args: ['--slow-query-log=1', '--long-query-time=0'] });
  b = await startMysql();
  await createAppDatabase(a, SCHEMA);
  await createAppDatabase(b, SCHEMA);
  project = join(a.dir, 'project');
  mkdirSync(project);
});

after(async () => {
  await a?.stop();
  await b?.stop();
});

/** Runs another chopmark build (words separated by spaces) as runCli runs the one under test. */
function runOther(command: string, args: string[], env: Record<string, string>): Promise<CliResult> {
  const [program, ...prefix] = command.split(/\s+/);
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('CHOPMARK_')) clean[k] = v;
  return new Promise((resolveRun, reject) => {
    const child = spawn(program!, [...prefix, ...args], { cwd: project, env: { ...clean, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${command} ${args.join(' ')} did not finish in time:\n${stdout}\n${stderr}`));
    }, 20_000);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveRun({ code, stdout, stderr });
    });
  });
}

/** Every place in the configuration that records the user id `uid` (A10): a key, or a connection string's parameter, named like uid, peer or owner. */
function placesOfUid(config: any, uid: number): string[] {
  const out: string[] = [];
  const visit = (value: unknown, path: string) => {
    if (value === null || typeof value !== 'object') return;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/uid|peer|owner/i.test(k) && (v === uid || v === String(uid))) out.push(`${path}.${k}`);
      visit(v, `${path}.${k}`);
    }
  };
  visit(config, '$');
  for (const field of ['readerUrl', 'writerUrl']) {
    for (const [name, value] of new URL(config[field]).searchParams) {
      if (/uid|peer|owner/i.test(name) && value === String(uid)) out.push(`${field}?${name}`);
    }
  }
  return out;
}

/** Statements of the owner's connections since `from` that change something. */
async function ownerChanges(server: MysqlServer, from: number): Promise<string[]> {
  const root = await server.root();
  try {
    return (await generalLogOf(root, APP_OWNER))
      .slice(from)
      .filter((e) => e.command === 'Query' && /^\s*(CREATE|ALTER|DROP|GRANT|REVOKE|RENAME|INSERT|UPDATE|DELETE|REPLACE|SET\s+PASSWORD)\b/i.test(e.argument))
      .map((e) => e.argument);
  } finally {
    await root.end();
  }
}

async function ownerLogLength(server: MysqlServer): Promise<number> {
  const root = await server.root();
  try {
    return (await generalLogOf(root, APP_OWNER)).length;
  } finally {
    await root.end();
  }
}

async function rootRows(server: MysqlServer, sql: string): Promise<(string | null)[][]> {
  const root = await server.root();
  try {
    return await root.rows(sql);
  } finally {
    await root.end();
  }
}

test('MY-INIT-01: init over the socket makes the marker database and tables exactly as plan 6.5, the two accounts, records the socket peer\'s user id, and writes a version-2 configuration naming mysql, and the client file', async () => {
  const dir = join(project, 'd1');
  const port = await freePort();
  const result = await runInit(project, { dir, tables: ['app.customers', 'app.orders'], port, url: ownerUrl(a), clientConfig: 'd1.mcp.json' });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /MySQL 26\.10\.0/);
  // The marker database holds exactly the two tables, as plan 6.5 writes them.
  assert.deepEqual(await rootRows(a, "SELECT TABLE_NAME, TABLE_TYPE, ENGINE, CREATE_OPTIONS FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'chopmark' ORDER BY TABLE_NAME"), [
    ['applied', 'BASE TABLE', 'InnoDB', ''],
    ['installation', 'BASE TABLE', 'InnoDB', ''],
  ]);
  assert.deepEqual(
    await rootRows(a, "SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, CHARACTER_SET_NAME, COLLATION_NAME, IS_NULLABLE, COLUMN_KEY, COLUMN_DEFAULT, EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'chopmark' ORDER BY TABLE_NAME, ORDINAL_POSITION"),
    [
      ['applied', 'change_id', 'varchar(36)', 'ascii', 'ascii_bin', 'NO', 'PRI', null, ''],
      ['applied', 'digest', 'char(64)', 'ascii', 'ascii_bin', 'NO', '', null, ''],
      ['applied', 'approver', 'varchar(200)', 'utf8mb4', 'utf8mb4_bin', 'NO', '', null, ''],
      ['applied', 'applied_at', 'datetime(6)', null, null, 'NO', '', null, ''],
      // The seal (design 28 after audit M2, DW-4): a keyed MAC over each marker row.
      ['applied', 'mac', 'char(64)', 'ascii', 'ascii_bin', 'YES', '', null, ''],
      ['installation', 'only_row', 'tinyint', null, null, 'NO', 'PRI', null, ''],
      ['installation', 'id', 'char(36)', 'ascii', 'ascii_bin', 'NO', '', null, ''],
      ['installation', 'created_at', 'datetime(6)', null, null, 'NO', '', null, ''],
    ],
  );
  assert.deepEqual(await rootRows(a, "SELECT TABLE_NAME, CONSTRAINT_TYPE, ENFORCED FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = 'chopmark' ORDER BY TABLE_NAME, CONSTRAINT_TYPE"), [
    ['applied', 'PRIMARY KEY', 'YES'],
    ['installation', 'CHECK', 'YES'],
    ['installation', 'PRIMARY KEY', 'YES'],
  ]);
  assert.deepEqual(await rootRows(a, "SELECT CHECK_CLAUSE FROM information_schema.CHECK_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = 'chopmark'"), [['(`only_row` = 1)']]);
  assert.deepEqual(await rootRows(a, "SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = 'chopmark'"), [['0']]);
  assert.deepEqual(await rootRows(a, "SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = 'chopmark'"), [['0']]);
  // One installation row; its id is random (a version 4 uuid made by Chopmark, not UUID(), which carries the node id).
  const installation = await rootRows(a, 'SELECT only_row, id, created_at FROM chopmark.installation');
  assert.equal(installation.length, 1);
  assert.equal(installation[0]![0], '1');
  assert.match(installation[0]![1]!, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  // One row in chopmark.applied: init's mark, sealed (DW-4); no marker of any change.
  const applied = await rootRows(a, 'SELECT change_id, digest, approver, mac FROM chopmark.applied');
  assert.equal(applied.length, 1, JSON.stringify(applied));
  assert.match(applied[0]![0]!, /^mark-[0-9a-f]{31}$/);
  assert.match(applied[0]![1]!, /^[0-9a-f]{64}$/);
  assert.equal(applied[0]![2], 'chopmark init');
  assert.match(applied[0]![3] ?? '', /^[0-9a-f]{64}$/);
  assert.notEqual(applied[0]![3], applied[0]![1], 'the seal is not the token');
  // The accounts: at the host init was seen as over the socket, caching_sha2_password; at most 16
  // connections for the writer, and the read permits plus 2 for the reader (ruling R3-1: 4 + 2).
  assert.deepEqual(
    await rootRows(a, "SELECT user, host, plugin, CAST(max_user_connections AS CHAR) FROM mysql.user WHERE user IN ('chopmark_reader', 'chopmark_writer') ORDER BY user"),
    [
      ['chopmark_reader', 'localhost', 'caching_sha2_password', '6'],
      ['chopmark_writer', 'localhost', 'caching_sha2_password', '16'],
    ],
  );
  // The configuration.
  const config = readConfig(dir);
  assert.equal(config.version, 2);
  assert.equal(config.engine, 'mysql');
  assert.deepEqual([config.roles.reader, config.roles.writer], ['chopmark_reader', 'chopmark_writer']);
  assert.equal(config.database.database, 'app');
  assert.equal(config.database.databaseOid, '');
  assert.equal(config.database.systemIdentifier, (await rootRows(a, 'SELECT @@server_uuid'))[0]![0]);
  assert.equal(config.database.serverVersion, '26.10.0');
  assert.equal(config.database.installationId, installation[0]![1]);
  assert.deepEqual(config.tables, [
    { schema: 'app', name: 'customers', actions: ['update', 'insert'], sequences: [] },
    { schema: 'app', name: 'orders', actions: ['update', 'insert'], sequences: [] },
  ]);
  for (const [field, user] of [['readerUrl', 'chopmark_reader'], ['writerUrl', 'chopmark_writer']] as const) {
    const url = new URL(config[field]);
    assert.equal(url.protocol, 'mysql:', field);
    assert.equal(decodeURIComponent(url.username), user, field);
    assert.match(decodeURIComponent(url.password), /^[A-Za-z0-9_-]{43}$/, field);
    assert.equal(url.hostname, 'localhost', field);
    assert.equal(url.pathname, '/app', field);
    assert.equal(url.searchParams.get('socket'), a.socket, field);
    assert.equal(url.searchParams.get('ssl-mode'), null, field);
    // Nothing of the owner's string is kept.
    assert.ok(!config[field].includes(APP_OWNER), field);
  }
  const configText = readFileSync(join(dir, 'config.json'), 'utf8');
  assert.ok(!configText.includes(APP_OWNER_PASSWORD), 'the owner\'s password is not stored');
  assert.ok(!configText.includes(PASSPHRASE), 'the passphrase is not stored');
  // The socket peer's user id (A10): the user the server runs as, which is the user the tests run as.
  const places = placesOfUid(config, process.getuid!());
  assert.ok(places.length >= 1, `the configuration records no user id for the socket's peer: ${configText}`);
  // The data directory is private, and the client file holds the token whose hash the configuration keeps.
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, 'config.json')).mode & 0o777, 0o600);
  const client = JSON.parse(readFileSync(join(project, 'd1.mcp.json'), 'utf8'));
  assert.equal(client.mcpServers.chopmark.type, 'http');
  assert.equal(client.mcpServers.chopmark.url, `http://localhost:${port}/mcp`);
  const token = client.mcpServers.chopmark.headers.Authorization.replace(/^Bearer /, '');
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(config.tokenSha256, createHash('sha256').update(token).digest('hex'));
  // And serve starts with it.
  const server = await startServer({ cwd: project, dir, port });
  try {
    assert.match(server.output(), /MySQL 26\.10\.0/);
  } finally {
    await server.stop();
  }
});

test('MY-INIT-04 (= MY-ACC-09): after init, the general log, the slow log and the binary log hold no role password in clear; they hold <secret> or the hash', async () => {
  const dir = join(project, 'd4');
  const result = await runInit(project, { dir, tables: ['app.customers'], port: await freePort(), url: ownerUrl(a), args: ['--role-prefix', 'logged'], clientConfig: null });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const config = readConfig(dir);
  const secrets = [decodeURIComponent(new URL(config.readerUrl).password), decodeURIComponent(new URL(config.writerUrl).password), APP_OWNER_PASSWORD];
  assert.equal(new Set(secrets).size, 3);
  const root = await a.root();
  let tables: string;
  try {
    await root.exec('FLUSH LOGS');
    const general = await root.rows("SELECT CONVERT(argument USING utf8mb4) FROM mysql.general_log WHERE CONVERT(argument USING utf8mb4) LIKE '%logged_%'");
    const slow = await root.rows("SELECT CONVERT(sql_text USING utf8mb4) FROM mysql.slow_log WHERE CONVERT(sql_text USING utf8mb4) LIKE '%logged_%'");
    tables = [...general, ...slow].map((r) => r[0]).join('\n');
  } finally {
    await root.end();
  }
  const files = {
    'general log (file)': readFileSync(a.generalLog, 'utf8'),
    'slow log (file)': readFileSync(a.slowLog, 'utf8'),
    'general and slow logs (tables)': tables,
    'binary log': readdirSync(a.dataDir)
      .filter((n) => /^binlog\.\d+$/.test(n))
      .map((n) => spawnSync(MYSQLBINLOG, ['--no-defaults', join(a.dataDir, n)], { encoding: 'latin1', maxBuffer: 256 * 1024 * 1024 }).stdout)
      .join('\n'),
  };
  for (const [where, text] of Object.entries(files)) {
    assert.ok(text.length > 0, `${where} is empty`);
    for (const secret of secrets) assert.ok(!text.includes(secret), `${where} holds a password in clear`);
  }
  // They did record init's account statements: with the password rewritten, or as its hash.
  const createUser = /CREATE USER [`']logged_reader[`']@[`']localhost[`'] IDENTIFIED WITH [`']?caching_sha2_password[`']? BY <secret>/;
  assert.match(files['general log (file)'], createUser);
  assert.match(files['slow log (file)'], createUser);
  assert.match(files['general and slow logs (tables)'], createUser);
  assert.match(files['binary log'], /CREATE USER 'logged_reader'@'localhost' IDENTIFIED WITH 'caching_sha2_password' AS '\$A\$/);
});

test('MY-INIT-02: init refuses plain TCP before connecting: nothing answers it, nothing is written', async () => {
  const fake = new FakeMysql('fast-ok');
  const port = await fake.start();
  try {
    const dir = join(project, 'd2a');
    const result = await runInit(project, { dir, tables: ['app.customers'], url: `mysql://${APP_OWNER}:${APP_OWNER_PASSWORD}@127.0.0.1:${port}/app`, args: ['--role-prefix', 'plain'], clientConfig: null });
    assert.equal(result.code, 1, result.stdout + result.stderr);
    const said = unwrapped(result.stderr);
    assert.match(said, /^chopmark: /m);
    assert.match(said, /ssl-mode/);
    assert.match(said, /socket/);
    assert.match(said, /made no connection/);
    assert.ok(!said.includes(APP_OWNER_PASSWORD));
    assert.equal(fake.connections, 0);
    assert.equal(existsSync(dir), false);
  } finally {
    await fake.stop();
  }
});

test('MY-INIT-02: a database chopmark made beforehand with another applied table is refused before anything is run; it stays as it was', async () => {
  const root = await b.root();
  try {
    await root.exec("CREATE DATABASE chopmark; CREATE TABLE chopmark.applied (change_id INT PRIMARY KEY, note VARCHAR(20)) ENGINE=InnoDB; INSERT INTO chopmark.applied VALUES (1, 'kept')");
    const from = await ownerLogLength(b);
    const dir = join(project, 'd2b');
    const result = await runInit(project, { dir, tables: ['app.customers'], url: ownerUrl(b), args: ['--role-prefix', 'odd'], clientConfig: null });
    assert.equal(result.code, 1, result.stdout + result.stderr);
    const said = unwrapped(result.stderr);
    assert.match(said, /chopmark\.applied/);
    assert.match(said, /Nothing was changed/);
    assert.ok((await generalLogOf(root, APP_OWNER)).length > from, 'init connected as the owner');
    assert.deepEqual(await ownerChanges(b, from), [], 'init ran a statement that changes something');
    assert.deepEqual(await root.rows("SELECT user FROM mysql.user WHERE user LIKE 'odd\\_%'"), []);
    assert.deepEqual(await root.rows('SELECT change_id, note FROM chopmark.applied'), [['1', 'kept']]);
    assert.deepEqual(await root.rows("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'chopmark'"), [['applied']]);
    assert.equal(existsSync(join(dir, 'config.json')), false);
  } finally {
    await root.exec('DROP DATABASE IF EXISTS chopmark');
    await root.end();
  }
});

// MY-INIT-03: the twins of ../init-replace.test.ts, with another MySQL server (another @@server_uuid).

let replaceDir: string;
let replacePort: number;
let configOnA: any;

async function proposeThrough(dir: string, port: number, tokenFile: string): Promise<string> {
  const server = await startServer({ cwd: project, dir, port });
  const token = JSON.parse(readFileSync(join(project, tokenFile), 'utf8')).mcpServers.chopmark.headers.Authorization.replace(/^Bearer /, '');
  const agent = await connectAgent(server.base, token);
  try {
    return (await agent.call('propose', { table: 'app.customers', reason: 'Customer 1 moves to pro.', operations: [{ key: { id: '1' }, set: { plan: 'pro' } }] })).change_id;
  } finally {
    await agent.close();
    await server.stop();
  }
}

test('MY-INIT-03: init --replace refuses while serve runs on the directory, and serve goes on working', async () => {
  replaceDir = join(project, 'd3');
  replacePort = await freePort();
  const first = await runInit(project, { dir: replaceDir, tables: ['app.customers'], port: replacePort, url: ownerUrl(a), args: ['--role-prefix', 'rep'], clientConfig: 'd3.mcp.json' });
  assert.equal(first.code, 0, first.stdout + first.stderr);
  configOnA = readConfig(replaceDir);
  const server = await startServer({ cwd: project, dir: replaceDir, port: replacePort });
  try {
    const replaced = await runInit(project, { dir: replaceDir, tables: ['app.customers'], port: replacePort, url: ownerUrl(a), args: ['--role-prefix', 'rep', '--replace'], clientConfig: 'd3.mcp.json' });
    assert.equal(replaced.code, 1, `init --replace ran beside a running serve:\n${replaced.stdout}\n${replaced.stderr}`);
    assert.match(unwrapped(replaced.stderr), /Another chopmark serve is already using/);
    const token = JSON.parse(readFileSync(join(project, 'd3.mcp.json'), 'utf8')).mcpServers.chopmark.headers.Authorization.replace(/^Bearer /, '');
    const agent = await connectAgent(server.base, token);
    try {
      const proposal = await agent.call('propose', { table: 'app.customers', reason: 'Still working.', operations: [{ key: { id: '1' }, set: { plan: 'team' } }] });
      const browser = await Browser.unlocked(replacePort, PASSPHRASE);
      assert.equal((await browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
      assert.equal((await agent.call('status', { change_id: proposal.change_id })).status, 'applied');
    } finally {
      await agent.close();
    }
  } finally {
    await server.stop();
  }
  assert.deepEqual(await rootRows(a, 'SELECT plan FROM app.customers WHERE id = 1'), [['team']]);
});

test('MY-INIT-03: init --replace onto another server moves records aside into a folder of its own, even when the dated name is taken', async () => {
  assert.ok(configOnA, 'the earlier test set the directory up');
  const waiting = await proposeThrough(replaceDir, replacePort, 'd3.mcp.json');
  // Take every dated name for the next two minutes, each holding a records folder already.
  const now = Date.now();
  for (let ms = now - 2000; ms < now + 120_000; ms += 1000) {
    const stamp = new Date(ms).toISOString().slice(0, 19).replaceAll(':', '-');
    mkdirSync(join(replaceDir, `moved-aside-${stamp}Z`, 'changes'), { recursive: true });
    writeFileSync(join(replaceDir, `moved-aside-${stamp}Z`, 'changes', 'placeholder'), 'taken');
  }
  const before = readdirSync(replaceDir).filter((name) => name.startsWith('moved-aside-'));
  const replaced = await runInit(project, { dir: replaceDir, tables: ['app.customers'], port: replacePort, url: ownerUrl(b), args: ['--role-prefix', 'rep', '--replace'], clientConfig: 'd3.mcp.json' });
  assert.equal(replaced.code, 0, replaced.stdout + replaced.stderr);
  const added = readdirSync(replaceDir).filter((name) => name.startsWith('moved-aside-') && !before.includes(name));
  assert.equal(added.length, 1, `new folders: ${added.join(', ')}`);
  assert.ok(existsSync(join(replaceDir, added[0]!, 'changes', `${waiting}.json`)), 'the record is in the new folder');
  assert.deepEqual(JSON.parse(readFileSync(join(replaceDir, added[0]!, 'config.json'), 'utf8')).database, configOnA.database, 'the old configuration is kept with its records');
  assert.ok(replaced.stdout.includes(`\n    ${join('d3', added[0]!)}\n`), replaced.stdout);
  for (const name of before) assert.deepEqual(readdirSync(join(replaceDir, name, 'changes')), ['placeholder'], `${name} was changed`);
  // The directory is now set up for the other server.
  const config = readConfig(replaceDir);
  assert.equal(config.database.systemIdentifier, (await rootRows(b, 'SELECT @@server_uuid'))[0]![0]);
  assert.notEqual(config.database.systemIdentifier, configOnA.database.systemIdentifier);
  assert.deepEqual(await rootRows(b, "SELECT user, host FROM mysql.user WHERE user LIKE 'rep\\_%' ORDER BY user"), [
    ['rep_reader', 'localhost'],
    ['rep_writer', 'localhost'],
  ]);
});

test('MY-INIT-03: init --replace whose records cannot be moved aside changes nothing in the database (MySQL commits account statements at once, so init must find out first)', async () => {
  assert.ok(configOnA, 'the earlier tests set the directory up');
  await proposeThrough(replaceDir, replacePort, 'd3.mcp.json');
  const from = await ownerLogLength(a);
  chmodSync(replaceDir, 0o500);
  let replaced: CliResult;
  try {
    replaced = await runInit(project, { dir: replaceDir, tables: ['app.customers'], port: replacePort, url: ownerUrl(a), args: ['--role-prefix', 'rep', '--replace'], clientConfig: null });
  } finally {
    chmodSync(replaceDir, 0o700);
  }
  assert.equal(replaced.code, 1, replaced.stdout + replaced.stderr);
  assert.match(unwrapped(replaced.stderr), /Nothing was changed/);
  assert.deepEqual(await ownerChanges(a, from), [], 'init changed something on the server');
  // The accounts on the first server still take the passwords they had.
  const reader = await a.connect({ user: 'rep_reader', password: decodeURIComponent(new URL(configOnA.readerUrl).password) });
  await reader.end();
  // The configuration in place (the other server's) still works.
  const server = await startServer({ cwd: project, dir: replaceDir, port: replacePort }).catch((error: Error) => error);
  assert.ok(!(server instanceof Error), `serve with the configuration in place no longer starts: ${String(server)}`);
  await server.stop();
});

test(
  'MY-INIT-05: the 0.3.0 release binary refuses a MySQL install\'s configuration: "Unknown configuration version"',
  { skip: EARLIER ? false : 'CHOPMARK_TEST_EARLIER_COMMAND is not set: it names the 0.3.0 release binary this case runs' },
  async () => {
    const dir = join(project, 'd5');
    const port = await freePort();
    const made = await runInit(project, { dir, tables: ['app.customers'], port, url: ownerUrl(a), args: ['--role-prefix', 'earlier'], clientConfig: null });
    assert.equal(made.code, 0, made.stdout + made.stderr);
    assert.equal(readConfig(dir).version, 2);
    const refused = await runOther(EARLIER!, ['serve', '--dir', dir, '--port', String(port)], {});
    assert.equal(refused.code, 1, refused.stdout + refused.stderr);
    assert.match(unwrapped(refused.stderr), /Unknown configuration version/);
    assert.doesNotMatch(refused.stdout, /Review page:/);
  },
);

test(
  'MY-INIT-06: a build without MySQL support refuses a mysql:// string before connecting, and a MySQL configuration, saying so; nothing is created',
  { skip: POSTGRES_ONLY ? false : 'CHOPMARK_TEST_POSTGRES_ONLY_COMMAND is not set: it names a build without the mysql feature' },
  async () => {
    const dir = join(project, 'd6');
    const from = await ownerLogLength(a);
    const refused = await runOther(
      POSTGRES_ONLY!,
      ['init', '--dir', dir, '--tables', 'app.customers', '--role-prefix', 'pgonly', '--approver', 'test reviewer', '--apply'],
      { CHOPMARK_DATABASE_URL: ownerUrl(a), CHOPMARK_PASSPHRASE: PASSPHRASE },
    );
    assert.equal(refused.code, 1, refused.stdout + refused.stderr);
    assert.match(unwrapped(refused.stderr), new RegExp(`^chopmark: ${WITHOUT_MYSQL.replaceAll('.', '\\.')}$`, 'm'));
    assert.equal(existsSync(dir), false);
    assert.equal(await ownerLogLength(a), from, 'it connected to the server');
    assert.deepEqual(await rootRows(a, "SELECT user FROM mysql.user WHERE user LIKE 'pgonly\\_%'"), []);
    // serve, given a MySQL install's configuration made by the build under test.
    const made = join(project, 'd6b');
    const port = await freePort();
    const init = await runInit(project, { dir: made, tables: ['app.customers'], port, url: ownerUrl(a), args: ['--role-prefix', 'pgcfg'], clientConfig: null });
    assert.equal(init.code, 0, init.stdout + init.stderr);
    const serve = await runOther(POSTGRES_ONLY!, ['serve', '--dir', made, '--port', String(port)], {});
    assert.equal(serve.code, 1, serve.stdout + serve.stderr);
    assert.match(unwrapped(serve.stderr), new RegExp(`^chopmark: ${WITHOUT_MYSQL.replaceAll('.', '\\.')}$`, 'm'));
    assert.doesNotMatch(serve.stdout, /Review page:/);
  },
);
