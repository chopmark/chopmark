// FACT-*: what MySQL 26.10 (Homebrew) does, read with plain mysql2 connections and no Chopmark
// at all. The engines plan lists MySQL facts it could not confirm from a manual (sections 6.2,
// 6.3, 6.5, 6.6, 10.3), each with a deciding test in section 8.2. The deciding tests need the
// adapter; the facts themselves do not, so they are settled here, now, on the live server.
// These tests pass by design against any build: they pin the engine. If a later server
// behaves otherwise, the fact turns red here and the adapter's argument must be read again.
//
// Each test names the plan's row or case it settles.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { dataLocks, historyMark, metadataLocks, statementsSince } from './helpers/inspect.ts';
import { literal, MYSQLBINLOG, startMysql, type MysqlServer, type TextConnection } from './helpers/mysql-server.ts';

let mysql: MysqlServer;
let root: TextConnection;
const open: TextConnection[] = [];

const STRICT = "SET SESSION sql_mode = 'STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION,NO_AUTO_VALUE_ON_ZERO'";

before(async () => {
  mysql = await startMysql();
  root = await mysql.root();
  await root.exec(`
    CREATE DATABASE app; CREATE DATABASE chopmark;
    CREATE TABLE app.parent (id INT PRIMARY KEY, code VARCHAR(10) NOT NULL UNIQUE, v VARCHAR(20)) ENGINE=InnoDB;
    CREATE TABLE app.secret_child (id INT PRIMARY KEY, parent_code VARCHAR(10), FOREIGN KEY (parent_code) REFERENCES app.parent (code) ON DELETE CASCADE ON UPDATE CASCADE) ENGINE=InnoDB;
    CREATE TABLE app.chosen_child (id INT PRIMARY KEY, parent_id INT, FOREIGN KEY (parent_id) REFERENCES app.parent (id)) ENGINE=InnoDB;
    INSERT INTO app.parent VALUES (1, 'a', 'x'), (2, 'b', 'y');
    INSERT INTO app.secret_child VALUES (1, 'a');
    INSERT INTO app.chosen_child VALUES (1, 1);
    CREATE TABLE chopmark.applied (change_id VARCHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY, digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, approver VARCHAR(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL, applied_at DATETIME(6) NOT NULL) ENGINE=InnoDB;
    CREATE USER 'w'@'localhost' IDENTIFIED WITH caching_sha2_password BY 'w-password-0123456789' WITH MAX_USER_CONNECTIONS 16;
    CREATE USER 'r'@'localhost' IDENTIFIED WITH caching_sha2_password BY 'r-password-0123456789' WITH MAX_USER_CONNECTIONS 16;
    GRANT SELECT, UPDATE, TRIGGER ON app.parent TO 'w'@'localhost';
    GRANT SELECT, UPDATE, TRIGGER ON app.chosen_child TO 'w'@'localhost';
    GRANT SELECT, INSERT, TRIGGER ON chopmark.applied TO 'w'@'localhost';
    GRANT SELECT ON app.parent TO 'r'@'localhost';
  `);
});

after(async () => {
  for (const c of open) await c.end();
  await root?.end();
  await mysql?.stop();
});

async function as(user: 'w' | 'r'): Promise<TextConnection> {
  const c = await mysql.connect({ user, password: `${user}-password-0123456789`, multipleStatements: true });
  open.push(c);
  return c;
}

async function errno(p: Promise<unknown>): Promise<number> {
  try {
    await p;
  } catch (error) {
    return (error as { errno: number }).errno;
  }
  return 0;
}

test('FACT-01 (MY-VIS-02, plan 6.3 decision 3): a foreign key declared on a table an account holds no privilege on is invisible to it; INNODB_FOREIGN needs PROCESS', async () => {
  const w = await as('w');
  const fromWriter = await w.rows(
    "SELECT CONSTRAINT_NAME, TABLE_NAME, REFERENCED_TABLE_NAME FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = 'app' ORDER BY CONSTRAINT_NAME",
  );
  assert.deepEqual(fromWriter, [['chosen_child_ibfk_1', 'chosen_child', 'parent']], 'the key from secret_child is not seen');
  assert.deepEqual(
    await w.rows("SELECT TABLE_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE REFERENCED_TABLE_SCHEMA = 'app' ORDER BY TABLE_NAME"),
    [['chosen_child', 'parent_id', 'parent', 'id']],
  );
  assert.deepEqual(
    await root.rows("SELECT CONSTRAINT_NAME FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = 'app' ORDER BY CONSTRAINT_NAME"),
    [['chosen_child_ibfk_1'], ['secret_child_ibfk_1']],
  );
  assert.equal(await errno(w.rows('SELECT * FROM information_schema.INNODB_FOREIGN')), 1227);
  // The tables the writer can see are exactly those it holds a privilege on.
  assert.deepEqual(
    await w.rows("SELECT TABLE_SCHEMA, TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA IN ('app', 'chopmark') ORDER BY 1, 2"),
    [['app', 'chosen_child'], ['app', 'parent'], ['chopmark', 'applied']],
  );
  assert.equal(await root.value('SELECT @@restrict_fk_on_non_standard_key'), '1');
});

test('FACT-02 (MY-VIS-03, plan 6.3 decision 1): a trigger is visible only to an account with TRIGGER on its table, with its definer', async () => {
  await root.exec('CREATE TRIGGER app.parent_bu BEFORE UPDATE ON app.parent FOR EACH ROW SET NEW.v = NEW.v');
  try {
    assert.deepEqual(
      await (await as('w')).rows("SELECT TRIGGER_NAME, EVENT_MANIPULATION, ACTION_TIMING, ACTION_ORIENTATION, DEFINER FROM information_schema.TRIGGERS WHERE EVENT_OBJECT_SCHEMA = 'app'"),
      [['parent_bu', 'UPDATE', 'BEFORE', 'ROW', 'root@localhost']],
    );
    assert.deepEqual(await (await as('r')).rows("SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE EVENT_OBJECT_SCHEMA = 'app'"), []);
  } finally {
    await root.exec('DROP TRIGGER app.parent_bu');
  }
});

test('FACT-03 (MY-REC-03, plan 6.2 row 30): a FOR SHARE read of a marker another transaction inserted and has not committed waits for it; a plain read does not', async () => {
  const applying = await as('w');
  const recovering = await as('w');
  await applying.exec("SET SESSION innodb_lock_wait_timeout = 1; SET TRANSACTION ISOLATION LEVEL READ COMMITTED; START TRANSACTION; INSERT INTO chopmark.applied VALUES ('c1', REPEAT('a', 64), 'x', UTC_TIMESTAMP(6))");
  await recovering.exec('SET SESSION innodb_lock_wait_timeout = 1; SET TRANSACTION ISOLATION LEVEL READ COMMITTED; START TRANSACTION');
  const started = Date.now();
  assert.equal(await errno(recovering.rows("SELECT digest FROM chopmark.applied WHERE change_id = 'c1' FOR SHARE")), 1205, 'lock wait timeout, never "no row"');
  assert.ok(Date.now() - started >= 900, `waited ${Date.now() - started} ms`);
  assert.deepEqual(await recovering.rows("SELECT digest FROM chopmark.applied WHERE change_id = 'c1'"), [], 'a plain read sees no row at once');
  await recovering.exec('ROLLBACK; START TRANSACTION');
  assert.equal(await errno(recovering.exec("INSERT INTO chopmark.applied VALUES ('c1', REPEAT('b', 64), 'y', UTC_TIMESTAMP(6))")), 1205, 'a second apply waits on the same key');
  await recovering.exec('ROLLBACK');
  await applying.exec('COMMIT');
  await recovering.exec('START TRANSACTION');
  assert.deepEqual(await recovering.rows("SELECT digest FROM chopmark.applied WHERE change_id = 'c1' FOR SHARE"), [['a'.repeat(64)]]);
  await recovering.exec('ROLLBACK');
  // Rolled back instead: no row, and no wait.
  await applying.exec("START TRANSACTION; INSERT INTO chopmark.applied VALUES ('c2', REPEAT('a', 64), 'x', UTC_TIMESTAMP(6)); ROLLBACK");
  await recovering.exec('START TRANSACTION');
  assert.deepEqual(await recovering.rows("SELECT digest FROM chopmark.applied WHERE change_id = 'c2' FOR SHARE"), []);
  await recovering.exec('ROLLBACK');
  await root.exec('DELETE FROM chopmark.applied');
});

test('FACT-04 (MY-READ-05, plan 6.6): a READ ONLY transaction may take shared row locks with SELECT alone, also inside a derived table, and they block a writer\'s FOR UPDATE; FOR UPDATE needs more than SELECT', async () => {
  const r = await as('r');
  const w = await as('w');
  for (const read of [
    'SELECT * FROM app.parent WHERE id = 1 FOR SHARE',
    'SELECT * FROM app.parent WHERE id = 1 LOCK IN SHARE MODE',
    'SELECT * FROM (SELECT * FROM app.parent WHERE id = 1 FOR SHARE) AS chopmark_read',
    'SELECT * FROM (SELECT * FROM app.parent WHERE id = 1 /*!80000 FOR SHARE */) AS chopmark_read',
    'SELECT * FROM (SELECT * FROM app.parent WHERE id = 1 FOR/**/SHARE) AS chopmark_read',
  ]) {
    await r.exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ; START TRANSACTION READ ONLY');
    assert.deepEqual(await r.rows(read), [['1', 'a', 'x']], read);
    assert.deepEqual(
      (await dataLocks(root, 'r')).map((l) => [l.table, l.type, l.mode, l.data]),
      [['app.parent', 'RECORD', 'S,REC_NOT_GAP', '1'], ['app.parent', 'TABLE', 'IS', null]],
      read,
    );
    await w.exec('SET SESSION innodb_lock_wait_timeout = 1; START TRANSACTION');
    assert.equal(await errno(w.rows('SELECT * FROM app.parent WHERE id = 1 FOR UPDATE')), 1205, read);
    await w.exec('ROLLBACK');
    await r.exec('ROLLBACK');
  }
  await r.exec('START TRANSACTION READ ONLY');
  assert.equal(await errno(r.rows('SELECT * FROM app.parent WHERE id = 2 FOR UPDATE')), 1142);
  await r.exec('ROLLBACK');
});

test('FACT-05 (MY-AUTO-02, -03, -04, plan 6.2 row 16): an explicit value for an ON UPDATE CURRENT_TIMESTAMP column is stored as given; a same-value update leaves it; a bare first TIMESTAMP gets the behaviour when explicit_defaults_for_timestamp is OFF', async () => {
  await root.exec(`CREATE TABLE app.au (id INT PRIMARY KEY, v VARCHAR(10), updated_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6), dt DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6));
    INSERT INTO app.au VALUES (1, 'a', '2020-01-01 00:00:00.000000', '2020-01-01 00:00:00.000000'), (2, 'b', '2020-01-01 00:00:00.000000', '2020-01-01 00:00:00.000000')`);
  await root.exec("UPDATE app.au SET v = 'changed', updated_at = '2021-02-03 04:05:06.123456', dt = '2021-02-03 04:05:06.123456' WHERE id = 1");
  await root.exec("UPDATE app.au SET v = 'changed' WHERE id = 1");
  await root.exec("UPDATE app.au SET v = 'other' WHERE id = 2");
  const rows = await root.rows('SELECT id, v, updated_at, dt FROM app.au ORDER BY id');
  assert.deepEqual(rows[0], ['1', 'changed', '2021-02-03 04:05:06.123456', '2021-02-03 04:05:06.123456']);
  assert.notEqual(rows[1]![2], '2020-01-01 00:00:00.000000', 'an update of another column sets it');
  assert.equal(rows[1]![2], rows[1]![3]);
  assert.deepEqual(
    await root.rows("SELECT COLUMN_NAME, COLUMN_DEFAULT, EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'app' AND TABLE_NAME = 'au' AND COLUMN_NAME IN ('updated_at', 'dt') ORDER BY ORDINAL_POSITION"),
    [['updated_at', 'CURRENT_TIMESTAMP(6)', 'DEFAULT_GENERATED on update CURRENT_TIMESTAMP(6)'], ['dt', 'CURRENT_TIMESTAMP(6)', 'DEFAULT_GENERATED on update CURRENT_TIMESTAMP(6)']],
  );
  const lax = await mysql.root();
  open.push(lax);
  await lax.exec("SET SESSION explicit_defaults_for_timestamp = OFF, sql_mode = ''; CREATE TABLE app.au4 (id INT PRIMARY KEY, ts TIMESTAMP, v VARCHAR(10))");
  assert.deepEqual(
    await root.rows("SELECT COLUMN_DEFAULT, EXTRA, IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'app' AND TABLE_NAME = 'au4' AND COLUMN_NAME = 'ts'"),
    [['CURRENT_TIMESTAMP', 'DEFAULT_GENERATED on update CURRENT_TIMESTAMP', 'NO']],
  );
});

test('FACT-06 (MY-V-02, plan 6.2 row 2): CONVERT(X\'<hex>\' USING utf8mb4) stores what a quoted literal stores, with the same warnings or the same error, for every validated type and a list of hard texts', async () => {
  const s = await mysql.root();
  open.push(s);
  await s.exec(STRICT + ", time_zone = '+00:00', collation_connection = utf8mb4_0900_bin");
  const types: Record<string, string> = {
    ti: 'TINYINT', tiu: 'TINYINT UNSIGNED', si: 'SMALLINT', mi: 'MEDIUMINT', i: 'INT', iu: 'INT UNSIGNED', bi: 'BIGINT', biu: 'BIGINT UNSIGNED',
    d: 'DECIMAL(10,2)', d65: 'DECIMAL(65,30)', ch: 'CHAR(5)', vc: 'VARCHAR(20)', tt: 'TINYTEXT', tx: 'TEXT', mt: 'MEDIUMTEXT', lt: 'LONGTEXT',
    vci: 'VARCHAR(20) COLLATE utf8mb4_0900_ai_ci', dt: 'DATE', tm: 'TIME(6)', dtm: 'DATETIME(6)', ts: 'TIMESTAMP(6) NULL', en: "ENUM('a','b','0','1','NULL','')", js: 'JSON',
  };
  const texts = ['0', '-0', '1e3', '0x41', "'", '\\', 'NULL', '', ' 1', '1 ', '+1', '1.5', '1.005', '-1', '00012', '.5', '1,000', '255', '256', '18446744073709551615', '9223372036854775808',
    '2024-02-29', '2024-02-30', '20240229', '12:34:56', '-838:59:59', '838:59:59.9999999', '2024-02-29 12:34:56.1234567', '2024-02-29T12:34:56', '2038-01-19 03:14:08', '0000-00-00',
    'a', 'b', 'A', '{"a":1}', '"x"', '[1, 2]', 'true', 'null', '1e400', 'é', '😀', 'a\u0000b', '  x  '];
  const columns = Object.entries(types).map(([n, t]) => `\`${n}\` ${t}`).join(', ');
  await s.exec(`CREATE TABLE app.v2a (id INT PRIMARY KEY, ${columns}); CREATE TABLE app.v2b (id INT PRIMARY KEY, ${columns}); INSERT INTO app.v2a (id) VALUES (1); INSERT INTO app.v2b (id) VALUES (1)`);
  const outcome = async (sql: string, table: string, column: string): Promise<string> => {
    try {
      await s.exec(sql);
    } catch (error) {
      return `error ${(error as { errno: number }).errno}`;
    }
    const warnings = (await s.warnings()).map((w) => w[1]).join(',');
    return `${JSON.stringify(await s.value(`SELECT \`${column}\` FROM app.${table} WHERE id = 1`))} warnings [${warnings}]`;
  };
  let compared = 0;
  const differing: string[] = [];
  for (const column of Object.keys(types)) {
    const collate = ['ch', 'vc', 'tt', 'tx', 'mt', 'lt', 'vci', 'en'].includes(column) ? ' COLLATE utf8mb4_0900_ai_ci' : '';
    for (const text of texts) {
      await s.exec(`UPDATE app.v2a SET \`${column}\` = NULL WHERE id = 1; UPDATE app.v2b SET \`${column}\` = NULL WHERE id = 1`);
      const hex = Buffer.from(text, 'utf8').toString('hex');
      const a = await outcome(`UPDATE app.v2a SET \`${column}\` = CONVERT(X'${hex}' USING utf8mb4)${collate} WHERE id = 1`, 'v2a', column);
      const b = await outcome(`UPDATE app.v2b SET \`${column}\` = ${literal(text)} WHERE id = 1`, 'v2b', column);
      compared++;
      if (a !== b) differing.push(`${types[column]} ${JSON.stringify(text)}: CONVERT gives ${a}, the literal ${b}`);
    }
  }
  assert.equal(compared, Object.keys(types).length * texts.length);
  assert.equal(compared, 1012);
  assert.deepEqual(differing, []);
  // The introducer form would not do: in a numeric context a bare hex literal is a number.
  assert.deepEqual(await s.rows("SELECT CONVERT(X'31' USING utf8mb4) + 0, _utf8mb4 X'31' + 0, X'31' + 0"), [['1', '1', '49']]);
});

test('FACT-07 (MY-LOCK-01, MY-S-05, MY-LOCK-06, plan 6.2 rows 28 and 40): SELECT 1 FROM t WHERE FALSE takes the table\'s metadata lock for the transaction; ALTER TABLE and CREATE TRIGGER wait; readers queue behind a waiting ALTER', async () => {
  const w = await as('w');
  await w.exec('START TRANSACTION');
  await w.rows('SELECT 1 FROM app.parent WHERE FALSE');
  assert.deepEqual(
    (await metadataLocks(root, 'app.parent')).map((l) => [l.type, l.duration, l.status, l.user]),
    [['SHARED_READ', 'TRANSACTION', 'GRANTED', 'w']],
  );
  const ddl = await mysql.root();
  open.push(ddl);
  await ddl.exec('SET SESSION lock_wait_timeout = 1');
  assert.equal(await errno(ddl.exec('CREATE TRIGGER app.late_bu BEFORE UPDATE ON app.parent FOR EACH ROW SET NEW.v = NEW.v')), 1205);
  assert.equal(await errno(ddl.exec('ALTER TABLE app.parent ADD COLUMN late INT')), 1205);
  await ddl.exec('SET SESSION lock_wait_timeout = 5');
  const alter = ddl.exec('ALTER TABLE app.parent ADD COLUMN late2 INT');
  const reader = await mysql.root();
  open.push(reader);
  await reader.exec('SET SESSION lock_wait_timeout = 1');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await errno(reader.rows('SELECT * FROM app.parent')), 1205, 'an application read waits behind the waiting ALTER');
  await w.exec('ROLLBACK');
  await alter;
  assert.equal(await root.value("SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'app' AND TABLE_NAME = 'parent' AND COLUMN_NAME = 'late2'"), '1');
  await root.exec('ALTER TABLE app.parent DROP COLUMN late2');
});

test('FACT-08 (MY-S-07, plan 6.2 row 11): InnoDB checks a foreign key at the statement, never at COMMIT', async () => {
  const w = await as('w');
  await w.exec('START TRANSACTION');
  assert.equal(await errno(w.exec('UPDATE app.chosen_child SET parent_id = 99 WHERE id = 1')), 1452);
  await w.exec('ROLLBACK');
});

test('FACT-09 (MY-ACC-02, plan 6.5): SHOW GRANTS lines, in the server\'s own format and order, and the identity functions an account reads about itself', async () => {
  const w = await as('w');
  assert.deepEqual(await w.rows('SHOW GRANTS'), [
    ['GRANT USAGE ON *.* TO `w`@`localhost`'],
    ['GRANT SELECT, UPDATE, TRIGGER ON `app`.`chosen_child` TO `w`@`localhost`'],
    ['GRANT SELECT, UPDATE, TRIGGER ON `app`.`parent` TO `w`@`localhost`'],
    ['GRANT SELECT, INSERT, TRIGGER ON `chopmark`.`applied` TO `w`@`localhost`'],
  ]);
  assert.deepEqual(
    await w.rows('SELECT CURRENT_USER(), USER(), CURRENT_ROLE(), @@global.mandatory_roles, @@global.activate_all_roles_on_login, @@global.partial_revokes'),
    [['w@localhost', 'w@localhost', 'NONE', '', '0', '0']],
  );
});

test('FACT-10 (MY-ACC-09, plan 6.5): a password given to CREATE USER or ALTER USER is written to no log in clear: the general log rewrites it, the binary log keeps the hash', async () => {
  const secret = 'Clear-Text-Secret-For-The-Logs-42';
  await root.exec(`CREATE USER 'pwlog'@'localhost' IDENTIFIED WITH caching_sha2_password BY '${secret}'`);
  await root.exec(`ALTER USER 'pwlog'@'localhost' IDENTIFIED BY '${secret}-2'`);
  assert.deepEqual(
    (await root.rows("SELECT CONVERT(argument USING utf8mb4) FROM mysql.general_log WHERE command_type = 'Query' ORDER BY event_time")).filter((r) => /^(CREATE|ALTER) USER 'pwlog'/.test(r[0]!)),
    [["CREATE USER 'pwlog'@'localhost' IDENTIFIED WITH 'caching_sha2_password' BY <secret>"], ["ALTER USER 'pwlog'@'localhost' IDENTIFIED BY <secret>"]],
  );
  assert.equal(readFileSync(mysql.generalLog, 'utf8').includes(secret), false);
  await root.exec('FLUSH BINARY LOGS');
  assert.equal(await root.value('SELECT @@log_bin'), '1');
  const binlogs = readdirSync(mysql.dataDir).filter((n) => /^binlog\.\d+$/.test(n));
  assert.ok(binlogs.length >= 1);
  const decoded = binlogs.map((n) => spawnSync(MYSQLBINLOG, ['--no-defaults', join(mysql.dataDir, n)], { encoding: 'latin1', maxBuffer: 64 * 1024 * 1024 }).stdout).join('\n');
  assert.equal(decoded.includes(secret), false);
  const created = decoded.split('\n').filter((l) => l.includes("USER 'pwlog'@'localhost'"));
  assert.equal(created.length, 2, created.join('\n'));
  for (const line of created) assert.match(line, /IDENTIFIED WITH 'caching_sha2_password' AS '\$A\$[0-9A-F]{3}\$/);
  for (const n of binlogs) assert.equal(readFileSync(join(mysql.dataDir, n)).includes(Buffer.from(secret)), false);
});

test('FACT-11 (MY-ACC-04, plan 6.2 row 38): an anonymous \'\'@\'localhost\' account is matched before \'name\'@\'%\' over the socket', async () => {
  await root.exec("CREATE USER 'anon_t'@'%' IDENTIFIED BY 'anon-password-0123456789'; CREATE USER ''@'localhost'");
  const login = () => mysql.connect({ user: 'anon_t', password: 'anon-password-0123456789' });
  assert.equal(await errno(login()), 1045, 'the anonymous account, which has no password, refuses this password');
  await root.exec("DROP USER ''@'localhost'; CREATE USER ''@'localhost' IDENTIFIED BY 'anon-password-0123456789'");
  const c = await login();
  open.push(c);
  assert.deepEqual(await c.rows('SELECT CURRENT_USER(), USER()'), [['@localhost', 'anon_t@localhost']]);
  await root.exec("DROP USER ''@'localhost'");
});

test('FACT-12 (MY-READ-09, plan 6.5 "what every account can reach"): an account with SELECT on one table reads global variables, its own threads and the schema list', async () => {
  const r = await as('r');
  const values = await r.objects('SELECT @@datadir AS datadir, @@hostname AS hostname, @@secure_file_priv AS files, @@server_uuid AS uuid, @@version AS version');
  assert.equal(values[0]!.datadir, mysql.dataDir + '/');
  assert.equal(values[0]!.version, '26.10.0');
  assert.ok(values[0]!.hostname!.length > 0 && values[0]!.files!.length > 0);
  assert.ok(Number(await r.value('SELECT COUNT(*) FROM performance_schema.global_variables')) > 500);
  assert.ok(Number(await r.value('SELECT COUNT(*) FROM performance_schema.session_variables')) > 500);
  assert.deepEqual(await r.rows('SELECT DISTINCT USER FROM information_schema.PROCESSLIST'), [['r']], 'its own threads only');
  assert.deepEqual(await r.rows('SELECT SCHEMA_NAME FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME'), [['app'], ['information_schema'], ['performance_schema']]);
  for (const table of ['mysql.user', 'performance_schema.events_statements_history_long', 'performance_schema.threads', 'performance_schema.data_locks']) {
    assert.equal(await errno(r.rows(`SELECT COUNT(*) FROM ${table}`)), 1142, table);
  }
});

test('FACT-13 (plan 6.7, 10.3): any account may set its own value of every session variable Chopmark fixes, so Chopmark must set and check them', async () => {
  const r = await as('r');
  await r.exec(
    "SET SESSION foreign_key_checks = 0, unique_checks = 0, sql_select_limit = 1, sql_auto_is_null = 1, timestamp = 1, explicit_defaults_for_timestamp = OFF, sql_safe_updates = 1, autocommit = 0, innodb_lock_wait_timeout = 100000, lock_wait_timeout = 31536000, div_precision_increment = 30, lc_time_names = 'de_DE', group_concat_max_len = 4, max_execution_time = 1, max_join_size = 1, sql_mode = '', time_zone = '+05:30', character_set_results = latin1, collation_connection = latin1_swedish_ci",
  );
  assert.deepEqual(
    await r.rows('SELECT @@session.foreign_key_checks, @@session.sql_select_limit, @@session.timestamp, @@session.autocommit, @@session.sql_mode, @@session.time_zone'),
    [['0', '1', '1.000000', '0', '', '+05:30']],
  );
  assert.deepEqual(
    await root.rows('SELECT @@session.session_track_schema, @@session.session_track_state_change, @@session.session_track_system_variables, @@session.session_track_gtids, @@session.session_track_transaction_info'),
    [['1', '0', 'time_zone,autocommit,character_set_client,character_set_results,character_set_connection', 'OFF', 'OFF']],
  );
});

test('FACT-14 (MY-READ-03, plan 6.6 step 3): what the derived table stops and what it does not', async () => {
  await root.exec('CREATE TABLE app.t (id INT PRIMARY KEY, v VARCHAR(10)); INSERT INTO app.t VALUES (1, \'one\'), (2, \'two\')');
  assert.equal(await errno(root.rows('SELECT * FROM (SELECT * FROM app.t INTO @x) AS chopmark_read')), 1064);
  assert.equal(await errno(root.rows('SELECT * FROM (SET @a = 1) AS chopmark_read')), 1064);
  assert.equal(await errno(root.rows('SELECT * FROM (SELECT id, app.t.* FROM app.t) AS chopmark_read')), 1060, 'two columns of one name');
  assert.deepEqual(await root.rows('SELECT * FROM (VALUES ROW(1, 2)) AS chopmark_read'), [['1', '2']]);
  assert.deepEqual(await root.rows('SELECT * FROM (TABLE app.t) AS chopmark_read'), [['1', 'one'], ['2', 'two']]);
  // A closing bracket in the agent's text ends the derived table: what follows is top level.
  assert.deepEqual(await root.rows('SELECT /*+ MAX_EXECUTION_TIME(1000) */ * FROM (SELECT 1) AS x FOR UPDATE -- ) AS chopmark_read'), [['1']]);
  // A hint inside is ignored with a warning; Chopmark's top-level hint still ends the statement.
  const started = Date.now();
  assert.equal(await errno(root.rows('SELECT /*+ MAX_EXECUTION_TIME(300) */ * FROM (SELECT /*+ MAX_EXECUTION_TIME(100000) */ SLEEP(5) AS s) AS chopmark_read')), 3024);
  assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
  assert.deepEqual((await root.warnings()).map((w) => w[1]), ['3125', '3024']);
  // GET_LOCK in a derived table: the lock outlives the statement, until the connection ends.
  const c = await mysql.root();
  assert.deepEqual(await c.rows("SELECT * FROM (SELECT GET_LOCK('fact14', 0) AS g) AS chopmark_read"), [['1']]);
  assert.equal(await root.value("SELECT IS_USED_LOCK('fact14') IS NOT NULL"), '1');
  await c.end();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(await root.value("SELECT IS_USED_LOCK('fact14') IS NULL"), '1');
});

test('FACT-15 (MY-V-03, -06, -07, plan 6.2 rows 17 to 19): collations, padding and rounding', async () => {
  await root.exec(`${STRICT};
    CREATE TABLE app.kci (k VARCHAR(10) COLLATE utf8mb4_0900_ai_ci PRIMARY KEY, v VARCHAR(10)); INSERT INTO app.kci VALUES ('ABC', '1'), ('abc ', '2');
    CREATE TABLE app.kbin (k VARCHAR(10) COLLATE utf8mb4_bin PRIMARY KEY, v VARCHAR(10)); INSERT INTO app.kbin VALUES ('abc', '1');
    CREATE TABLE app.k0900bin (k VARCHAR(10) COLLATE utf8mb4_0900_bin PRIMARY KEY, v VARCHAR(10)); INSERT INTO app.k0900bin VALUES ('abc', '1'), ('abc ', '2');
    CREATE TABLE app.dc (id INT PRIMARY KEY, p DECIMAL(10,2), c CHAR(3), vc VARCHAR(3)); INSERT INTO app.dc VALUES (1, 2.50, 'x', 'x')`);
  assert.deepEqual(await root.rows("SELECT HEX(k) FROM app.kci WHERE k = CONVERT(X'616263' USING utf8mb4) COLLATE utf8mb4_0900_ai_ci"), [['414243']], 'abc finds ABC');
  assert.deepEqual(await root.rows("SELECT HEX(k) FROM app.kbin WHERE k = CONVERT(X'61626320' USING utf8mb4) COLLATE utf8mb4_bin"), [['616263']], 'PAD SPACE: "abc " finds "abc"');
  assert.deepEqual(await root.rows("SELECT HEX(k) FROM app.k0900bin WHERE k = CONVERT(X'61626320' USING utf8mb4) COLLATE utf8mb4_0900_bin"), [['61626320']], 'NO PAD');
  const locker = await mysql.root();
  open.push(locker);
  await locker.exec("SET TRANSACTION ISOLATION LEVEL READ COMMITTED; START TRANSACTION; SELECT * FROM app.kci WHERE k = CONVERT(X'616263' USING utf8mb4) COLLATE utf8mb4_0900_ai_ci FOR UPDATE");
  assert.deepEqual(
    (await dataLocks(root, 'root')).filter((l) => l.table === 'app.kci').map((l) => [l.type, l.mode, l.data]),
    [['RECORD', 'X,REC_NOT_GAP', "'ABC'"], ['TABLE', 'IX', null]],
    'one record lock: the row found',
  );
  await locker.exec('ROLLBACK');
  await root.exec("UPDATE app.dc SET p = CONVERT(X'312e303035' USING utf8mb4) WHERE id = 1");
  assert.deepEqual(await root.warnings(), [['Note', '1265', "Data truncated for column 'p' at row 1"]]);
  await root.exec("UPDATE app.dc SET c = CONVERT(X'616220' USING utf8mb4) WHERE id = 1");
  assert.deepEqual(await root.warnings(), []);
  assert.deepEqual(await root.rows('SELECT p, c, LENGTH(c) FROM app.dc'), [['1.01', 'ab', '2']]);
  await root.exec("UPDATE app.dc SET c = CONVERT(X'612020202020' USING utf8mb4) WHERE id = 1");
  assert.deepEqual(await root.warnings(), [], 'excess trailing spaces into CHAR(3) are dropped without a word');
  assert.equal(await errno(root.exec("UPDATE app.dc SET vc = CONVERT(X'61626364' USING utf8mb4) WHERE id = 1")), 1406);
  await root.exec("UPDATE app.dc SET vc = CONVERT(X'6162202020' USING utf8mb4) WHERE id = 1");
  assert.deepEqual(await root.warnings(), [['Note', '1265', "Data truncated for column 'vc' at row 1"]]);
  assert.deepEqual(await root.rows("SELECT CONCAT('[', vc, ']') FROM app.dc"), [['[ab ]']]);
});

test('FACT-16 (MY-V-08, -10, plan 6.2 rows 20, 22, 23): zero dates stay readable and are kept by an update of another column; JSON normalises; FLOAT and DOUBLE text', async () => {
  const lax = await mysql.root();
  open.push(lax);
  await lax.exec("SET SESSION sql_mode = ''; CREATE TABLE app.zd (id INT PRIMARY KEY, d DATE, dt DATETIME, v VARCHAR(10)); INSERT INTO app.zd VALUES (1, '0000-00-00', '0000-00-00 00:00:00', 'a'), (2, '2024-00-10', '2024-02-00 00:00:00', 'b')");
  await root.exec(STRICT);
  await root.exec("UPDATE app.zd SET v = 'z' WHERE id IN (1, 2)");
  assert.deepEqual(await root.rows('SELECT * FROM app.zd ORDER BY id'), [['1', '0000-00-00', '0000-00-00 00:00:00', 'z'], ['2', '2024-00-10', '2024-02-00 00:00:00', 'z']]);
  assert.equal(await errno(root.exec("INSERT INTO app.zd VALUES (3, CONVERT(X'303030302d30302d3030' USING utf8mb4), NULL, 'c')")), 1292);
  await root.exec(`CREATE TABLE app.js (id INT PRIMARY KEY, j JSON); INSERT INTO app.js VALUES (1, CONVERT(X'${Buffer.from('{"b":1,"a":2,  "a": 3}').toString('hex')}' USING utf8mb4)), (2, CONVERT(X'${Buffer.from('{"big": 9007199254740993, "f": 1.10, "e": 1e3, "u": "\\u00e9"}').toString('hex')}' USING utf8mb4))`);
  assert.deepEqual(await root.rows('SELECT j FROM app.js ORDER BY id'), [['{"a": 3, "b": 1}'], ['{"e": 1000.0, "f": 1.1, "u": "é", "big": 9007199254740993}']]);
  await root.exec(`UPDATE app.js SET j = CONVERT(X'${Buffer.from('{"a": 3, "b": 1}').toString('hex')}' USING utf8mb4) WHERE id = 1`);
  assert.equal(await root.value('SELECT j FROM app.js WHERE id = 1'), '{"a": 3, "b": 1}', 'normalised text written again stays the same');
  assert.deepEqual(await root.rows('SELECT CAST(0.1 AS FLOAT), CAST(0.1 AS DOUBLE), 1e-300, CAST(3.4e38 AS FLOAT), -0.0e0'), [['0.1', '0.1', '1e-300', '3.4e38', '-0']]);
});

test('FACT-17 (plan 6.2 rows 29, 32, 33): START TRANSACTION commits an open transaction; read_only stops the writer; innodb_flush_log_at_trx_commit is 1 and may be set to 2', async () => {
  await root.exec('CREATE TABLE app.ic (id INT PRIMARY KEY); GRANT INSERT, DELETE ON app.ic TO w@localhost');
  const w = await as('w');
  await w.exec('START TRANSACTION; INSERT INTO app.ic VALUES (1); START TRANSACTION; ROLLBACK');
  assert.deepEqual(await root.rows('SELECT id FROM app.ic'), [['1']], 'the second START TRANSACTION committed the first');
  await root.exec('SET GLOBAL read_only = 1');
  try {
    await w.exec('START TRANSACTION');
    assert.equal(await errno(w.exec("UPDATE app.parent SET v = 'ro' WHERE id = 1")), 1290);
    assert.equal(await errno(w.rows('SELECT * FROM app.parent WHERE id = 1 FOR UPDATE')), 1290);
    await w.exec('ROLLBACK');
  } finally {
    await root.exec('SET GLOBAL read_only = 0');
  }
  assert.equal(await root.value('SELECT @@global.innodb_flush_log_at_trx_commit'), '1');
  await root.exec('SET GLOBAL innodb_flush_log_at_trx_commit = 2');
  assert.equal(await root.value('SELECT @@global.innodb_flush_log_at_trx_commit'), '2');
  await root.exec('SET GLOBAL innodb_flush_log_at_trx_commit = 1');
});

test('FACT-18 (plan 6.4, cancel): an account may KILL QUERY its own threads from another connection with no privilege, and no other account\'s', async () => {
  const one = await as('r');
  const two = await as('r');
  const sleeping = one.rows('SELECT SLEEP(10)');
  await new Promise((r) => setTimeout(r, 300));
  const started = Date.now();
  await two.exec(`KILL QUERY ${one.id}`);
  assert.deepEqual(await sleeping, [['1']], 'SLEEP returns 1 when it is killed');
  assert.ok(Date.now() - started < 3000);
  assert.equal(await errno(two.exec(`KILL QUERY ${root.id}`)), 1095);
});

test('FACT-19 (MY-S-11, plan 6.2 row 15): AUTO_INCREMENT numbers taken by a rolled-back insert are lost; LAST_INSERT_ID() of a multi-row insert is its first number', async () => {
  assert.equal(await root.value('SELECT @@innodb_autoinc_lock_mode'), '2');
  await root.exec("CREATE TABLE app.ai (id INT AUTO_INCREMENT PRIMARY KEY, v VARCHAR(10)); INSERT INTO app.ai (v) VALUES ('a'); START TRANSACTION; INSERT INTO app.ai (v) VALUES ('b'), ('c'); ROLLBACK; INSERT INTO app.ai (v) VALUES ('d')");
  assert.deepEqual(await root.rows('SELECT id, v FROM app.ai ORDER BY id'), [['1', 'a'], ['4', 'd']]);
  await root.exec("START TRANSACTION; INSERT INTO app.ai (v) VALUES ('e'), ('f')");
  assert.equal(await root.value('SELECT LAST_INSERT_ID()'), '5');
  await root.exec('ROLLBACK');
  // Ruling R9 of the owner's decisions (21 December 2026): the server's lower_case_table_names, read
  // from the server, and what each value means for two names that differ only by capitals. macOS's
  // file system does not tell capitals apart, and MySQL there compares names in lower case (2);
  // Linux's does, and MySQL keeps names as written (0). Before R9 this case asserted 2 only.
  const lower = await root.value('SELECT @@lower_case_table_names');
  assert.ok(lower === '0' || lower === '2', `lower_case_table_names is ${lower}: neither 0 (names kept as written) nor 2 (names compared in lower case), the two values the suite is written for`);
  await root.exec('CREATE TABLE app.CaseFact (id INT PRIMARY KEY) ENGINE=InnoDB');
  try {
    if (lower === '2') {
      assert.equal(await root.value('SELECT COUNT(*) FROM app.casefact'), '0', 'with 2, a name in other capitals is the same table');
      assert.equal(await errno(root.exec('CREATE TABLE app.casefact (id INT PRIMARY KEY) ENGINE=InnoDB')), 1050, 'with 2, a second table whose name differs only by capitals cannot be made');
    } else {
      // MySQL refuses 0 on a file system that does not tell capitals apart: this one does.
      const probe = join(mysql.dir, 'CaseProbe');
      writeFileSync(probe, '');
      try {
        assert.equal(existsSync(join(mysql.dir, 'caseprobe')), false, 'with 0, the data directory\'s file system tells capitals apart');
      } finally {
        rmSync(probe, { force: true });
      }
      assert.equal(await errno(root.rows('SELECT COUNT(*) FROM app.casefact')), 1146, 'with 0, a name in other capitals is no table');
      await root.exec('CREATE TABLE app.casefact (id INT PRIMARY KEY, other INT) ENGINE=InnoDB');
      assert.deepEqual(
        await root.rows("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'app' AND TABLE_NAME IN ('CaseFact', 'casefact') ORDER BY BINARY TABLE_NAME"),
        [['CaseFact'], ['casefact']],
        'with 0, two tables whose names differ only by capitals are two tables',
      );
    }
  } finally {
    await root.exec('DROP TABLE IF EXISTS app.CaseFact');
    if (lower === '0') await root.exec('DROP TABLE IF EXISTS app.casefact');
  }
});

test('FACT-20 (MY-V-12, MY-S-14, MY-S-01, MY-S-02, plan 6.2 rows 5 and 25): invisible columns, generated invisible keys, CHECK constraints, storage engines, partitioning', async () => {
  await root.exec(`CREATE TABLE app.inv (id INT PRIMARY KEY, v VARCHAR(10), secret VARCHAR(10) INVISIBLE); INSERT INTO app.inv (id, v, secret) VALUES (1, 'a', 's');
    SET SESSION sql_generate_invisible_primary_key = ON; CREATE TABLE app.gipk (v VARCHAR(10)); INSERT INTO app.gipk (v) VALUES ('a'), ('b'); SET SESSION sql_generate_invisible_primary_key = OFF;
    CREATE TABLE app.chk (id INT PRIMARY KEY, n INT, m INT, CONSTRAINT n_pos CHECK (n > 0), CONSTRAINT m_pos CHECK (m > 0) NOT ENFORCED); INSERT INTO app.chk VALUES (1, 1, 1);
    CREATE TABLE app.part (id INT PRIMARY KEY, v INT) PARTITION BY HASH (id) PARTITIONS 2`);
  assert.deepEqual(await root.rows('SELECT * FROM app.inv'), [['1', 'a']], 'SELECT * leaves the invisible column out');
  assert.deepEqual(await root.rows("SELECT COLUMN_NAME, EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'app' AND TABLE_NAME = 'inv' ORDER BY ORDINAL_POSITION"), [['id', ''], ['v', ''], ['secret', 'INVISIBLE']]);
  assert.deepEqual(
    await root.rows("SELECT COLUMN_NAME, COLUMN_TYPE, COLUMN_KEY, EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'app' AND TABLE_NAME = 'gipk' ORDER BY ORDINAL_POSITION"),
    [['my_row_id', 'bigint unsigned', 'PRI', 'auto_increment INVISIBLE'], ['v', 'varchar(10)', '', '']],
  );
  assert.equal(await errno(root.exec('UPDATE app.chk SET n = -1 WHERE id = 1')), 3819);
  await root.exec('UPDATE app.chk SET m = -1 WHERE id = 1');
  assert.equal(await root.value('SELECT m FROM app.chk WHERE id = 1'), '-1', 'a NOT ENFORCED check has no effect');
  assert.deepEqual(await root.rows("SELECT TABLE_NAME, ENGINE, CREATE_OPTIONS FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'app' AND TABLE_NAME IN ('part', 'parent') ORDER BY TABLE_NAME"), [['parent', 'InnoDB', ''], ['part', 'InnoDB', 'partitioned']]);
  assert.deepEqual(
    await root.rows("SELECT ENGINE, SUPPORT, TRANSACTIONS FROM information_schema.ENGINES WHERE ENGINE IN ('InnoDB', 'MyISAM', 'MEMORY', 'ARCHIVE') ORDER BY ENGINE"),
    [['ARCHIVE', 'YES', 'NO'], ['InnoDB', 'DEFAULT', 'YES'], ['MEMORY', 'YES', 'NO'], ['MyISAM', 'YES', 'NO']],
  );
});

test('FACT-21 (MY-LOCK-01, plan 6.2 row 28, dispute D6): with the plan\'s touch (SHARED_READ), the transaction\'s own later write deadlocks against an ALTER waiting for it; a touch FOR UPDATE takes SHARED_WRITE, and the ALTER waits for the transaction; an account without UPDATE cannot take it', async () => {
  await root.exec("CREATE TABLE app.d6 (id INT PRIMARY KEY, v VARCHAR(10)); INSERT INTO app.d6 VALUES (1, 'a'); GRANT SELECT, UPDATE, INSERT ON app.d6 TO 'w'@'localhost'; CREATE USER 'ins'@'localhost' IDENTIFIED BY 'ins-password-0123456789'; GRANT SELECT, INSERT ON app.d6 TO 'ins'@'localhost'");
  const round = async (touch: string, write: string): Promise<{ held: string[]; write: number; alter: number; column: string }> => {
    const w = await as('w');
    const ddl = await mysql.root();
    open.push(ddl);
    await w.exec('SET SESSION lock_wait_timeout = 10, innodb_lock_wait_timeout = 10; SET TRANSACTION ISOLATION LEVEL READ COMMITTED; START TRANSACTION');
    await w.rows(touch);
    const held = (await metadataLocks(root, 'app.d6')).map((l) => `${l.type} ${l.status}`);
    await ddl.exec('SET SESSION lock_wait_timeout = 10');
    const alter = errno(ddl.exec('ALTER TABLE app.d6 ADD COLUMN x INT'));
    await new Promise((r) => setTimeout(r, 400));
    const written = await errno(write.startsWith('SELECT') ? w.rows(write) : w.exec(write));
    await w.exec('COMMIT');
    const altered = await alter;
    const column = (await root.value("SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'app' AND TABLE_NAME = 'd6' AND COLUMN_NAME = 'x'"))!;
    if (column === '1') await root.exec('ALTER TABLE app.d6 DROP COLUMN x');
    await root.exec("DELETE FROM app.d6 WHERE id <> 1; UPDATE app.d6 SET v = 'a' WHERE id = 1");
    return { held, write: written, alter: altered, column };
  };
  assert.deepEqual(await round('SELECT 1 FROM app.d6 WHERE FALSE', 'SELECT * FROM app.d6 WHERE id = 1 FOR UPDATE'), { held: ['SHARED_READ GRANTED'], write: 1213, alter: 0, column: '1' });
  assert.deepEqual(await round('SELECT 1 FROM app.d6 WHERE FALSE', "INSERT INTO app.d6 VALUES (9, 'x')"), { held: ['SHARED_READ GRANTED'], write: 1213, alter: 0, column: '1' });
  assert.deepEqual(await round('SELECT 1 FROM app.d6 WHERE FALSE FOR UPDATE', "UPDATE app.d6 SET v = 'z' WHERE id = 1"), { held: ['SHARED_WRITE GRANTED'], write: 0, alter: 0, column: '1' });
  assert.deepEqual(await round('SELECT 1 FROM app.d6 WHERE FALSE FOR UPDATE', "INSERT INTO app.d6 VALUES (9, 'x')"), { held: ['SHARED_WRITE GRANTED'], write: 0, alter: 0, column: '1' });
  const ins = await mysql.connect({ user: 'ins', password: 'ins-password-0123456789', multipleStatements: true });
  open.push(ins);
  await ins.exec('START TRANSACTION');
  assert.equal(await errno(ins.rows('SELECT 1 FROM app.d6 WHERE FALSE FOR UPDATE')), 1142, 'FOR UPDATE needs UPDATE');
  await ins.exec('ROLLBACK');
});

test('FACT-22 (MY-READ-06, MY-READ-07, dispute D13): a statement ended by MAX_EXECUTION_TIME (3024) or KILL QUERY (1317) is not kept in the long statement history; one that ends with another error is', async () => {
  const runner = await mysql.root();
  const killer = await mysql.root();
  open.push(runner, killer);
  const mark = await historyMark(root);
  const slow = (marker: string, ms: number) => `SELECT /*+ MAX_EXECUTION_TIME(${ms}) */ COUNT(*) AS ${marker} FROM information_schema.COLUMNS x, information_schema.COLUMNS y, information_schema.COLUMNS z`;
  assert.equal(await errno(runner.rows(slow('f22_timed_out', 300))), 3024);
  const killed = errno(runner.rows(slow('f22_killed', 60_000)));
  await new Promise((r) => setTimeout(r, 300));
  await killer.exec(`KILL QUERY ${runner.id}`);
  assert.equal(await killed, 1317);
  assert.equal(await errno(runner.rows('SELECT * FROM f22_no_such_db.t AS f22_error')), 1049);
  assert.deepEqual(await runner.rows('SELECT 1 AS f22_done'), [['1']]);
  const kept = (await statementsSince(root, mark, [root, killer])).filter((st) => /f22_/.test(st.sql ?? '')).map((st) => [/f22_\w+/.exec(st.sql!)![0], st.errno]);
  assert.deepEqual(kept, [['f22_no_such_db', '1049'], ['f22_done', '0']]);
});
