// Ruling R6-PROSE-1 on Postgres: a name from the database inside prose that init wraps is never split
// across lines, and its spaces are never folded: a part of a name at the start of a line reads as
// init's own words, and a folded name is another name.
//
// init wraps its prose at 78 columns, and a name in double quotes is kept whole. These places print a
// name without them. Tables and columns are in double quotes already. mysql/init-prose.test.ts is the
// twin.
//
//   PROSE-R6-21  a refusal: the user and the database, and what the user lacks there;
//   PROSE-R6-22  "Connected as", and "N statements as <user> on <database>";
//   PROSE-R6-23  (control) the notes on tables: generated column, trigger, foreign key, no key;
//   PROSE-R6-24  (control) "Earlier records", after init --replace on another database;
//   PROSE-R6-25  (Postgres 14 and 15) the other roles that can change Chopmark's roles;
//   PROSE-R6-26  "Already done", after a role of Chopmark's could not log in: the database, there and in
//                the line for pg_hba.conf;
//   PROSE-R6-27  "Could not connect to <database> on ... as <user>".

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { connectAgent, runCli, startServer, type CliResult } from './helpers/chopmark.ts';
import { createAppDatabase, freePort, PG_MAJOR, startCluster, type Cluster } from './helpers/cluster.ts';
import { PASSPHRASE, tokenFrom } from './helpers/scenario.ts';
import { broken, spaced, whole } from './helpers/spaced-names.ts';

const q = (letter: string): string => `"${spaced(letter)}"`;
const SCHEMA = `
CREATE TABLE plain (id integer PRIMARY KEY, v text);
INSERT INTO plain VALUES (1, 'a');
CREATE TABLE ${q('t')} (id integer PRIMARY KEY, v integer, ${q('g')} integer GENERATED ALWAYS AS (v + 1) STORED);
CREATE TABLE ${q('m')} (id integer);
CREATE FUNCTION ${q('q')}() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
CREATE TABLE ${q('n')} (id integer PRIMARY KEY, v integer);
CREATE TRIGGER ${q('r')} BEFORE UPDATE ON ${q('n')} FOR EACH ROW EXECUTE FUNCTION ${q('q')}();
CREATE TABLE ${q('f')} (id integer PRIMARY KEY, p integer, CONSTRAINT ${q('c')} FOREIGN KEY (p) REFERENCES ${q('t')} (id));
`;

let cluster: Cluster;
let url: string;
/** A database with such a name, as the user given. */
let spacedUrl: (user?: string) => string;

before(async () => {
  cluster = await startCluster();
  url = await createAppDatabase(cluster, 'app', SCHEMA);
  const db = await cluster.connect('app');
  await db.query(`CREATE DATABASE ${q('e')}`);
  await db.query(`CREATE ROLE ${q('o')} SUPERUSER LOGIN PASSWORD 'dummy'`);
  await db.query(`CREATE ROLE ${q('w')} LOGIN PASSWORD 'dummy'`);
  await db.end();
  const other = await cluster.connect(spaced('e'));
  await other.query('CREATE TABLE plain (id integer PRIMARY KEY, v text)');
  await other.query("INSERT INTO plain VALUES (1, 'a')");
  await other.end();
  spacedUrl = (user) => {
    const u = new URL(url);
    u.pathname = `/${encodeURIComponent(spaced('e'))}`;
    if (user) {
      u.username = encodeURIComponent(user);
      u.password = 'dummy';
    }
    return u.href;
  };
});

after(() => cluster?.stop());

const project = (name: string): string => {
  const dir = join(cluster.dir, name);
  mkdirSync(dir, { recursive: true });
  return dir;
};

async function init(name: string, database: string, tables: string, args: string[] = [], port?: number): Promise<CliResult> {
  const dir = project(name);
  return runCli(['init', '--dir', join(dir, '.chopmark'), '--tables', tables, '--port', String(port ?? (await freePort())), '--approver', 'test reviewer', '--role-prefix', name, '--client', 'claude', ...args], {
    cwd: dir,
    env: { CHOPMARK_DATABASE_URL: database, CHOPMARK_PASSPHRASE: PASSPHRASE },
    input: 'no\n',
  });
}

test('PROSE-R6-21: a refusal prints the user\'s name and the database\'s whole', async () => {
  const { code, stdout, stderr } = await init('proseweak', spacedUrl(spaced('w')), 'public.plain');
  assert.equal(code, 1);
  // The refusal's own words may wrap at 78 columns; only the names must stay whole.
  assert.match(stderr, /cannot set\s+Chopmark/);
  assert.deepEqual(broken('init', stdout + stderr, 'we'), []);
  assert.ok(whole(stderr, 'w') > 0 && whole(stderr, 'e') > 0, stderr);
});

test('PROSE-R6-22: "Connected as" and the number of statements print the user\'s name and the database\'s whole', async () => {
  const { stdout, stderr } = await init('proselead', spacedUrl(spaced('o')), 'public.plain');
  assert.match(stdout, /Connected as/);
  assert.match(stdout, /statements/);
  assert.deepEqual(broken('init', stdout + stderr, 'oe'), []);
  assert.ok(whole(stdout, 'o') >= 2 && whole(stdout, 'e') >= 2, stdout.slice(0, 1500));
});

test('PROSE-R6-23 (control): the notes on tables print each table\'s, column\'s, trigger\'s, function\'s and key\'s name whole', async () => {
  const { stdout, stderr } = await init('prosetables', url, ['t', 'm', 'n', 'f', 'x'].map((l) => `public.${spaced(l)}`).join(','));
  assert.deepEqual(broken('init', stdout + stderr, 'tgmnrqfcx'), []);
  for (const letter of 'tmnrf') assert.ok(whole(stdout + stderr, letter) > 0, `the name ${letter} is printed: ${stdout}${stderr}`);
});

// Before PROSE-R6-24, which sets Chopmark up in app as another user: the owner is refused there after it.
test('PROSE-R6-25: on Postgres 14 and 15 the other roles that can change Chopmark\'s roles are named whole', { skip: PG_MAJOR >= 16 && 'init names them on Postgres 14 and 15' }, async () => {
  const { stdout, stderr } = await init('proseroles', url, 'public.plain');
  assert.match(stdout, /these other roles can change/);
  assert.deepEqual(broken('init', stdout + stderr, 'o'), []);
  assert.ok(whole(stdout, 'o') > 0, stdout);
});

test('PROSE-R6-24 (control): "Earlier records" prints the name of the database they were for whole', async () => {
  const port = await freePort();
  const first = await init('prosemoved', spacedUrl(spaced('o')), 'public.plain', ['--apply'], port);
  assert.equal(first.code, 0, first.stdout + first.stderr);
  const dir = project('prosemoved');
  const server = await startServer({ cwd: dir, dir: join(dir, '.chopmark'), port });
  const agent = await connectAgent(server.base, tokenFrom(dir));
  try {
    await agent.call('propose', { table: 'public.plain', reason: 'Set v.', operations: [{ key: { id: '1' }, set: { v: 'b' } }] });
  } finally {
    await agent.close().catch(() => {});
    await server.stop();
  }
  // As the same user, who may change the roles it made.
  const back = new URL(spacedUrl(spaced('o')));
  back.pathname = '/app';
  const { code, stdout, stderr } = await init('prosemoved', back.href, 'public.plain', ['--apply', '--replace'], port);
  assert.equal(code, 0, stdout + stderr);
  const at = stdout.indexOf('\nEarlier records\n');
  assert.ok(at >= 0, stdout);
  assert.deepEqual(broken('init', stdout.slice(at), 'e'), []);
  assert.ok(whole(stdout.slice(at), 'e') > 0, stdout.slice(at, at + 600));
});

test('PROSE-R6-26: when a role cannot log in after the SQL ran, "Already done" and the line for pg_hba.conf name the database whole', async () => {
  const hba = join(cluster.dir, 'data', 'pg_hba.conf');
  const original = readFileSync(hba, 'utf8');
  const reload = async (text: string): Promise<void> => {
    writeFileSync(hba, text);
    const db = await cluster.connect('app');
    await db.query('SELECT pg_catalog.pg_reload_conf()').finally(() => db.end());
  };
  await reload(`host all proselogin_reader 127.0.0.1/32 reject\n${original}`);
  try {
    const { code, stdout, stderr } = await init('proselogin', spacedUrl(spaced('o')), 'public.plain', ['--apply']);
    assert.equal(code, 1, stdout + stderr);
    assert.match(stderr, /The role proselogin_reader cannot log in/);
    assert.deepEqual(broken('init', stdout + stderr, 'oe'), []);
    const at = stderr.indexOf('\nAlready done\n');
    assert.ok(at >= 0 && whole(stderr.slice(at), 'e') >= 2, stderr);
    // pg_hba.conf takes a name with a space in double quotes.
    assert.ok(stderr.includes(`host  "${spaced('e')}"  proselogin_reader,proselogin_writer  127.0.0.1/32  scram-sha-256`), stderr);
  } finally {
    await reload(original);
  }
});

test('PROSE-R6-27: "Could not connect to" prints the database\'s name and the user\'s whole', async () => {
  const wrong = new URL(spacedUrl(spaced('w')));
  wrong.password = 'another';
  const { code, stdout, stderr } = await init('proseaway', wrong.href, 'public.plain');
  assert.equal(code, 1, stdout + stderr);
  assert.match(stderr, /Could not connect to/);
  assert.deepEqual(broken('init', stdout + stderr, 'we'), []);
  assert.ok(whole(stderr, 'w') >= 2 && whole(stderr, 'e') > 0, stderr);
});
