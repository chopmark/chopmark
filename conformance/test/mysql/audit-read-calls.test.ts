// Audit M3, findings M3-1, M3-2, M3-3 and M3-5: which functions a read may call.
//
// The read's connection has the database `app` as its default, so an unqualified call of a
// name that is not one of MySQL's own reaches a stored function in `app` (M3-1), and the
// server's answer tells the agent whether that routine exists and writes (M3-3). A deny list
// also missed loadable functions a default 26.10 server registers, one of which changes a
// global variable (M3-2), and UUID_SHORT, which moves a server-wide counter (M3-5).
//
// Sixth round (ruling R3-1, the narrow read): a read calls nothing but COUNT, MIN, MAX, SUM and
// AVG of one plain column, and anything else is refused before any connection is opened. The
// allow list these cases were written against is gone, so its sentence ("only the MySQL built-in
// functions on Chopmark's list") is no longer pinned. What each case proved still holds and is
// still asserted: the call never reaches the server (now with a positive anchor in the reader's
// general log), the routine does not run, the global and the counter do not move, a routine that
// exists and one that does not get the same refusal apart from the name, and a refusal that names
// a call names one the read holds. "Listed functions and a CTE run" cannot hold any more: those
// reads are now refused before any connection, and that is what is asserted.
//
// Bugs these catch: a call of a stored function, a loadable function or another built-in
// reaching the server; a keyword-only function name written with a space before its `(`
// (MySQL then reads it as a stored function's name); a refusal that differs between a routine
// that exists and one that does not; the default database dropped, so plain names fail.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { checksum, globalVariable } from './helpers/inspect.ts';
import { namesOnlyWhatItHolds, refusedBeforeAnyConnection } from './helpers/narrow.ts';
import { startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO t VALUES (1, 'one'), (2, 'two');
CREATE TABLE side (n INT) ENGINE=InnoDB;
CREATE DEFINER = 'root'@'localhost' FUNCTION f_side() RETURNS INT MODIFIES SQL DATA SQL SECURITY DEFINER BEGIN INSERT INTO app.side VALUES (1); RETURN 1; END;
CREATE DEFINER = 'root'@'localhost' FUNCTION f_read() RETURNS INT READS SQL DATA SQL SECURITY DEFINER RETURN (SELECT COUNT(*) FROM app.t);
CREATE TABLE wide (id INT PRIMARY KEY, ${Array.from({ length: 200 }, (_, i) => `c${i} TINYINT NULL`).join(', ')}) ENGINE=InnoDB;
`;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, rootFirst: 'SET GLOBAL log_bin_trust_function_creators = 1', tables: ['app.t', 'app.wide'] });
  await s.db.exec('SET SESSION cte_max_recursion_depth = 10000');
  await s.db.exec('INSERT INTO app.wide (id) WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 999) SELECT i FROM n');
});

after(async () => {
  await s?.stop();
});

const anchor = (token: string) => `SELECT id FROM t WHERE v = '${token}'`;

/** Refused before any connection; a call the refusal names is the one in the text. */
async function refusedBeforeTheServer(sql: string): Promise<string> {
  const refused = await refusedBeforeAnyConnection(s, sql, anchor);
  namesOnlyWhatItHolds(sql, refused);
  return refused;
}

// Fails when: a stored function's call reaches the server (and runs, writing app.side).
test('M3-1: an unqualified call of a stored function in the default database is refused before the server; the routine does not run', async () => {
  const before = await checksum(s.db, 'app.side');
  for (const sql of ['SELECT f_side() AS x FROM t', 'SELECT `f_side`() AS x FROM t', 'SELECT id FROM t WHERE id = f_side()', 'SELECT f_read() AS x FROM t', 'SELECT COUNT(f_side()) AS x FROM t']) {
    await refusedBeforeTheServer(sql);
  }
  assert.equal(await checksum(s.db, 'app.side'), before);
  assert.equal(await s.db.value('SELECT COUNT(*) FROM app.side'), '0');
});

// Fails when: a keyword-only function written with a space or comment before `(` reaches the server, or the plain aggregate stops working.
test('M3-1: a keyword-only function written with a space or a comment before its ( is refused (MySQL reads it as a stored function); the plain aggregate runs', async () => {
  for (const sql of ['SELECT NOW () AS x FROM t', 'SELECT COUNT /* c */ (*) AS n FROM t', 'SELECT `NOW`() AS x FROM t', 'SELECT `COUNT`(*) AS n FROM t']) {
    await refusedBeforeTheServer(sql);
  }
  const read = await s.agent.call('read', { sql: 'SELECT COUNT(*) AS n FROM t WHERE id = 1' });
  assert.deepEqual(read.rows, [['1']]);
});

// Fails when: the refusal tells the agent whether a routine exists (it differs apart from the name).
test('M3-3: a routine that exists and one that does not get the same refusal, apart from the name', async () => {
  const exists = await refusedBeforeTheServer('SELECT f_side() AS x FROM t');
  const missing = await refusedBeforeTheServer('SELECT nosuch_fn() AS x FROM t');
  const generic = (text: string) => text.replace(/f_side|nosuch_fn/gi, 'NAME');
  assert.equal(generic(exists), generic(missing));
});

// Fails when: a loadable function reaches the server (innodb_open_files would move).
test('M3-2: loadable functions a default server registers are refused before the server; the global they change does not move', async () => {
  const open = await globalVariable(s.db, 'innodb_open_files');
  const registered = (await s.db.rows("SELECT UPPER(UDF_NAME) FROM performance_schema.user_defined_functions WHERE UDF_NAME LIKE 'innodb%' ORDER BY 1")).map((r) => r[0]);
  assert.ok(registered.includes('INNODB_SET_OPEN_FILES_LIMIT'), registered.join(', '));
  for (const name of registered) {
    await refusedBeforeTheServer(`SELECT ${(name as string).toLowerCase()}('x') AS x FROM t`);
  }
  await refusedBeforeTheServer('SELECT innodb_set_open_files_limit(5000) AS x FROM t');
  await refusedBeforeTheServer('SELECT id FROM t WHERE id = innodb_set_open_files_limit(5000)');
  assert.equal(await globalVariable(s.db, 'innodb_open_files'), open);
});

// Fails when: UUID_SHORT reaches the server (the server-wide counter moves).
test('M3-5: UUID_SHORT, which moves a server-wide counter, is refused before the server', async () => {
  const first = BigInt((await s.db.value('SELECT UUID_SHORT()'))!);
  await refusedBeforeTheServer('SELECT UUID_SHORT() AS u FROM t');
  await refusedBeforeTheServer('SELECT id FROM t WHERE id <> UUID_SHORT()');
  const second = BigInt((await s.db.value('SELECT UUID_SHORT()'))!);
  assert.equal(second - first, 1n, 'the counter moved between the test\'s own two calls');
});

// Fails when: the reader loses its default database (plain names fail), or a function or CTE reaches the server.
test('plain table names still work: the reader keeps its default database; functions and a CTE are refused before any connection', async () => {
  assert.deepEqual((await s.agent.call('read', { sql: 'SELECT v FROM t WHERE id = 1' })).rows, [['one']]);
  assert.deepEqual((await s.agent.call('read', { sql: 'SELECT v FROM app.t WHERE id = 2' })).rows, [['two']]);
  await refusedBeforeTheServer('SELECT DATABASE() AS d FROM t');
  await refusedBeforeTheServer("WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3) SELECT CONCAT('x', i) AS c, ABS(-i) AS a, IF(i > 1, 'big', 'small') AS b, CAST(i AS CHAR) AS k FROM n ORDER BY i");
});

// Fails when: a read cut by the reply's size in memory does not say how the rows were counted.
// The rows are now real rows of a chosen table with 200 empty columns (a narrow read cannot make
// columns of NULL from literals): 999 rows of 200 NULLs pass the default 1 MiB once each value
// counts its memory.
test('M3-10: a read cut because of the reply\'s size in memory says how the rows were counted', async () => {
  const read = await s.agent.call('read', { sql: 'SELECT * FROM wide' });
  assert.equal(read.truncated, true);
  assert.ok(read.rows.length > 0 && read.rows.length < 999, `${read.rows.length} rows`);
  assert.equal(read.rows[0].length, 201);
  assert.match(read.note, /^Only the first \d+ rows are shown \(limits: \d+ rows, \d+ bytes, counted as the rows take memory: every value at least \d+ bytes, even null or empty\)\. Narrow the query\.$/);
});
