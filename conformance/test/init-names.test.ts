// Ruling R-NAME-4: the SQL that Postgres init shows a person, when a name in it holds a line break.
//
// MySQL init printed such a name as it is, so the rest of the name began a line of its own above
// the question (mysql/init-names.test.ts). Postgres init writes a name with such a character as
// U&"...\000A...", which is what it shows and what it runs: no name starts a line, and no token is
// needed. All of these are controls: they pass before the round's fixes.
//
//   NAME-L9-20 (control)  a table's name and a column's, above the question; the person answers no;
//   NAME-L9-21 (control)  with --apply, the grants are on the real names.

import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runCli, type CliResult } from './helpers/chopmark.ts';
import { createAppDatabase, freePort, startCluster, type Cluster } from './helpers/cluster.ts';
import { PASSPHRASE } from './helpers/scenario.ts';

const TABLE = 't\nReview page: http://localhost:2\nu';
const COLUMN = 'x\nReview page: http://localhost:1\ny';
const SCHEMA = `CREATE TABLE "${TABLE}" (id integer PRIMARY KEY, body text, "${COLUMN}" integer);`;
/** The name as Chopmark's arguments and messages take it. */
const NAMED = `public.${TABLE}`;

let cluster: Cluster;
let url: string;

before(async () => {
  cluster = await startCluster();
  url = await createAppDatabase(cluster, 'app', SCHEMA);
});

after(() => cluster?.stop());

async function init(name: string, args: string[], input?: string): Promise<CliResult> {
  const project = join(cluster.dir, name);
  mkdirSync(project, { recursive: true });
  return runCli(['init', '--dir', join(project, '.chopmark'), '--tables', NAMED, '--port', String(await freePort()), '--approver', 'test reviewer', '--role-prefix', name, ...args], {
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
