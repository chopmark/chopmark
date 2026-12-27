// Twin of ../init-prose.test.ts on MySQL (ruling R6-PROSE-1): a name from the database inside prose that
// init wraps is never split across lines, and its spaces are never folded. MySQL's names are shown in
// backquotes, and init kept only names in double quotes whole. So a table's name could begin a line
// with words of its own choice ("Review page: ..."), and a folded name is another name.
//
//   PROSE-R6-01  "It was: <statement>", when a statement of init fails;
//   PROSE-R6-02  "Not supported: column ...", in the notes on a table;
//   PROSE-R6-03  a note that names another table, which a foreign key points to;
//   PROSE-R6-04  "... was not found, so init grants nothing on it";
//   PROSE-R6-05  "Tables with expressions of their owner": the table, columns and constraint;
//   PROSE-R6-06  "Connected as", and "N statements as <account>";
//   PROSE-R6-07  "Earlier records", after init --replace on another database;
//   PROSE-R6-08  "Could not connect to <database> ... as <user>", and MySQL's own message, which
//                has the user's name in single quotes.
// The sessions init lists as open are of Chopmark's own accounts, whose names hold no space.

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runCli, type CliResult } from '../helpers/chopmark.ts';
import { broken, spaced, whole } from '../helpers/spaced-names.ts';
import { startMysql, type MysqlServer, type TextConnection } from './helpers/mysql-server.ts';
import { MysqlProxy } from './helpers/proxy.ts';
import { createAppDatabase, freePort, ownerUrl, PASSPHRASE } from './helpers/scenario.ts';

const q = (letter: string): string => `\`${spaced(letter)}\``;
/** An account's name is at most 32 characters. */
const ACCOUNT = 'zu  zvzz zwzz zxzz zyzz';
const SCHEMA = `
CREATE TABLE ${q('t')} (id INT PRIMARY KEY, v INT) ENGINE=InnoDB;
CREATE TABLE ${q('u')} (id INT PRIMARY KEY, ${q('b')} BIT(3)) ENGINE=InnoDB;
CREATE TABLE ${q('p')} (id INT PRIMARY KEY) ENGINE=InnoDB;
CREATE TABLE ${q('f')} (id INT PRIMARY KEY, p INT, CONSTRAINT ${q('c')} FOREIGN KEY (p) REFERENCES ${q('p')} (id)) ENGINE=InnoDB;
CREATE TABLE ${q('e')} (id INT PRIMARY KEY, v INT, ${q('g')} INT GENERATED ALWAYS AS (v + 1) STORED, ${q('d')} INT DEFAULT (7 * 2), CONSTRAINT ${q('k')} CHECK (v > 0)) ENGINE=InnoDB;
`;

let my: MysqlServer;
let root: TextConnection;
let proxy: MysqlProxy;

before(async () => {
  my = await startMysql();
  await createAppDatabase(my, SCHEMA);
  root = await my.root();
  proxy = new MysqlProxy(join(my.dir, 'proxy.sock'), my.socket);
  await proxy.start();
});

after(async () => {
  await root?.end();
  await proxy?.stop();
  await my?.stop();
});

async function init(prefix: string, letter: string, options: { args?: string[]; url?: string } = {}): Promise<CliResult> {
  const dir = join(my.dir, prefix);
  mkdirSync(dir, { recursive: true });
  return runCli(['init', '--dir', join(dir, '.chopmark'), '--tables', `app.${spaced(letter)}`, '--port', String(await freePort()), '--approver', 'test reviewer', '--role-prefix', prefix, ...(options.args ?? [])], {
    cwd: dir,
    env: { CHOPMARK_DATABASE_URL: options.url ?? ownerUrl(my), CHOPMARK_PASSPHRASE: PASSPHRASE },
    input: 'no\n',
  });
}

test('PROSE-R6-01: "It was:", after a statement of init failed, prints the table\'s name in that statement whole', async () => {
  const cut = proxy.arm(/^GRANT SELECT[^;]* ON `app`\./, 'drop-before');
  const { code, stdout, stderr } = await init('proseone', 't', { args: ['--apply'], url: ownerUrl(my, { socketPath: proxy.path }) });
  proxy.disarm();
  assert.equal(code, 1, stdout + stderr);
  await cut;
  const said = stderr.slice(stderr.indexOf('It was:'));
  assert.ok(said.startsWith('It was:'), stderr);
  assert.deepEqual(broken('init', said, 't'), []);
  assert.ok(whole(said, 't') > 0, said);
});

test('PROSE-R6-02: "Not supported: column ..." prints the column\'s name whole', async () => {
  const { stdout, stderr } = await init('prosetwo', 'u');
  assert.match(stdout, /Not supported/);
  assert.deepEqual(broken('init', stdout + stderr, 'ub'), []);
  assert.ok(whole(stdout, 'b') > 0, stdout);
});

test('PROSE-R6-03: a note on a foreign key prints the other table\'s name and the key\'s whole', async () => {
  const { stdout, stderr } = await init('prosethree', 'f');
  assert.match(stdout, /which points to/);
  assert.deepEqual(broken('init', stdout + stderr, 'fpc'), []);
  assert.ok(whole(stdout, 'p') > 0 && whole(stdout, 'c') > 0, stdout);
});

test('PROSE-R6-04: a table that was not found is named whole, each time', async () => {
  const { stdout, stderr } = await init('prosefour', 'x');
  assert.match(stdout, /was not/);
  assert.deepEqual(broken('init', stdout + stderr, 'x'), []);
  assert.ok(whole(stdout, 'x') >= 2, stdout);
});

test('PROSE-R6-05: "Tables with expressions of their owner" prints the names of the table, its columns and its constraint whole', async () => {
  const { code, stdout, stderr } = await init('prosefive', 'e', { args: ['--apply'] });
  assert.equal(code, 0, stdout + stderr);
  const at = stdout.indexOf('\nTables with expressions of their owner\n');
  assert.ok(at >= 0, stdout);
  assert.deepEqual(broken('init', stdout.slice(at), 'egdk'), []);
  for (const letter of 'egdk') assert.ok(whole(stdout.slice(at), letter) > 0, `the name ${letter} is there: ${stdout.slice(at, at + 1500)}`);
});

test('PROSE-R6-06: "Connected as" and the number of statements print the account\'s name whole', async () => {
  await root.exec(`CREATE USER '${ACCOUNT}'@'localhost' IDENTIFIED BY 'dummy'`);
  await root.exec(`GRANT ALL ON *.* TO '${ACCOUNT}'@'localhost' WITH GRANT OPTION`);
  try {
    const url = ownerUrl(my).replace(/\/\/[^@]*@/, `//${encodeURIComponent(ACCOUNT)}:dummy@`);
    const { stdout, stderr } = await init('prosesix', 't', { url });
    assert.match(stdout, /Connected as/);
    const split = (stdout + stderr).split('\n').filter((line) => /\bz[uvwxy]zz\b/.test(line.split(ACCOUNT).join('')));
    assert.deepEqual(split.map((line) => line.trim()), [], 'lines that hold a part of the name, or a folded one');
    assert.ok(stdout.split(ACCOUNT).length - 1 >= 2, stdout.slice(0, 1500));
  } finally {
    await root.exec(`DROP USER '${ACCOUNT}'@'localhost'`);
  }
});

test('PROSE-R6-07: "Earlier records" prints the name of the database they were for whole', async () => {
  const first = await init('proseseven', 't', { args: ['--apply'] });
  assert.equal(first.code, 0, first.stdout + first.stderr);
  // The records of a database with such a name: only config.json says whose they are.
  const dir = join(my.dir, 'proseseven', '.chopmark');
  const config = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
  config.database.database = spaced('h');
  writeFileSync(join(dir, 'config.json'), JSON.stringify(config));
  writeFileSync(join(dir, 'changes', 'x.json'), '{}\n');
  const { code, stdout, stderr } = await init('proseseven', 't', { args: ['--apply', '--replace'] });
  assert.equal(code, 0, stdout + stderr);
  const at = stdout.indexOf('\nEarlier records\n');
  assert.ok(at >= 0, stdout);
  assert.deepEqual(broken('init', stdout.slice(at), 'h'), []);
  assert.ok(whole(stdout.slice(at), 'h') > 0, stdout.slice(at, at + 600));
});

test('PROSE-R6-08: "Could not connect to" and MySQL\'s own message print the names whole', async () => {
  await root.exec(`CREATE USER '${ACCOUNT}'@'localhost' IDENTIFIED BY 'dummy'`);
  try {
    const url = ownerUrl(my, { database: spaced('h'), user: ACCOUNT, password: 'another' });
    const { code, stdout, stderr } = await init('proseeight', 't', { url });
    assert.equal(code, 1, stdout + stderr);
    assert.match(stderr, /Could not connect to/);
    assert.match(stderr, /MySQL said: Access denied/);
    assert.deepEqual(broken('init', stdout + stderr, 'h'), []);
    assert.ok(whole(stderr, 'h') > 0, stderr);
    const split = stderr.split('\n').filter((line) => /\bz[uvwxy]zz\b/.test(line.split(ACCOUNT).join('')));
    assert.deepEqual(split, [], 'lines that hold a part of the account\'s name, or a folded one');
    assert.ok(stderr.split(ACCOUNT).length - 1 >= 2, stderr);
  } finally {
    await root.exec(`DROP USER '${ACCOUNT}'@'localhost'`);
  }
});
