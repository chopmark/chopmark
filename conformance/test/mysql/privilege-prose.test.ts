// Twin of ../privilege-prose.test.ts on MySQL (ruling R7-PROSE-1): the sentences on what Chopmark's accounts
// can reach beyond what init gave them name each table, column, database, routine and role whole and in
// backquotes. All of these are controls: they passed before the round's fixes.
//
//   PROSE-R7-01 (control)  a table with a grant to the reader, and a column of another;
//   PROSE-R7-02 (control)  a database, and a routine;
//   PROSE-R7-03 (control)  a role that the reader was given.
//
// The names are in small letters: on macOS MySQL shows a table's name so in SHOW GRANTS.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { spaced, unquoted } from '../helpers/spaced-names.ts';
import { serveRefuses, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const READER = "'chopmark_reader'@'localhost'";
const q = (letter: string): string => `\`${spaced(letter)}\``;
/** A role's name is at most 32 characters. */
const ROLE = 'zu  zvzz zwzz zxzz zyzz';
let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({ schema: 'CREATE TABLE plain (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;', tables: ['app.plain'], noAgent: true });
  await s.server.stop();
});

after(async () => {
  await s?.stop();
});

/** What serve prints when it does not start, with `give` done and then taken back. */
async function refused(give: string[], take: string[]): Promise<string> {
  try {
    for (const sql of give) await s.db.exec(sql);
    const { stdout, stderr } = await serveRefuses(s.projectDir, s.dataDir, s.port);
    return stdout + stderr;
  } finally {
    for (const sql of take) await s.db.exec(sql);
  }
}

test('PROSE-R7-01 (control): serve names a table, and a column of another table, whole and in backquotes', async () => {
  const said = await refused(
    [`CREATE TABLE app.${q('t')} (id INT PRIMARY KEY)`, `GRANT SELECT ON app.${q('t')} TO ${READER}`, `CREATE TABLE app.${q('u')} (id INT PRIMARY KEY, ${q('c')} INT)`, `GRANT SELECT (${q('c')}) ON app.${q('u')} TO ${READER}`],
    [`REVOKE SELECT ON app.${q('t')} FROM ${READER}`, `REVOKE SELECT (${q('c')}) ON app.${q('u')} FROM ${READER}`, `DROP TABLE app.${q('t')}, app.${q('u')}`],
  );
  assert.deepEqual(unquoted('serve', said, 'tuc', '`'), []);
});

test('PROSE-R7-02 (control): serve names a database and a routine whole and in backquotes', async () => {
  const said = await refused(
    [`CREATE DATABASE ${q('d')}`, `GRANT SELECT ON ${q('d')}.* TO ${READER}`, `CREATE PROCEDURE app.${q('p')}() SELECT 1`, `GRANT EXECUTE ON PROCEDURE app.${q('p')} TO ${READER}`],
    [`REVOKE SELECT ON ${q('d')}.* FROM ${READER}`, `REVOKE EXECUTE ON PROCEDURE app.${q('p')} FROM ${READER}`, `DROP DATABASE ${q('d')}`, `DROP PROCEDURE app.${q('p')}`],
  );
  assert.deepEqual(unquoted('serve', said, 'dp', '`'), []);
});

test('PROSE-R7-03 (control): serve names a role that the reader was given whole and in backquotes', async () => {
  const said = await refused([`CREATE ROLE '${ROLE}'`, `GRANT '${ROLE}' TO ${READER}`], [`DROP ROLE '${ROLE}'`]);
  assert.ok(said.includes(`\`${ROLE}\``), said);
  assert.deepEqual(said.split('\n').filter((line) => /\bz[uvwxy](zz)?\b/.test(line.split(`\`${ROLE}\``).join(''))), []);
});
