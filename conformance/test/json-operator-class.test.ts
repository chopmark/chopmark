// Design section 23.17 (T1), after the third audit: a default operator class for a built-in type
// that ships without one. Postgres has none for json, so a class a superuser adds for it is found
// by the built-in array functions, and its equality function runs. A CHECK or a default that
// reaches it must be refused, naming the constraint, the class or the function, and the function
// must never run as the writer.
//
// The equality function belongs to another role, and only calls nextval on a witness sequence and
// writes one line to the server's log. The cases, PG-L3-01 to PG-L3-04, are listed in
// mysql/TESTCASES.md ("The third audit's leads").

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startScenario, type Scenario } from './helpers/scenario.ts';
import { ranAs, tryUnseenUpdate, witnessValue } from './helpers/unseen-update.ts';

const SUPERUSER = `
CREATE ROLE fn_owner;
CREATE SEQUENCE public.witness;
GRANT USAGE, UPDATE ON SEQUENCE public.witness TO PUBLIC;
CREATE FUNCTION public.json_eq(x json, y json) RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN
  RAISE LOG 'witness: json_eq ran as %', current_user;
  PERFORM pg_catalog.nextval('public.witness');
  RETURN x::pg_catalog.text = y::pg_catalog.text;
END $$;
CREATE FUNCTION public.json_cmp(x json, y json) RETURNS int4 LANGUAGE sql IMMUTABLE AS $$ SELECT pg_catalog.bttextcmp(x::pg_catalog.text, y::pg_catalog.text) $$;
CREATE OPERATOR public.= (LEFTARG = json, RIGHTARG = json, FUNCTION = public.json_eq);
CREATE OPERATOR CLASS public.json_ops DEFAULT FOR TYPE json USING btree AS
  OPERATOR 3 public.= (json, json), FUNCTION 1 public.json_cmp(json, json);
ALTER FUNCTION public.json_eq(json, json) OWNER TO fn_owner;
`;

const SCHEMA = `
CREATE TABLE jchecked (id integer PRIMARY KEY, note text, j json[], CONSTRAINT jchecked_rule CHECK (array_position(j, '1'::json) IS NULL));
INSERT INTO jchecked VALUES (1, 'before', ARRAY['2'::json]);
CREATE TABLE jcast (id integer PRIMARY KEY, note text, d text, CONSTRAINT jcast_rule CHECK (array_position(ARRAY[d::json], '1'::json) IS NULL));
INSERT INTO jcast VALUES (1, 'before', '2');
CREATE TABLE jdocs (id integer PRIMARY KEY, note text, m json[] DEFAULT array_remove(ARRAY['{}'::json, '[]'::json], '[]'::json));
`;

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, superuserSchema: SUPERUSER, tables: ['public.jchecked', 'public.jcast', 'public.jdocs'] });
});

after(async () => {
  await s?.stop();
});

test('PG-L3-01 (control): without such a class a built-in array function cannot compare json; with it, the function of the class runs', async () => {
  const sql = "SELECT array_position(ARRAY['1'::json], '1'::json)::text AS at";
  const elsewhere = await s.cluster.connect('postgres');
  try {
    await assert.rejects(elsewhere.query(sql), /could not identify an equality operator for type json/);
  } finally {
    await elsewhere.end();
  }
  const start = await witnessValue(s, 'public.witness');
  assert.equal((await s.db.query(sql)).rows[0].at, '1');
  assert.notEqual(await witnessValue(s, 'public.witness'), start, 'json_eq did not run');
});

test("PG-L3-02: a table whose CHECK compares json through a default operator class added for json is unsupported, and the class's function does not run as the writer", async (t) => {
  await tryUnseenUpdate(t, s, { table: 'jchecked', sequence: 'public.witness', names: /jchecked_rule|json_ops|json_eq/ });
});

test("PG-L3-03: an insert that leaves out a column whose default compares json through such a class is refused, and the class's function does not run as the writer", async (t) => {
  const start = await witnessValue(s, 'public.witness');
  const { isError, text } = await s.agent.raw('propose', { table: 'public.jdocs', reason: 'Add.', operations: [{ insert: { id: '1', note: 'n' } }] });
  const end = await witnessValue(s, 'public.witness');
  t.diagnostic(`witness ${start} -> ${end}; ran as: ${ranAs(s).join(', ')}; propose ${isError ? 'refused' : 'accepted'}: ${text.slice(0, 400)}`);
  assert.equal(end, start, `json_eq ran in the preview, which answered: ${text.slice(0, 200)}`);
  assert.ok(isError, text);
  assert.match(text, /column "m"|json_ops|json_eq/);
});

test("PG-L3-04: the same where no column has the type json, which appears only inside the CHECK", async (t) => {
  await tryUnseenUpdate(t, s, { table: 'jcast', sequence: 'public.witness', names: /jcast_rule|json_ops|json_eq/ });
});
