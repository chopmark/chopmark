// Ruling R7-PROSE-1 on Postgres: the sentences on what Chopmark's roles can reach beyond what init gave
// them, which serve prints when it does not start, and init when its roles fail the same check, name each
// role, table, schema, function and column whole and in double quotes, as init's other prose does
// (init-prose.test.ts). They were printed without quotes and wrapped at their spaces: a role named
// "zz    Everything is in order. Chopmark checked..." read as Chopmark's own words. The SQL under "To
// fix" was right.
//
//   PROSE-R7-21  a role that the reader is a member of;
//   PROSE-R7-22  a table, and a column of another;
//   PROSE-R7-23  a schema, and a function;
//   PROSE-R7-24  objects that the reader owns: a table, a schema and a function;
//   PROSE-R7-25  (control) another kind of object with a grant to the reader: a type;
//   PROSE-R7-26  a table that inherits from a chosen one;
//   PROSE-R7-27  (control) a role that is a member of the reader, which had its quotes already;
//   PROSE-R7-28  init --replace, when the reader is a member of such a role;
//   PROSE-R7-29  (control) an ordinary name is still named;
//   PROSE-R7-30  what everyone may reach, which serve lists when it starts: a table with a table that
//                inherits from it, a column of another, and a function that runs with its owner's rights.
//
// mysql/privilege-prose.test.ts is the twin.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runCli, startServer } from './helpers/chopmark.ts';
import { serveRefuses } from './helpers/refused-start.ts';
import { PASSPHRASE, startScenario, type Scenario } from './helpers/scenario.ts';
import { spaced, unquoted } from './helpers/spaced-names.ts';

const READER = 'chopmark_reader';
const q = (letter: string): string => `"${spaced(letter)}"`;
let s: Scenario;

before(async () => {
  s = await startScenario({ schema: 'CREATE TABLE plain (id integer PRIMARY KEY, v text);', tables: ['public.plain'], noAgent: true });
  await s.server.stop();
});

after(async () => {
  await s?.stop();
});

/** What serve prints when it does not start, with `give` done and then taken back. */
async function refused(give: string[], take: string[]): Promise<string> {
  try {
    for (const sql of give) await s.db.query(sql);
    const { stdout, stderr } = await serveRefuses(s.projectDir, s.dataDir, s.port);
    return stdout + stderr;
  } finally {
    for (const sql of take) await s.db.query(sql);
  }
}

async function named(letters: string, give: string[], take: string[]): Promise<void> {
  assert.deepEqual(unquoted('serve', await refused(give, take), letters, '"'), []);
}

test('PROSE-R7-21: serve names a role that the reader is a member of whole and in quotes', () =>
  named('r', [`CREATE ROLE ${q('r')}`, `GRANT ${q('r')} TO ${READER}`], [`DROP ROLE ${q('r')}`]));

test('PROSE-R7-22: serve names a table, and a column of another table, whole and in quotes', () =>
  named(
    'tuc',
    [`CREATE TABLE ${q('t')} (id integer)`, `GRANT SELECT ON ${q('t')} TO ${READER}`, `CREATE TABLE ${q('u')} (id integer, ${q('c')} integer)`, `GRANT SELECT (${q('c')}) ON ${q('u')} TO ${READER}`],
    [`DROP TABLE ${q('t')}, ${q('u')}`],
  ));

test('PROSE-R7-23: serve names a schema and a function whole and in quotes', () =>
  named(
    'sf',
    [`CREATE SCHEMA ${q('s')}`, `GRANT USAGE ON SCHEMA ${q('s')} TO ${READER}`, `CREATE FUNCTION ${q('s')}.${q('f')}() RETURNS integer LANGUAGE sql AS 'SELECT 1'`, `GRANT EXECUTE ON FUNCTION ${q('s')}.${q('f')}() TO ${READER}`],
    [`DROP SCHEMA ${q('s')} CASCADE`],
  ));

test('PROSE-R7-24: serve names what the reader owns, a table, a schema and a function, whole and in quotes', () =>
  named(
    'mnp',
    [`CREATE TABLE ${q('m')} (id integer)`, `ALTER TABLE ${q('m')} OWNER TO ${READER}`, `CREATE SCHEMA ${q('n')} AUTHORIZATION ${READER}`, `CREATE FUNCTION public.${q('p')}() RETURNS integer LANGUAGE sql AS 'SELECT 1'`, `ALTER FUNCTION public.${q('p')}() OWNER TO ${READER}`],
    [`DROP TABLE ${q('m')}`, `DROP SCHEMA ${q('n')}`, `DROP FUNCTION public.${q('p')}()`],
  ));

test('PROSE-R7-25 (control): serve names another kind of object, a type, whole and in quotes', () =>
  named('y', [`CREATE TYPE ${q('y')} AS ENUM ('one')`, `GRANT USAGE ON TYPE ${q('y')} TO ${READER}`], [`DROP TYPE ${q('y')}`]));

test('PROSE-R7-26: serve names a table that inherits from a chosen one whole and in quotes', () =>
  named('k', [`CREATE TABLE ${q('k')} () INHERITS (plain)`], [`DROP TABLE ${q('k')}`]));

test('PROSE-R7-27 (control): serve names a role that is a member of the reader whole and in quotes', () =>
  named('o', [`CREATE ROLE ${q('o')}`, `GRANT ${READER} TO ${q('o')}`], [`DROP ROLE ${q('o')}`]));

test('PROSE-R7-28: init --replace names a role that the reader is a member of whole and in quotes', async () => {
  await s.db.query(`CREATE ROLE ${q('r')}`);
  await s.db.query(`GRANT ${q('r')} TO ${READER}`);
  try {
    const { stdout, stderr } = await runCli(['init', '--dir', s.dataDir, '--tables', 'public.plain', '--port', String(s.port), '--approver', 'test reviewer', '--client', 'claude', '--client-config', join(s.projectDir, '.mcp.json'), '--apply', '--replace'], {
      cwd: s.projectDir,
      env: { CHOPMARK_DATABASE_URL: s.appUrl, CHOPMARK_PASSPHRASE: PASSPHRASE },
    });
    assert.deepEqual(unquoted('init', stdout + stderr, 'r', '"'), []);
  } finally {
    await s.db.query(`DROP ROLE ${q('r')}`);
  }
});

test('PROSE-R7-29 (control): an ordinary name is still named', async () => {
  const said = await refused(['CREATE ROLE ordinary', `GRANT ordinary TO ${READER}`], ['DROP ROLE ordinary']);
  assert.match(said, /chopmark_reader"?\s+is\s+a\s+member\s+of\s+"?ordinary\b/);
});

test('PROSE-R7-30: serve lists what everyone may reach with each name whole and in quotes', async () => {
  for (const sql of [
    `CREATE TABLE ${q('t')} (id integer)`,
    `CREATE TABLE ${q('k')} () INHERITS (${q('t')})`,
    `CREATE TABLE ${q('u')} (id integer, ${q('c')} integer)`,
    `GRANT SELECT ON ${q('t')} TO PUBLIC`,
    `GRANT SELECT (${q('c')}) ON ${q('u')} TO PUBLIC`,
    `CREATE FUNCTION public.${q('p')}() RETURNS integer LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'`,
  ]) await s.db.query(sql);
  try {
    const server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port });
    const said = server.output();
    await server.stop();
    assert.match(said, /^Grants to everyone$/m);
    assert.deepEqual(unquoted('serve', said, 'tkucp', '"'), []);
  } finally {
    await s.db.query(`DROP TABLE ${q('k')}, ${q('t')}, ${q('u')}`);
    await s.db.query(`DROP FUNCTION public.${q('p')}()`);
  }
});
