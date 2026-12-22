// Section 8, database roles: the reader can only SELECT the chosen tables; the
// writer can SELECT the chosen tables and UPDATE, INSERT and DELETE each one that
// supports that action (design section 23, D2), and only INSERT and SELECT on
// chopmark.applied. Checked from the database, with the roles'
// credentials from Chopmark's configuration file.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { PG_MAJOR, textTypes } from './helpers/cluster.ts';
import { startScenario, unwrapped, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE chosen (id integer PRIMARY KEY, v text);
INSERT INTO chosen VALUES (1, 'x');
CREATE TABLE no_pk (id integer, v text);
INSERT INTO no_pk VALUES (1, 'x');
CREATE TABLE other (id integer PRIMARY KEY, v text);
INSERT INTO other VALUES (1, 'secret');
`;

let s: Scenario;
let reader: pg.Client;
let writer: pg.Client;

async function login(url: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: url, types: textTypes });
  client.on('error', () => {});
  await client.connect();
  return client;
}

async function denied(client: pg.Client, sql: string): Promise<void> {
  await assert.rejects(client.query(sql), (error: { code?: string }) => error.code === '42501', `expected permission denied for: ${sql}`);
}

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.chosen', 'public.no_pk'] });
  const config = JSON.parse(readFileSync(join(s.dataDir, 'config.json'), 'utf8'));
  reader = await login(config.readerUrl);
  writer = await login(config.writerUrl);
});

after(async () => {
  await reader?.end().catch(() => {});
  await writer?.end().catch(() => {});
  await s?.stop();
});

test('roles: the reader can read the chosen tables but cannot read chopmark.applied', async () => {
  assert.equal((await reader.query('SELECT v FROM chosen')).rows[0].v, 'x');
  await denied(reader, 'SELECT * FROM chopmark.applied');
});

test('roles: the reader cannot write anything', async () => {
  await denied(reader, "UPDATE chosen SET v = 'y'");
  await denied(reader, "INSERT INTO chopmark.applied (change_id, digest, approver) VALUES ('r', 'd', 'a')");
});

test('roles: the writer may INSERT and SELECT on chopmark.applied, and cannot UPDATE, DELETE or TRUNCATE there', async () => {
  await writer.query("INSERT INTO chopmark.applied (change_id, digest, approver) VALUES ('roles-test', 'd', 'a')");
  assert.equal((await writer.query("SELECT approver FROM chopmark.applied WHERE change_id = 'roles-test'")).rows[0].approver, 'a');
  await denied(writer, "UPDATE chopmark.applied SET approver = 'b'");
  await denied(writer, 'DELETE FROM chopmark.applied');
  await denied(writer, 'TRUNCATE chopmark.applied');
  await s.db.query("DELETE FROM chopmark.applied WHERE change_id = 'roles-test'");
});

test('roles: the writer cannot read or write a table that was not chosen', async () => {
  await denied(writer, "UPDATE other SET v = 'leaked'");
  await denied(writer, 'SELECT * FROM other');
  await denied(reader, 'SELECT * FROM other');
  await denied(writer, 'DELETE FROM other');
  await denied(writer, 'TRUNCATE chosen');
  await denied(writer, 'INSERT INTO other VALUES (2, \'new\')');
});

test('roles: the writer can insert into and delete from a chosen table that supports it, and not one that does not (design section 23)', async () => {
  await writer.query('BEGIN');
  await writer.query("INSERT INTO chosen VALUES (2, 'new')");
  await writer.query('DELETE FROM chosen WHERE id = 2');
  await writer.query('ROLLBACK');
  await denied(writer, "INSERT INTO no_pk VALUES (2, 'new')");
  await denied(writer, 'DELETE FROM no_pk');
});

test('roles: the writer can update a chosen supported table, but not a chosen table Chopmark does not support', async () => {
  await writer.query('BEGIN');
  await writer.query("UPDATE chosen SET v = 'y'");
  await writer.query('ROLLBACK');
  await denied(writer, "UPDATE no_pk SET v = 'y'");
  assert.equal((await reader.query('SELECT v FROM no_pk')).rows[0].v, 'x');
});

/** Whether `client` can create a table in `schema`, in a transaction rolled back so nothing stays. */
async function creates(client: pg.Client, schema: string): Promise<boolean> {
  await client.query('BEGIN');
  try {
    await client.query(`CREATE TABLE ${schema}.sneaky (id int)`);
    return true;
  } catch (error) {
    assert.equal((error as { code?: string }).code, '42501', `not a refusal of permission: ${String(error)}`);
    return false;
  } finally {
    await client.query('ROLLBACK');
  }
}

// Ruling A3: the roles get one expectation per state of the schema public. Before Postgres 15
// everyone (PUBLIC) may create objects there by default, and this database is fresh, so the
// state is the version's default; privileges-create.test.ts makes the state by hand on every version.
test('roles: neither role is a superuser, owns a table, or can create objects', async () => {
  const roles = await s.db.query(
    "SELECT rolname, rolsuper::text, rolcreaterole::text, rolcreatedb::text, rolbypassrls::text FROM pg_roles WHERE rolname IN ('chopmark_reader', 'chopmark_writer') ORDER BY 1",
  );
  assert.deepEqual(roles.rows, [
    { rolname: 'chopmark_reader', rolsuper: 'false', rolcreaterole: 'false', rolcreatedb: 'false', rolbypassrls: 'false' },
    { rolname: 'chopmark_writer', rolsuper: 'false', rolcreaterole: 'false', rolcreatedb: 'false', rolbypassrls: 'false' },
  ]);
  const owned = await s.db.query("SELECT count(*)::text AS n FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner WHERE r.rolname IN ('chopmark_reader', 'chopmark_writer')");
  assert.equal(owned.rows[0].n, '0');
  if (PG_MAJOR >= 15) {
    // Where everyone may not create in public: the roles can create nothing.
    await denied(writer, 'CREATE TABLE public.sneaky (id int)');
    await denied(writer, 'CREATE TABLE chopmark.sneaky (id int)');
    return;
  }
  // Where everyone may create in public (the default before 15): init's report names the schema,
  // both roles and the statement that removes it, and the roles can create there and nowhere else.
  const open = await s.db.query(
    "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n, pg_catalog.aclexplode(n.nspacl) x WHERE n.nspname = 'public' AND x.grantee = 0 AND x.privilege_type = 'CREATE')::text AS open",
  );
  assert.equal(open.rows[0].open, 'true', `Postgres ${PG_MAJOR}: everyone may create in the schema public by default`);
  const revoke = /REVOKE CREATE ON SCHEMA "?public"? FROM PUBLIC\b/;
  const report = s.initOutput.split(/\n[ \t]*\n/).map(unwrapped).find((p) => revoke.test(p));
  assert.ok(report, `init gives no statement that takes CREATE on the schema public back from everyone:\n${s.initOutput}`);
  const words = report.replace(new RegExp(revoke.source, 'g'), ' ');
  for (const fact of [/(?<![\w.])"?public"?(?!\w|\.\w)/, /\bchopmark_reader\b/, /\bchopmark_writer\b/, /\bcreate\b/i]) assert.match(words, fact, `init's report on the schema public: ${report}`);
  for (const client of [reader, writer]) {
    assert.equal(await creates(client, 'public'), true, 'a role cannot create in public, where everyone may');
    assert.equal(await creates(client, 'chopmark'), false, 'a role can create in chopmark');
  }
  // Once the statement is run, the roles can create nothing.
  await s.db.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  for (const client of [reader, writer]) {
    await denied(client, 'CREATE TABLE public.sneaky (id int)');
    await denied(client, 'CREATE TABLE chopmark.sneaky (id int)');
  }
});

test('roles: a login with a wrong password is refused (the server holds only a SCRAM verifier)', async () => {
  const url = s.cluster.url('chopmark_writer', 'wrong', 'app');
  await assert.rejects(login(url), /password authentication failed/);
  const verifier = await s.db.query("SELECT left(rolpassword, 14) AS p FROM pg_authid WHERE rolname = 'chopmark_writer'");
  assert.equal(verifier.rows[0].p, 'SCRAM-SHA-256$');
});
