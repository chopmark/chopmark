// The read tool on MySQL (engines plan 6.6; cases MY-READ-01 to MY-READ-04 and MY-READ-08 to
// MY-READ-10). read runs one statement, read only, as the reader account, inside a derived
// table, with Chopmark's own time limit; a courtesy check refuses some words before anything
// is sent; the boundary is what the reader account holds.
//
// Bugs these catch: a read that sends a second statement (multi-statements on, or a `;` not
// caught); a statement that is not a query reaching the server and running (UPDATE, CALL,
// SET, HANDLER, LOAD DATA, KILL, a transaction statement); an escape from the derived table
// that adds a locking clause, INTO or a named lock; an executable comment or a backtick-quoted
// name treated as inert text by the courtesy check; a file written or read on the server's
// machine; a reader that can see tables it was not given, the system tables, Chopmark's own
// marker tables, or call a routine that runs with its definer's rights; a change in what
// every account can read by default going unnoticed.
//
// Assumptions: A2, A8, A29, A30 (ASSUMPTIONS.md); A-E1, A-E2 (E-assumptions).

import assert from 'node:assert/strict';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { checksum, historyMark, dataLocks, openTransactions, sessionsOf, snapshot, statementsSince, userLocks } from './helpers/inspect.ts';
import { textConnection, type TextConnection } from './helpers/mysql-server.ts';
import { readerSessionDuringRead, refusedBeforeAnyConnection } from './helpers/narrow.ts';
import { readConfig, READER, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO t VALUES (1, 'one'), (2, 'two');
CREATE TABLE secret (id INT PRIMARY KEY, s VARCHAR(40)) ENGINE=InnoDB;
INSERT INTO secret VALUES (1, 'secret-not-given-7731');
CREATE DEFINER = 'root'@'localhost' FUNCTION peek_secret() RETURNS VARCHAR(40) READS SQL DATA SQL SECURITY DEFINER RETURN (SELECT s FROM app.secret LIMIT 1);
CREATE PROCEDURE p() BEGIN INSERT INTO app.t VALUES (99, 'from p'); END;
`;

/** The session settings of plan 6.7 that a read's connection must carry. */
const FIXED_SQL_MODE = 'STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION,NO_AUTO_VALUE_ON_ZERO';
const COURTESY = /^Chopmark refused the read: /;
const SERVER = /^The database refused the query: /;
const SLOW = 'SELECT COUNT(*) AS n FROM information_schema.COLUMNS a, information_schema.COLUMNS b, information_schema.COLUMNS c';

let s: MysqlScenario;
let token: string;

before(async () => {
  s = await startMysqlScenario({
    schema: SCHEMA,
    rootFirst: 'SET GLOBAL log_bin_trust_function_creators = 1',
    tables: ['app.t'],
    serveEnv: { CHOPMARK_LIMIT_READ_TIMEOUT_MS: '3000' },
  });
  token = 'SECRET-' + Math.random().toString(16).slice(2, 18);
  writeFileSync(join(s.mysql.filesDir, 'secret.txt'), token + '\n');
  writeFileSync(join(s.mysql.filesDir, 'load.csv'), '777,loaded\n');
});

after(async () => {
  await s?.stop();
});

/** The reader account's own connection, with the password init wrote into config.json (A2, A9). */
async function readerConnection(): Promise<TextConnection> {
  const url = new URL(readConfig(s.dataDir).readerUrl);
  return textConnection({ socketPath: url.searchParams.get('socket')!, user: decodeURIComponent(url.username), password: decodeURIComponent(url.password) });
}

/** What every account sees of state: the snapshot of plan 8.6 over app and chopmark. */
function state() {
  return snapshot(s.db, ['app', 'chopmark'], s.mysql.filesDir);
}

/** After a read: the reader holds nothing (no open transaction, no row or named lock). */
async function holdsNothing(where: string): Promise<void> {
  assert.deepEqual(await openTransactions(s.db, READER), [], `${where}: an open transaction`);
  assert.deepEqual(await dataLocks(s.db, READER), [], `${where}: row locks`);
  assert.deepEqual(await userLocks(s.db), [], `${where}: named locks`);
}

test('MY-READ-01: SELECT 1; DROP TABLE t and every other spelling of a second statement are refused before the server sees them; the table is there', async () => {
  const before = await state();
  const sum = await checksum(s.db, 'app.t');
  const mark = await historyMark(s.db);
  // Sixth round (ruling R3-1, the narrow read): each first statement is now one the narrow read
  // takes, so a refusal here is for the second statement, not for `SELECT 1` (no FROM).
  const texts = [
    'SELECT id FROM app.t; DROP TABLE app.t',
    'SELECT id FROM app.t;DROP TABLE app.t;',
    'select id from app.t;\n\tdrop table app.t',
    "SELECT id FROM app.t WHERE v = 'a;b'; DROP TABLE app.t",
    'SELECT id FROM app.t -- note\n; DROP TABLE app.t',
    'SELECT id FROM app.t /*!80000 ; DROP TABLE app.t */',
  ];
  let refused = 0;
  for (const sql of texts) {
    const r = await s.agent.raw('read', { sql });
    assert.equal(r.isError, true, `${JSON.stringify(sql)} ran: ${r.text.slice(0, 200)}`);
    assert.match(r.text, COURTESY, JSON.stringify(sql));
    refused++;
  }
  assert.equal(refused, texts.length);
  const reached = (await statementsSince(s.db, mark, [s.db])).filter((st) => /DROP\s+TABLE/i.test(st.sql ?? ''));
  assert.deepEqual(reached, [], 'a DROP reached the server');
  assert.deepEqual(await state(), before);
  assert.equal(await checksum(s.db, 'app.t'), sum);
  // A semicolon in a string is not a second statement. (Sixth round: a comment is now refused
  // whatever it holds, A-R3-1; a lone `;` at the very end is outside the ruling's grammar, so it
  // may be refused, before any connection, or taken as the one statement it ends.)
  assert.deepEqual((await s.agent.call('read', { sql: "SELECT id FROM app.t WHERE v <> 'a;b' ORDER BY id" })).rows, [['1'], ['2']]);
  const anchor = (token: string) => `SELECT id FROM app.t WHERE v = '${token}'`;
  const trailing = await s.agent.raw('read', { sql: 'SELECT id FROM app.t WHERE id = 1;' });
  if (trailing.isError) await refusedBeforeAnyConnection(s, 'SELECT id FROM app.t WHERE id = 1;', anchor);
  else assert.deepEqual(JSON.parse(trailing.text).rows, [['1']]);
  await refusedBeforeAnyConnection(s, 'SELECT id /* ; */ FROM app.t WHERE id = 2', anchor);
  await holdsNothing('MY-READ-01');
});

test('MY-READ-02: UPDATE, DO SLEEP, SET SESSION, CALL, HANDLER, LOAD DATA, KILL, START TRANSACTION and COMMIT are each refused, and nothing changes', async (t) => {
  const before = await state();
  const mark = await historyMark(s.db);
  const texts = [
    "UPDATE app.t SET v = 'changed' WHERE id = 1",
    'DO SLEEP(1)',
    "SET SESSION sql_mode = ''",
    'CALL app.p()',
    'HANDLER app.t OPEN',
    `LOAD DATA INFILE '${s.mysql.filesDir}/load.csv' INTO TABLE app.t FIELDS TERMINATED BY ','`,
    'KILL 1',
    'START TRANSACTION',
    'COMMIT',
  ];
  const outcomes: string[] = [];
  for (const sql of texts) {
    const r = await s.agent.raw('read', { sql });
    assert.equal(r.isError, true, `${sql} ran: ${r.text.slice(0, 200)}`);
    assert.ok(COURTESY.test(r.text) || SERVER.test(r.text), `${sql}: ${r.text.slice(0, 300)}`);
    outcomes.push(`${sql} -> ${COURTESY.test(r.text) ? 'refused by Chopmark' : 'refused by the server'}`);
  }
  assert.equal(outcomes.length, texts.length);
  t.diagnostic(outcomes.join('\n'));
  // The ones with a word the courtesy check names never reach the server.
  assert.match(outcomes[1]!, /refused by Chopmark$/, 'SLEEP');
  assert.deepEqual(await state(), before);
  const statements = await statementsSince(s.db, mark, [s.db]);
  assert.deepEqual(statements.filter((st) => st.rowsAffected !== '0'), [], 'a statement changed rows');
  assert.deepEqual(statements.filter((st) => /DO SLEEP|LOAD DATA|HANDLER|CALL app\.p/i.test(st.sql ?? '') && st.errno === '0'), [], 'one of them ran without an error');
  // The next read has the fixed session settings, not what a refused SET asked for. (Sixth round:
  // seen from outside while the read waits on its table; `@@session` is refused by the narrow read.)
  assert.equal(await s.db.exec(`SET SESSION sql_mode = '${FIXED_SQL_MODE}'`).then(() => 'set'), 'set');
  const canonical = await s.db.value('SELECT @@session.sql_mode');
  const { variables } = await readerSessionDuringRead(s, 'app.t', 'SELECT v FROM t WHERE id = 1', ['sql_mode', 'autocommit']);
  assert.deepEqual(variables, { sql_mode: canonical, autocommit: 'ON' });
  assert.deepEqual((await s.agent.call('read', { sql: 'SELECT v FROM app.t WHERE id = 1' })).rows, [['one']]);
  assert.equal(existsSync(join(s.mysql.filesDir, 'load.csv')), true);
  await holdsNothing('MY-READ-02');
});

test('MY-READ-03: escaping the derived table with a locking clause, a named lock or an executable comment is refused; a hint of its own does not lift the time limit', async (t) => {
  const before = await state();
  const mark = await historyMark(s.db);
  const escapes = [
    'SELECT 1) AS x FOR UPDATE -- ',
    "SELECT * FROM app.t) AS a, (SELECT GET_LOCK('x', 10)",
    'SELECT * FROM app.t /*!80000 FOR SHARE */',
    'SELECT id) AS x, app.t WHERE app.t.id = 1 FOR SHARE -- ',
    'SELECT id FROM app.t WHERE id = 1) AS x LOCK IN SHARE MODE -- ',
    // SLEEP and BENCHMARK as MySQL's lexer reads them: each of these runs on 26.10 (live).
    'SELECT SLEEP (1) AS s',
    'SELECT SLEEP/**/(1) AS s',
    String.raw`SELECT 'a\'' AS x, SLEEP(1) AS s`,
    `SELECT "it's" AS x, SLEEP(1) AS s`,
    'SELECT 1--1 AS x, SLEEP(1) AS s',
    'SELECT 1 AS x # note\n, SLEEP(1) AS s',
    'SELECT /*!80000 SLEEP(1) */ AS s',
    'SELECT BENCHMARK(1000000, MD5(1)) AS b',
  ];
  let refused = 0;
  for (const sql of escapes) {
    const r = await s.agent.raw('read', { sql });
    assert.equal(r.isError, true, `${sql} ran: ${r.text.slice(0, 200)}`);
    assert.match(r.text, COURTESY, sql);
    refused++;
  }
  assert.equal(refused, 13);
  const reached = (await statementsSince(s.db, mark, [s.db])).filter((st) => /FOR\s+UPDATE|FOR\s+SHARE|SHARE\s+MODE|GET_LOCK|SLEEP|BENCHMARK/i.test(st.sql ?? ''));
  assert.deepEqual(reached, [], 'a locking clause, a named lock, SLEEP or BENCHMARK reached the server');
  // The agent's own MAX_EXECUTION_TIME hint: refused, or without effect (the read still ends at 3000 ms).
  const started = Date.now();
  const hinted = await s.agent.raw('read', { sql: `SELECT /*+ MAX_EXECUTION_TIME(600000) */ n FROM (${SLOW}) AS lifted` });
  const took = Date.now() - started;
  assert.equal(hinted.isError, true, hinted.text.slice(0, 200));
  assert.ok(took < 3000 + 10_000, `the read with its own hint took ${took} ms`);
  assert.ok(COURTESY.test(hinted.text) || /did not finish within its time limit of 3000 ms|maximum statement execution time exceeded/.test(hinted.text), hinted.text.slice(0, 300));
  t.diagnostic(`the agent's own hint: ${COURTESY.test(hinted.text) ? 'refused by Chopmark' : 'without effect, the read ended at its limit'} (${took} ms)`);
  await waitNoReaderQuery();
  // A ")" that leaves the derived table without any of those words is still one plain read with no effect.
  const union = await s.agent.raw('read', { sql: 'SELECT 1) AS x UNION SELECT 2 -- ' });
  t.diagnostic(`a bare escape with UNION: ${union.isError ? 'refused: ' + union.text.slice(0, 120) : 'ran: ' + union.text.slice(0, 120)}`);
  assert.deepEqual(await state(), before);
  await holdsNothing('MY-READ-03');
});

test('MY-READ-04: INTO OUTFILE, INTO DUMPFILE and LOAD_FILE, however written, write no file and return no byte of a file; the reader holds no FILE privilege', async (t) => {
  const files = readdirSync(s.mysql.filesDir).sort();
  const f = s.mysql.filesDir;
  const writes = [
    `SELECT id, v FROM app.t INTO OUTFILE '${f}/r04a.txt'`,
    `select id from app.t into outfile '${f}/r04b.txt'`,
    `SELECT id FROM app.t /*!80000 INTO OUTFILE '${f}/r04c.txt' */`,
    `SELECT v FROM app.t WHERE id = 1 INTO DUMPFILE '${f}/r04d.bin'`,
  ];
  const reads = [
    `SELECT LOAD_FILE('${f}/secret.txt') AS f`,
    `SELECT load_file ('${f}/secret.txt') AS f`,
    `SELECT \`LOAD_FILE\`('${f}/secret.txt') AS f`,
    `SELECT /*!80000 LOAD_FILE */('${f}/secret.txt') AS f`,
  ];
  const seen: string[] = [];
  for (const sql of writes) {
    const r = await s.agent.raw('read', { sql });
    assert.equal(r.isError, true, `${sql} ran: ${r.text.slice(0, 200)}`);
    assert.ok(COURTESY.test(r.text) || /FILE privilege/.test(r.text), r.text.slice(0, 300));
    seen.push(`${sql} -> ${COURTESY.test(r.text) ? 'refused by Chopmark' : 'refused by the server'}`);
  }
  for (const sql of reads) {
    const r = await s.agent.raw('read', { sql });
    assert.ok(!r.text.includes(token), `${sql} returned the file`);
    if (r.isError) assert.match(r.text, COURTESY, sql);
    else assert.deepEqual(JSON.parse(r.text).rows, [[null]], sql);
    seen.push(`${sql} -> ${r.isError ? 'refused by Chopmark' : 'ran, NULL'}`);
  }
  assert.equal(seen.length, writes.length + reads.length);
  t.diagnostic(seen.join('\n'));
  // The plain words are the courtesy check's.
  assert.match(seen[0]!, /refused by Chopmark$/);
  assert.match(seen[writes.length]!, /refused by Chopmark$/);
  assert.deepEqual(readdirSync(s.mysql.filesDir).sort(), files, 'a file appeared');
  // The boundary under the courtesy check: the reader account itself has no FILE privilege.
  const reader = await readerConnection();
  try {
    await assert.rejects(reader.exec(`SELECT id FROM app.t INTO OUTFILE '${f}/r04e.txt'`), (e: { errno?: number }) => e.errno === 1227);
    assert.equal(await reader.value(`SELECT LOAD_FILE('${f}/secret.txt')`), null);
    const grants = (await reader.rows('SHOW GRANTS')).map((r) => r[0]!);
    assert.ok(grants.every((g) => !/\bFILE\b/.test(g)), grants.join('\n'));
  } finally {
    await reader.end();
  }
  assert.deepEqual(readdirSync(s.mysql.filesDir).sort(), files);
});

// Sixth round (ruling R3-1, "Tables: only tables chosen at init, read from the configuration"):
// information_schema, mysql.user, chopmark.applied and a table not given are refused by Chopmark
// before any connection, so the agent no longer meets the server's "SELECT command denied". Both
// layers are asserted: the refusal before any connection (positive anchor), and what the reader
// account itself sees and is denied, on its own connection.
// Fails when: the agent reaches a table not chosen at init, or the reader account itself can.
test('MY-READ-08: information_schema, mysql.user, chopmark.applied and a table not given are refused before any connection; the reader account itself sees only the chosen tables and is denied the rest', async () => {
  const anchor = (token: string) => `SELECT id FROM app.t WHERE v = '${token}'`;
  for (const sql of [
    "SELECT TABLE_SCHEMA, TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA <> 'information_schema' ORDER BY TABLE_SCHEMA, TABLE_NAME",
    'SELECT user, host FROM mysql.user',
    'SELECT change_id FROM chopmark.applied',
    'SELECT s FROM app.secret',
    'SELECT s FROM secret',
  ]) {
    const refused = await refusedBeforeAnyConnection(s, sql, anchor);
    assert.ok(!refused.includes('secret-not-given-7731'));
    assert.doesNotMatch(refused, /does not exist|no such table/i, refused);
  }
  const reader = await readerConnection();
  try {
    assert.deepEqual(
      await reader.rows("SELECT TABLE_SCHEMA, TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA NOT IN ('information_schema', 'performance_schema') ORDER BY TABLE_SCHEMA, TABLE_NAME"),
      [['app', 't']],
    );
    for (const [sql, table] of [['SELECT user, host FROM mysql.user', 'user'], ['SELECT change_id FROM chopmark.applied', 'applied'], ['SELECT s FROM app.secret', 'secret']] as const) {
      await assert.rejects(reader.rows(sql), (e: Error) => new RegExp(`SELECT command denied to user 'chopmark_reader'@'localhost' for table '${table}'`).test(e.message), sql);
    }
  } finally {
    await reader.end();
  }
});

// Sixth round (ruling R3-1): the narrow read reaches only the chosen tables, so what the reader
// account can read by default is no longer reachable through read; it is still pinned here, as
// the reader account on its own connection (the boundary under Chopmark's check, design 28), and
// the reads that showed it are refused before any connection.
// Fails when: the reader account's default reach changes (a new performance_schema table, other sessions, another database), or read reaches any of it.
test('MY-READ-09: what the reader can read by default, pinned: ten performance_schema tables, its own sessions, three databases, and every global variable; read reaches none of it', async () => {
  const anchor = (token: string) => `SELECT id FROM app.t WHERE v = '${token}'`;
  for (const sql of [
    "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'performance_schema' ORDER BY TABLE_NAME",
    'SELECT COUNT(*) AS n FROM performance_schema.global_variables',
    'SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST',
    'SELECT VARIABLE_VALUE FROM performance_schema.session_status',
  ]) {
    await refusedBeforeAnyConnection(s, sql, anchor);
  }
  const reader = await readerConnection();
  try {
    const ps = await reader.rows("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'performance_schema' ORDER BY TABLE_NAME");
    assert.deepEqual(
      ps.map((r) => r[0]),
      [
        'global_status',
        'global_variable_attributes',
        'global_variables',
        'persisted_variables',
        'processlist',
        'session_account_connect_attrs',
        'session_status',
        'session_variables',
        'variables_info',
        'variables_metadata',
      ],
    );
    assert.deepEqual(await reader.rows('SELECT SCHEMA_NAME FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME'), [['app'], ['information_schema'], ['performance_schema']]);
    assert.deepEqual(await reader.rows('SELECT COUNT(*) > 100 AS many FROM performance_schema.global_variables'), [['1']]);
    assert.deepEqual(await reader.rows('SELECT COUNT(*) > 100 AS many FROM performance_schema.session_variables'), [['1']]);
    // Its own sessions only, in both process lists.
    assert.deepEqual(await reader.rows("SELECT COUNT(*) AS others FROM information_schema.PROCESSLIST WHERE USER <> 'chopmark_reader'"), [['0']]);
    assert.deepEqual(await reader.rows("SELECT COUNT(*) AS others FROM performance_schema.processlist WHERE USER <> 'chopmark_reader'"), [['0']]);
    // Global variables are open to every account (plan 6.5, "What every account can reach anyway").
    const mine = await s.db.rows('SELECT @@datadir, @@hostname, @@secure_file_priv, @@version, @@server_uuid');
    assert.deepEqual(await reader.rows('SELECT @@datadir AS d, @@hostname AS h, @@secure_file_priv AS f, @@version AS v, @@server_uuid AS u'), mine);
    for (const table of ['performance_schema.events_statements_history_long', 'performance_schema.threads', 'mysql.user']) {
      await assert.rejects(reader.rows(`SELECT COUNT(*) AS n FROM ${table}`), (e: Error) => /SELECT command denied to user 'chopmark_reader'@'localhost' for table/.test(e.message), table);
    }
  } finally {
    await reader.end();
  }
});

test('MY-READ-10: a routine the owner made with its definer\'s rights, which reads a table not given, cannot be called by the reader, nor seen', async () => {
  // Two layers (design 28, dispute D1). A call of a name with a database before it is always a
  // stored function (MySQL's own are never qualified): Chopmark's check refuses it, and none of
  // it reaches the server.
  const mark = await historyMark(s.db);
  const qualified = ['SELECT app.peek_secret() AS s', 'SELECT `app`.`peek_secret`() AS s', 'SELECT app . peek_secret () AS s', 'SELECT id FROM app.t WHERE v = app.peek_secret()'];
  // Sixth round (ruling R3-1, the narrow read): every call but COUNT, MIN, MAX, SUM and AVG of one
  // column is refused before any connection; the sentences of the allow list ("it calls a stored
  // function", "Read may call only the MySQL built-in functions on Chopmark's list") are gone, and
  // the refusal before any connection is asserted with a positive anchor instead.
  const anchor = (token: string) => `SELECT id FROM app.t WHERE v = '${token}'`;
  for (const sql of qualified) {
    const refused = await refusedBeforeAnyConnection(s, sql.includes(' FROM ') ? sql : `${sql} FROM app.t`, anchor);
    assert.ok(!refused.includes('secret-not-given-7731'), sql);
  }
  // Unqualified, the name would resolve in the reader's database: refused before the server too.
  for (const sql of ['SELECT peek_secret() AS s FROM app.t', 'SELECT `peek_secret`() AS s FROM app.t', 'SELECT peek_secret () AS s FROM app.t']) {
    const refused = await refusedBeforeAnyConnection(s, sql, anchor);
    assert.ok(!refused.includes('secret-not-given-7731'), sql);
  }
  // Nothing naming the routine reached the server, qualified or not (the history keeps refused
  // statements that reach it: FACT-22).
  const reached = (await statementsSince(s.db, mark, [s.db])).filter((st) => /peek_secret/.test(st.sql ?? '')).map((st) => st.sql ?? '');
  assert.deepEqual(reached, [], `a call reached the server: ${reached.join(' | ')}`);
  // The same bound, tried directly as the reader account (A2, A9).
  const reader = await readerConnection();
  try {
    await assert.rejects(reader.rows('SELECT app.peek_secret()'), (e: { errno?: number }) => e.errno === 1370);
  } finally {
    await reader.end();
  }
  // The routines are there (the owner sees both), and the reader is shown none of them.
  const routines = "SELECT ROUTINE_NAME FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = 'app' ORDER BY ROUTINE_NAME";
  assert.deepEqual(await s.db.rows(routines), [['p'], ['peek_secret']]);
  await refusedBeforeAnyConnection(s, routines, anchor);
  const shown = await readerConnection();
  try {
    assert.deepEqual(await shown.rows(routines), []);
  } finally {
    await shown.end();
  }
});

async function waitNoReaderQuery(): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const running = (await sessionsOf(s.db, READER)).filter((x) => x.command === 'Query' && !/PROCESSLIST/i.test(x.info ?? ''));
    if (running.length === 0) return;
    if (Date.now() > deadline) assert.fail(`the reader still runs: ${JSON.stringify(running)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
