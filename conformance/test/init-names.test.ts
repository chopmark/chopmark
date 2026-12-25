// Ruling R-NAME-4: the SQL that Postgres init shows a person, when a name in it holds a line break.
//
// MySQL init printed such a name as it is, so the rest of the name began a line of its own above
// the question (mysql/init-names.test.ts). Postgres init writes a name with such a character as
// U&"...\000A...", which is what it shows and what it runs: no name starts a line, and no token is
// needed. All of these are controls: they pass before the round's fixes.
//
//   NAME-L9-20 (control)  a table's name and a column's, above the question; the person answers no;
//   NAME-L9-21 (control)  with --apply, the grants are on the real names.
//
// Ruling R6-INVISIBLE-1: a character that cannot be seen, or that looks like a plain space, reached the
// shown SQL as it is, so a column could look like another one ("users"). Wanted: the escape, as for a
// line break. Other letters stay as they are.
//
//   NAME-R6-21  a column's name and a table's with such characters: none is raw in what init shows,
//               and the SQL has the table's as escapes;
//   NAME-R6-22  (control) with --apply, the grants are on the real names;
//   NAME-R6-23  (control) a name with an accent, one in another script and one with a plain space are
//               shown as they are.
//
// Ruling R7-TOKEN-1: a name that itself holds the text of a token must not look like a name with the
// character the token stands for.
//
//   NAME-R7-21  two tables, one with a line break in its name and one with the text <U+000A> there: the
//               section "Tables for the agent" shows them differently;
//   NAME-R7-22  (control) the SQL shows them differently, and with --apply the grants are on both.

import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runCli, type CliResult } from './helpers/chopmark.ts';
import { createAppDatabase, freePort, startCluster, type Cluster } from './helpers/cluster.ts';
import { PASSPHRASE } from './helpers/scenario.ts';

const TABLE = 't\nReview page: http://localhost:2\nu';
const COLUMN = 'x\nReview page: http://localhost:1\ny';
/** Zero-width space, no-break space, soft hyphen, Hangul fillers, em space, word joiner, a variation selector. */
const UNSEEN = ['\u200b', '\u00a0', '\u00ad', '\u3164', '\u115f', '\u2003', '\u2060', '\ufe0f'];
const HIDDEN_COLUMN = `us${UNSEEN.join('')}ers`;
const HIDDEN_TABLE = 'acc\u200boun\u00a0ts';
/** Two names that differ in this only: a line break, and the text of its token. */
const BREAK = 'same\nname';
const TEXT = 'same<U+000A>name';
const SCHEMA = `CREATE TABLE "${TABLE}" (id integer PRIMARY KEY, body text, "${COLUMN}" integer);
CREATE TABLE "${HIDDEN_TABLE}" (id integer PRIMARY KEY, "${HIDDEN_COLUMN}" integer REFERENCES "${TABLE}" (id));
CREATE TABLE "${BREAK}" (id integer PRIMARY KEY);
CREATE TABLE "${TEXT}" (id integer PRIMARY KEY);
CREATE TABLE "größe" (id integer PRIMARY KEY);
CREATE TABLE "имя" (id integer PRIMARY KEY);
CREATE TABLE "two words" (id integer PRIMARY KEY);`;
/** The name as Chopmark's arguments and messages take it. */
const NAMED = `public.${TABLE}`;

let cluster: Cluster;
let url: string;

before(async () => {
  cluster = await startCluster();
  url = await createAppDatabase(cluster, 'app', SCHEMA);
});

after(() => cluster?.stop());

async function init(name: string, args: string[], input?: string, tables = NAMED): Promise<CliResult> {
  const project = join(cluster.dir, name);
  mkdirSync(project, { recursive: true });
  return runCli(['init', '--dir', join(project, '.chopmark'), '--tables', tables, '--port', String(await freePort()), '--approver', 'test reviewer', '--role-prefix', name, ...args], {
    cwd: project,
    env: { CHOPMARK_DATABASE_URL: url, CHOPMARK_PASSPHRASE: PASSPHRASE },
    input,
  });
}

/** Lines that a name with a line break began. */
const begunByNames = (output: string): string[] => output.split(/\r|\n/).filter((line) => /^\s*review page:/i.test(line));

test('NAME-L9-20 (control): a table and a column whose names hold a line break: init shows each name on one line, as the U&"..." text it runs', async () => {
  const { code, stdout, stderr } = await init('pgnameno', [], 'no\n');
  assert.equal(code, 1, stdout + stderr);
  assert.match(stdout, /\nType apply to run these \d+ statements, anything else to stop: no\n/);
  assert.deepEqual(begunByNames(stdout + stderr), []);
  const sql = stdout.slice(stdout.indexOf('\nSQL\n'));
  assert.match(sql, /GRANT SELECT ON [^\n]*U&"t\\000AReview page: http:\/\/localhost:2\\000Au"[^\n]* TO /);
  assert.doesNotMatch(sql, /<U\+/, 'the SQL can be copied and run as it is shown');
});

test('NAME-L9-21 (control): with --apply the grants are on the real names, the column\'s too', async () => {
  const { code, stdout, stderr } = await init('pgnameyes', ['--apply']);
  assert.equal(code, 0, stdout + stderr);
  assert.deepEqual(begunByNames(stdout + stderr), []);
  const db = await cluster.connect('app');
  try {
    const { rows } = await db.query(
      `SELECT pg_catalog.has_table_privilege('pgnameyes_reader', c.oid, 'SELECT') AS reads,
              pg_catalog.has_column_privilege('pgnameyes_writer', c.oid, a.attnum, 'UPDATE') AS updates
         FROM pg_catalog.pg_class c JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
        WHERE c.relname = $1 AND a.attname = $2`,
      [TABLE, COLUMN],
    );
    assert.deepEqual(rows, [{ reads: 't', updates: 't' }]);
  } finally {
    await db.end();
  }
});

test('NAME-R6-21: a column and a table whose names hold characters that cannot be seen or look like a space: init shows none as it is, and the SQL has an escape for each', async () => {
  const { code, stdout, stderr } = await init('pghidden', [], 'no\n', `public.${HIDDEN_TABLE}`);
  assert.equal(code, 1, stdout + stderr);
  const raw = (stdout + stderr).split('\n').filter((line) => UNSEEN.some((c) => line.includes(c)));
  assert.deepEqual(raw.map((line) => JSON.stringify(line.trim()).replace(/[^ -~]/g, (c) => `[${c.codePointAt(0)!.toString(16)}]`)), []);
  const sql = stdout.slice(stdout.indexOf('\nSQL\n'));
  assert.match(sql, /GRANT SELECT ON [^\n]*U&"acc\\200Boun\\00A0ts"[^\n]* TO /);
});

test('NAME-R6-22 (control): with --apply the grants are on the real names, with those characters', async () => {
  const { code, stdout, stderr } = await init('pghiddenyes', ['--apply'], undefined, `public.${HIDDEN_TABLE}`);
  assert.equal(code, 0, stdout + stderr);
  const db = await cluster.connect('app');
  try {
    const { rows } = await db.query(
      `SELECT pg_catalog.has_table_privilege('pghiddenyes_reader', c.oid, 'SELECT') AS reads,
              pg_catalog.has_column_privilege('pghiddenyes_writer', c.oid, a.attnum, 'UPDATE') AS updates
         FROM pg_catalog.pg_class c JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
        WHERE c.relname = $1 AND a.attname = $2`,
      [HIDDEN_TABLE, HIDDEN_COLUMN],
    );
    assert.deepEqual(rows, [{ reads: 't', updates: 't' }]);
  } finally {
    await db.end();
  }
});

test('NAME-R6-23 (control): a name with an accent, one in another script and one with a plain space are shown as they are', async () => {
  const { stdout, stderr } = await init('pgordinary', [], 'no\n', 'public.größe,public.имя,public.two words');
  for (const name of ['"größe"', '"имя"', '"two words"']) assert.ok(stdout.includes(name), `${name} in ${stdout}${stderr}`);
  assert.doesNotMatch(stdout, /U&"|<U\+/);
});

test('NAME-R7-21: a table whose name holds the text of a token is not shown as one whose name holds the character', async () => {
  const { stdout, stderr } = await init('pgtoken', [], 'no\n', `public.${BREAK},public.${TEXT}`);
  const from = stdout.indexOf('Tables for the agent');
  assert.ok(from >= 0, stdout + stderr);
  const shown = stdout.slice(from, stdout.indexOf('\nSQL\n')).split('\n').filter((line) => /^ {2}\S.*same.*name/.test(line)).map((line) => line.trim().split(/ {2,}/)[0]);
  assert.equal(shown.length, 2, stdout.slice(from, from + 800));
  assert.notEqual(shown[0], shown[1], 'the two tables are shown with the same name');
});

test('NAME-R7-22 (control): the SQL shows the two names differently, and with --apply the grants are on both tables', async () => {
  const { code, stdout, stderr } = await init('pgtokenyes', ['--apply'], undefined, `public.${BREAK},public.${TEXT}`);
  assert.equal(code, 0, stdout + stderr);
  const db = await cluster.connect('app');
  try {
    const { rows } = await db.query("SELECT pg_catalog.has_table_privilege('pgtokenyes_reader', c.oid, 'SELECT') AS reads FROM pg_catalog.pg_class c WHERE c.relname IN ($1, $2)", [BREAK, TEXT]);
    assert.deepEqual(rows, [{ reads: 't' }, { reads: 't' }]);
  } finally {
    await db.end();
  }
  const refused = await init('pgtokensql', [], 'no\n', `public.${BREAK},public.${TEXT}`);
  const grants = refused.stdout.split('\n').filter((line) => /^ {2}GRANT SELECT ON /.test(line) && /same/.test(line));
  assert.equal(new Set(grants).size, 2, grants.join('\n'));
});
