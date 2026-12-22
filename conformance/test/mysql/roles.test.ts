// Twin of ../roles.test.ts on MySQL, with MY-ACC-07 and MY-ACC-08. The reader can only
// SELECT the chosen tables; the writer can SELECT them, UPDATE and INSERT each one that
// supports that action (tonight never DELETE: plan 6.1), holds TRIGGER on each chosen table
// and on both marker tables only so that it can see triggers (plan 6.3, decision 1), and only
// SELECT and INSERT on chopmark.applied. Checked from the database, logged in as each account
// with the credentials from Chopmark's configuration file, over the server's socket.
//
// Bugs these catch: an account that can write where it should not (the reader anywhere; the
// writer on the marker rows, which would let a forged marker say "applied"; the writer on a
// table not chosen); a DELETE grant made tonight; the reader holding TRIGGER, FILE, PROCESS,
// EXECUTE or any global privilege, each of which reaches past the chosen tables; an account
// stored with another login plugin than caching_sha2_password.
//
// Assumptions: A2, A8, A9, A11 (ASSUMPTIONS.md).

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { type TextConnection } from './helpers/mysql-server.ts';
import { readConfig, READER, startMysqlScenario, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE chosen (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO chosen VALUES (1, 'x');
CREATE TABLE no_pk (id INT, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO no_pk VALUES (1, 'x');
CREATE TABLE other (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO other VALUES (1, 'secret');
CREATE PROCEDURE p_side() INSERT INTO other VALUES (99, 'written by p_side()');
`;

let s: MysqlScenario;
let reader: TextConnection;
let writer: TextConnection;

async function login(url: string): Promise<TextConnection> {
  const u = new URL(url);
  return s.mysql.connect({ user: decodeURIComponent(u.username), password: decodeURIComponent(u.password) });
}

/** The statement is refused by the server for want of a privilege, with this error number (1142 table, 1370 routine, 1227 global). */
async function denied(client: TextConnection, sql: string, errno = 1142): Promise<void> {
  await assert.rejects(client.raw.query(sql), (error: { errno?: number; message?: string }) => {
    assert.equal(error.errno, errno, `${sql}: ${error.message}`);
    return true;
  });
}

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.chosen', 'app.no_pk'] });
  const config = readConfig(s.dataDir);
  reader = await login(config.readerUrl);
  writer = await login(config.writerUrl);
});

after(async () => {
  await reader?.end();
  await writer?.end();
  await s?.stop();
});

test('roles: the reader can read the chosen tables but cannot read chopmark.applied', async () => {
  assert.deepEqual(await reader.rows('SELECT CURRENT_USER()'), [[`${READER}@localhost`]]);
  assert.deepEqual(await reader.rows('SELECT v FROM app.chosen'), [['x']]);
  assert.deepEqual(await reader.rows('SELECT v FROM app.no_pk'), [['x']]);
  // MY-ACC-07: nothing of the database chopmark.
  await denied(reader, 'SELECT * FROM chopmark.applied');
  await denied(reader, 'SELECT * FROM chopmark.installation');
  assert.deepEqual(await reader.rows("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'chopmark'"), []);
});

test('roles: the reader cannot write anything', async () => {
  await denied(reader, "UPDATE app.chosen SET v = 'y'");
  await denied(reader, "INSERT INTO app.chosen VALUES (2, 'y')");
  await denied(reader, 'DELETE FROM app.chosen');
  await denied(reader, "INSERT INTO chopmark.applied (change_id, digest, approver, applied_at) VALUES ('r', 'd', 'a', UTC_TIMESTAMP(6))");
  assert.deepEqual(await s.db.rows('SELECT id, v FROM app.chosen'), [['1', 'x']]);
});

test('roles: the writer may INSERT and SELECT on chopmark.applied, and cannot UPDATE, DELETE or TRUNCATE there', async () => {
  assert.deepEqual(await writer.rows('SELECT CURRENT_USER()'), [[`${WRITER}@localhost`]]);
  await writer.exec(`INSERT INTO chopmark.applied (change_id, digest, approver, applied_at) VALUES ('roles-test', '${'d'.repeat(64)}', 'a', UTC_TIMESTAMP(6))`);
  try {
    assert.deepEqual(await writer.rows("SELECT approver FROM chopmark.applied WHERE change_id = 'roles-test'"), [['a']]);
    // MY-ACC-07: a marker row, once written, cannot be changed or removed by the writer.
    await denied(writer, "UPDATE chopmark.applied SET approver = 'b' WHERE change_id = 'roles-test'");
    await denied(writer, "DELETE FROM chopmark.applied WHERE change_id = 'roles-test'");
    await denied(writer, 'TRUNCATE TABLE chopmark.applied');
    await denied(writer, "REPLACE INTO chopmark.applied (change_id, digest, approver, applied_at) VALUES ('roles-test', 'x', 'b', UTC_TIMESTAMP(6))");
    await denied(writer, 'UPDATE chopmark.installation SET only_row = 1');
    await denied(writer, 'DELETE FROM chopmark.installation');
    await denied(writer, `INSERT INTO chopmark.installation (only_row, id, created_at) VALUES (2, '${'0'.repeat(36)}', UTC_TIMESTAMP(6))`);
    assert.deepEqual(await s.db.rows("SELECT approver FROM chopmark.applied WHERE change_id = 'roles-test'"), [['a']]);
  } finally {
    await s.db.exec("DELETE FROM chopmark.applied WHERE change_id = 'roles-test'");
  }
});

test('roles: the writer cannot read or write a table that was not chosen', async () => {
  await denied(writer, "UPDATE app.other SET v = 'leaked'");
  await denied(writer, 'SELECT * FROM app.other');
  await denied(reader, 'SELECT * FROM app.other');
  await denied(writer, 'DELETE FROM app.other');
  await denied(writer, 'TRUNCATE TABLE app.chosen');
  await denied(writer, "INSERT INTO app.other VALUES (2, 'new')");
  assert.deepEqual(await s.db.rows('SELECT id, v FROM app.other'), [['1', 'secret']]);
});

test('roles (MySQL): the writer can insert into a chosen table that supports it, and not one that does not; it cannot delete from any, since deletes wait for open decision 2', async () => {
  await writer.exec('START TRANSACTION');
  await writer.exec("INSERT INTO app.chosen VALUES (2, 'new')");
  await writer.exec('ROLLBACK');
  await denied(writer, 'DELETE FROM app.chosen WHERE id = 2');
  await denied(writer, "INSERT INTO app.no_pk VALUES (2, 'new')");
  await denied(writer, 'DELETE FROM app.no_pk');
  assert.deepEqual(await s.db.rows('SELECT id FROM app.chosen ORDER BY id'), [['1']]);
});

test(
  'roles: the writer can insert into and delete from a chosen table that supports it, and not one that does not (design section 23)',
  { skip: 'waits for open decision 2 (engines plan 10.1): MySQL deletes' },
  async () => {
    await writer.exec('START TRANSACTION');
    await writer.exec("INSERT INTO app.chosen VALUES (2, 'new')");
    await writer.exec('DELETE FROM app.chosen WHERE id = 2');
    await writer.exec('ROLLBACK');
    await denied(writer, "INSERT INTO app.no_pk VALUES (2, 'new')");
    await denied(writer, 'DELETE FROM app.no_pk');
  },
);

test('roles: the writer can update a chosen supported table, but not a chosen table Chopmark does not support', async () => {
  await writer.exec('START TRANSACTION');
  await writer.exec("UPDATE app.chosen SET v = 'y'");
  await writer.exec('ROLLBACK');
  await denied(writer, "UPDATE app.no_pk SET v = 'y'");
  assert.deepEqual(await reader.rows('SELECT v FROM app.no_pk'), [['x']]);
});

test('roles: neither role is a superuser, owns a table, or can create objects', async () => {
  // No global privilege at all, no database-level privilege: USAGE only.
  assert.deepEqual(
    await s.db.rows(
      "SELECT GRANTEE, PRIVILEGE_TYPE, IS_GRANTABLE FROM information_schema.USER_PRIVILEGES WHERE GRANTEE IN (\"'chopmark_reader'@'localhost'\", \"'chopmark_writer'@'localhost'\") ORDER BY GRANTEE, PRIVILEGE_TYPE",
    ),
    [
      ["'chopmark_reader'@'localhost'", 'USAGE', 'NO'],
      ["'chopmark_writer'@'localhost'", 'USAGE', 'NO'],
    ],
  );
  assert.deepEqual(
    await s.db.rows("SELECT GRANTEE FROM information_schema.SCHEMA_PRIVILEGES WHERE GRANTEE IN (\"'chopmark_reader'@'localhost'\", \"'chopmark_writer'@'localhost'\")"),
    [],
  );
  await denied(writer, 'CREATE TABLE app.sneaky (id INT)');
  await denied(writer, 'CREATE TABLE chopmark.sneaky (id INT)');
  await denied(writer, 'CREATE DATABASE sneaky', 1044);
  await denied(writer, 'ALTER TABLE app.chosen ADD COLUMN sneaky INT');
  await denied(writer, 'DROP TABLE app.chosen');
});

test('MY-ACC-08: the reader holds no TRIGGER, FILE, PROCESS, EXECUTE or any global privilege: SELECT on the chosen tables only', async () => {
  // Every privilege the reader holds, on any object, as the server lists them.
  assert.deepEqual(
    await s.db.rows(
      "SELECT TABLE_SCHEMA, TABLE_NAME, PRIVILEGE_TYPE, IS_GRANTABLE FROM information_schema.TABLE_PRIVILEGES WHERE GRANTEE = \"'chopmark_reader'@'localhost'\" ORDER BY TABLE_NAME, PRIVILEGE_TYPE",
    ),
    [
      ['app', 'chosen', 'SELECT', 'NO'],
      ['app', 'no_pk', 'SELECT', 'NO'],
    ],
  );
  assert.deepEqual(await s.db.rows("SELECT COUNT(*) FROM information_schema.COLUMN_PRIVILEGES WHERE GRANTEE = \"'chopmark_reader'@'localhost'\""), [['0']]);
  assert.deepEqual(await s.db.rows("SELECT COUNT(*) FROM mysql.procs_priv WHERE User = 'chopmark_reader'"), [['0']]);
  // What each of those would give, tried as the reader.
  const token = `FILE-TOKEN-${Date.now()}`;
  writeFileSync(join(s.mysql.filesDir, 'secret.txt'), token);
  const path = join(s.mysql.filesDir, 'secret.txt');
  // LOAD_FILE gives a BLOB, which the test's own session shows as hex (A29); the hex of the token (dispute D10).
  assert.deepEqual(await s.db.rows(`SELECT LOAD_FILE('${path}')`), [['\\x' + Buffer.from(token).toString('hex')]], 'the server can read the file (root has FILE)');
  assert.deepEqual(await reader.rows(`SELECT LOAD_FILE('${path}')`), [[null]], 'no FILE: LOAD_FILE gives NULL');
  await denied(reader, 'SELECT * FROM information_schema.INNODB_FOREIGN', 1227);
  await denied(reader, 'CALL app.p_side()', 1370);
  await denied(reader, 'SELECT * FROM performance_schema.events_statements_history_long');
  await denied(reader, 'SELECT * FROM mysql.user');
  await denied(reader, 'SET GLOBAL max_connect_errors = 12345', 1227);
  // Without PROCESS an account sees only its own threads (this one, and any of Chopmark's reads running now).
  const seen = (await reader.rows('SELECT USER FROM information_schema.PROCESSLIST')).map((r) => r[0]);
  assert.ok(seen.length >= 1, 'the reader sees at least its own thread');
  assert.deepEqual([...new Set(seen)], [READER]);
  assert.ok((await s.db.rows('SELECT USER FROM information_schema.PROCESSLIST')).some((r) => r[0] === 'root'), 'there are other threads to hide');
  assert.deepEqual(await s.db.rows("SELECT COUNT(*) FROM app.other WHERE id = 99"), [['0']], 'p_side() never ran');
});

test('roles: a login with a wrong password is refused (the server holds only a SCRAM verifier)', async () => {
  // On MySQL: only a caching_sha2_password hash (A8).
  await assert.rejects(s.mysql.connect({ user: WRITER, password: 'wrong' }), (error: { errno?: number }) => error.errno === 1045);
  const stored = await s.db.rows("SELECT plugin, LEFT(authentication_string, 7) FROM mysql.user WHERE user = 'chopmark_writer'");
  assert.equal(stored.length, 1);
  assert.equal(stored[0]![0], 'caching_sha2_password');
  assert.match(stored[0]![1]!, /^\$A\$[0-9A-F]{3}\$$/);
});
