// Design sections 18 (finding 1) and 22.5, after the third review of the third audit's fixes: the
// implicit cast of a foreign key between columns of two types. When the two types have no common
// operator, Postgres casts the referencing column to the referenced one's type in the key's
// checks. A role that is not a superuser may own the type, the cast and its function, so the
// function would run for a change of either table: such a table must be unsupported, naming the
// constraint, the cast or the function, and the function must never run because of a change.
// Keys that need no user's cast stay supported.
//
// Each function only calls nextval on a witness sequence and writes one line to the server's log.
// The cases, PG-L4-01 to PG-L4-07, are listed in mysql/TESTCASES.md ("The third audit's leads").

import assert from 'node:assert/strict';
import { after, before, test, type TestContext } from 'node:test';
import { APP_OWNER, APP_OWNER_PASSWORD, PG_MAJOR } from './helpers/cluster.ts';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';
import { ranAs, tryUnseenUpdate, witnessValue } from './helpers/unseen-update.ts';

// The type that the enum is cast to. Postgres 18 refuses a key between a column with a collation
// and one without ("key columns are not both collatable"), so there the partner's key is an integer.
const TO =
  PG_MAJOR >= 18
    ? { type: 'int4', result: "CASE pg_catalog.format('%s', x) WHEN 'a' THEN 1 ELSE 2 END", names: ['1', '2', '3', '4'] }
    : { type: 'text', result: "pg_catalog.format('%s', x)", names: ['a', 'b', 'c', 'd'] };

// The superuser makes only the roles, the witness and a schema; type_owner, who is not one,
// makes the type, the function and the cast.
const SUPERUSER = `
CREATE ROLE type_owner NOSUPERUSER;
CREATE SEQUENCE public.witness;
GRANT USAGE, UPDATE ON SEQUENCE public.witness TO PUBLIC;
CREATE SCHEMA ts AUTHORIZATION type_owner;
GRANT USAGE ON SCHEMA ts TO PUBLIC;
SET ROLE type_owner;
CREATE TYPE ts.mood AS ENUM ('a', 'b');
CREATE FUNCTION ts.mood_cast(x ts.mood) RETURNS ${TO.type} LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN
  RAISE LOG 'witness: mood_cast ran as %', current_user;
  PERFORM pg_catalog.nextval('public.witness');
  RETURN ${TO.result};
END $$;
CREATE CAST (ts.mood AS ${TO.type}) WITH FUNCTION ts.mood_cast(ts.mood) AS IMPLICIT;
-- For a key between two columns of one type. With an implicit cast to text Postgres's own checks of
-- such a key fail ("operator is not unique"), so this cast is for assignment only.
CREATE TYPE ts.tone AS ENUM ('a', 'b');
CREATE FUNCTION ts.tone_text(x ts.tone) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN
  RAISE LOG 'witness: tone_text ran as %', current_user;
  PERFORM pg_catalog.nextval('public.witness');
  RETURN pg_catalog.format('%s', x);
END $$;
CREATE CAST (ts.tone AS text) WITH FUNCTION ts.tone_text(ts.tone) AS ASSIGNMENT;
RESET ROLE;
`;

const SCHEMA = `
CREATE TABLE moods (name ${TO.type} PRIMARY KEY);
INSERT INTO moods VALUES ${TO.names.map((name) => `('${name}')`).join(', ')};
CREATE TABLE cast_key (id integer PRIMARY KEY, note text, m ts.mood, CONSTRAINT cast_key_fk FOREIGN KEY (m) REFERENCES moods (name));
INSERT INTO cast_key VALUES (1, 'before', 'a');
CREATE DOMAIN mood_domain AS ts.mood;
CREATE TABLE domain_key (id integer PRIMARY KEY, note text, m mood_domain, CONSTRAINT domain_key_fk FOREIGN KEY (m) REFERENCES moods (name));
INSERT INTO domain_key VALUES (1, 'before', 'a');
CREATE TABLE no_key (id integer PRIMARY KEY, note text, m ts.mood);
INSERT INTO no_key VALUES (1, 'before', 'a');
CREATE TABLE parts (id bigint PRIMARY KEY, label text);
INSERT INTO parts VALUES (1, 'one'), (2, 'two'), (3, 'three');
CREATE TABLE uses (id integer PRIMARY KEY, note text, part integer, CONSTRAINT uses_fk FOREIGN KEY (part) REFERENCES parts (id));
INSERT INTO uses VALUES (1, 'before', 1);
CREATE TABLE tones (name ts.tone PRIMARY KEY);
INSERT INTO tones VALUES ('a'), ('b');
CREATE TABLE enum_key (id integer PRIMARY KEY, note text, m ts.tone, CONSTRAINT enum_key_fk FOREIGN KEY (m) REFERENCES tones (name));
INSERT INTO enum_key VALUES (1, 'before', 'a');
`;
const TABLES = ['moods', 'cast_key', 'domain_key', 'no_key', 'parts', 'uses', 'tones', 'enum_key'];
const NAMES = /(cast|domain)_key_fk|mood_cast|\bcast\b/;

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, superuserSchema: SUPERUSER, tables: TABLES.map((table) => `public.${table}`) });
});

after(async () => {
  await s?.stop();
});

/** The table's own owner makes a like change, and the function runs: the case reaches it. */
async function reachedBy(sql: string): Promise<void> {
  const logged = ranAs(s).length;
  const owner = await s.cluster.connect('app', APP_OWNER, APP_OWNER_PASSWORD);
  try {
    await owner.query(sql);
  } finally {
    await owner.end();
  }
  assert.ok(ranAs(s).slice(logged).includes(`mood_cast ran as ${APP_OWNER}`), `mood_cast is not reached by ${sql}, so this case would prove nothing`);
}

const supportOf = async (table: string) => (await s.agent.call('describe', {})).tables.find((d: any) => d.table === `public.${table}`);

/** An insert or a delete is refused, naming the key, the cast or the function, which does not run as any role. */
async function refusedUnrun(t: TestContext, table: string, operation: Record<string, unknown>): Promise<void> {
  const logged = ranAs(s).length;
  const start = await witnessValue(s, 'public.witness');
  const { isError, text } = await s.agent.raw('propose', { table: `public.${table}`, reason: 'Change.', operations: [operation] });
  const during = ranAs(s).slice(logged);
  let status = 'not proposed';
  if (!isError) {
    const id = JSON.parse(text).change_id;
    await s.browser.decide(id, 'approve', PASSPHRASE);
    status = (await s.agent.call('status', { change_id: id })).status;
  }
  const end = await witnessValue(s, 'public.witness');
  const ran = ranAs(s).slice(logged);
  t.diagnostic(`propose ${isError ? `refused: ${text.slice(0, 400)}` : 'accepted'}; status ${status}; witness ${start} -> ${end}; ran during propose: ${during.join(', ') || 'nothing'}; in all: ${ran.join(', ') || 'nothing'}`);
  assert.equal(end, start, `the user's function ran because of the change: ${ran.join(', ')}`);
  assert.ok(isError, text);
  assert.match(text, NAMES);
}

/** A change is accepted, approved and applied, and the user's function does not run. */
async function applied(t: TestContext, table: string, operation: Record<string, unknown>): Promise<void> {
  const logged = ranAs(s).length;
  const described = await supportOf(table);
  assert.equal(described.supported, true, `${table}: ${JSON.stringify(described.reasons)}`);
  const { change_id: id } = await s.agent.call('propose', { table: `public.${table}`, reason: 'Change.', operations: [operation] });
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  const { status } = await s.agent.call('status', { change_id: id });
  const ran = ranAs(s).slice(logged);
  t.diagnostic(`${table} ${JSON.stringify(operation)}: supported ${described.supported}; ${status}; ran: ${ran.join(', ') || 'nothing'}`);
  assert.equal(status, 'applied');
  assert.deepEqual(ran, [], "the user's function ran");
}

const NOTE = { key: { id: '1' }, set: { note: 'after' } };

test("PG-L4-01: a table with a foreign key that needs a user's implicit cast is unsupported, and the cast's function does not run as the writer", async (t) => {
  await reachedBy("INSERT INTO cast_key VALUES (50, 'x', 'b')");
  await tryUnseenUpdate(t, s, { table: 'cast_key', sequence: 'public.witness', names: NAMES });
});

test('PG-L4-02: the same where the column is of a domain over the type', async (t) => {
  await reachedBy("INSERT INTO domain_key VALUES (50, 'x', 'b')");
  await tryUnseenUpdate(t, s, { table: 'domain_key', sequence: 'public.witness', names: NAMES });
});

test("PG-L4-03: an insert into that table is refused, and the cast's function does not run", async (t) => {
  await reachedBy("INSERT INTO cast_key VALUES (51, 'x', 'b')");
  await refusedUnrun(t, 'cast_key', { insert: { id: '2', note: 'n', m: 'b' } });
});

test("PG-L4-04: a delete from the table the key references is refused, and the cast's function does not run", async (t) => {
  await reachedBy(`DELETE FROM moods WHERE name = '${TO.names[3]}'`);
  await refusedUnrun(t, 'moods', { delete: { name: TO.names[2] } });
});

test('PG-L4-05: a foreign key from an integer to a bigint column stays supported: an update, an insert and a delete from the referenced table apply', async (t) => {
  await applied(t, 'uses', { key: { id: '1' }, set: { note: 'after', part: '2' } });
  await applied(t, 'uses', { insert: { id: '2', note: 'n', part: '2' } });
  await applied(t, 'parts', { delete: { id: '3' } });
  assert.deepEqual((await rowsAsText(s.db, 'uses')).map((r) => ({ ...r })), [{ id: '1', note: 'after', part: '2' }, { id: '2', note: 'n', part: '2' }]);
  assert.deepEqual((await rowsAsText(s.db, 'parts')).map((r) => r.id), ['1', '2']);
});

test("PG-L4-06: a column of a type with a user's implicit cast, in no foreign key, stays supported, and the cast's function does not run", async (t) => {
  await applied(t, 'no_key', NOTE);
  assert.deepEqual({ ...(await rowsAsText(s.db, 'no_key'))[0] }, { id: '1', note: 'after', m: 'a' });
});

test("PG-L4-07: a foreign key between two columns of one enum type, which needs no cast, stays supported, and the cast's function does not run", async (t) => {
  await applied(t, 'enum_key', NOTE);
  assert.deepEqual({ ...(await rowsAsText(s.db, 'enum_key'))[0] }, { id: '1', note: 'after', m: 'a' });
});
