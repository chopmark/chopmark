// Design section 23.17 (T1), after the review of the third audit's fixes: operator classes that
// a stored expression reaches without naming them or their type.
//   - satisfies_hash_partition(<table>, ...) runs the hash functions of that table's partition
//     key, whose operator class need not be a default one.
//   - Postgres's type cache finds a default class of another type when json can be cast to that
//     type without a function (binary coercible).
//   - hash_array runs the hash function of a default hash class.
// A table whose CHECK reaches such a function must be unsupported, an insert whose default does
// must be refused, and the function must never run as the writer.
//
// Each function belongs to another role, and only calls nextval on a witness sequence and writes
// one line to the server's log. The cases, PG-L2-06, PG-L2-07, PG-L3-05 and PG-L3-06, are listed
// in mysql/TESTCASES.md ("The third audit's leads").

import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { startScenario, type Scenario } from './helpers/scenario.ts';
import { ranAs, tryUnseenUpdate, witnessValue } from './helpers/unseen-update.ts';

const WITNESS = `
CREATE ROLE fn_owner;
CREATE SEQUENCE public.witness;
GRANT USAGE, UPDATE ON SEQUENCE public.witness TO PUBLIC;
`;
const body = (name: string, value: string) => `LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN
  RAISE LOG 'witness: ${name} ran as %', current_user;
  PERFORM pg_catalog.nextval('public.witness');
  RETURN ${value};
END $$`;

const PARTITION_CLASS = `${WITNESS}
CREATE FUNCTION public.low_hash(x int4, seed int8) RETURNS int8 ${body('low_hash', '0')};
CREATE OPERATOR CLASS public.low_ops FOR TYPE int4 USING hash AS
  OPERATOR 1 pg_catalog.= (int4, int4), FUNCTION 2 public.low_hash(int4, int8);
ALTER FUNCTION public.low_hash(int4, int8) OWNER TO fn_owner;
`;
const PARTITION_TABLES = `
CREATE TABLE parted (k integer) PARTITION BY HASH (k public.low_ops);
CREATE TABLE hashed (id integer PRIMARY KEY, note text, k integer,
  CONSTRAINT hashed_rule CHECK (satisfies_hash_partition('public.parted'::regclass, 1, 0, k)));
INSERT INTO hashed VALUES (1, 'before', 5);
CREATE TABLE hash_default (id integer PRIMARY KEY, note text, fits boolean DEFAULT satisfies_hash_partition('public.parted'::regclass, 1, 0, 5));
INSERT INTO hash_default (id, note) VALUES (1, 'before');
`;

const COERCIBLE_CLASS = `${WITNESS}
CREATE TYPE public.jj;
CREATE FUNCTION public.jj_in(cstring) RETURNS public.jj LANGUAGE internal IMMUTABLE STRICT AS 'textin';
CREATE FUNCTION public.jj_out(public.jj) RETURNS cstring LANGUAGE internal IMMUTABLE STRICT AS 'textout';
CREATE TYPE public.jj (INPUT = public.jj_in, OUTPUT = public.jj_out, LIKE = json);
CREATE CAST (json AS public.jj) WITHOUT FUNCTION AS IMPLICIT;
CREATE FUNCTION public.jj_eq(x public.jj, y public.jj) RETURNS boolean ${body('jj_eq', 'false')};
CREATE FUNCTION public.jj_cmp(x public.jj, y public.jj) RETURNS int4 LANGUAGE sql IMMUTABLE AS 'SELECT 1';
CREATE OPERATOR public.= (LEFTARG = public.jj, RIGHTARG = public.jj, FUNCTION = public.jj_eq);
CREATE OPERATOR CLASS public.jj_ops DEFAULT FOR TYPE public.jj USING btree AS
  OPERATOR 3 public.= (public.jj, public.jj), FUNCTION 1 public.jj_cmp(public.jj, public.jj);
ALTER FUNCTION public.jj_eq(public.jj, public.jj) OWNER TO fn_owner;
`;
const COERCIBLE_TABLE = `
CREATE TABLE coerced (id integer PRIMARY KEY, note text, d text, CONSTRAINT coerced_rule CHECK (array_position(ARRAY[d::json], '1'::json) IS NULL));
INSERT INTO coerced VALUES (1, 'before', '2');
`;

const HASH_CLASS = `${WITNESS}
CREATE FUNCTION public.json_same(x json, y json) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT x::pg_catalog.text = y::pg_catalog.text $$;
CREATE FUNCTION public.json_hash(x json) RETURNS int4 ${body('json_hash', '1')};
CREATE OPERATOR public.= (LEFTARG = json, RIGHTARG = json, FUNCTION = public.json_same);
CREATE OPERATOR CLASS public.json_hash_ops DEFAULT FOR TYPE json USING hash AS
  OPERATOR 1 public.= (json, json), FUNCTION 1 public.json_hash(json);
ALTER FUNCTION public.json_hash(json) OWNER TO fn_owner;
`;
const HASH_TABLE = `
CREATE TABLE summed (id integer PRIMARY KEY, note text, d text, CONSTRAINT summed_rule CHECK (hash_array(ARRAY[d::json]) IS NOT NULL));
INSERT INTO summed VALUES (1, 'before', '2');
`;

async function withScenario(superuserSchema: string, schema: string, table: string, code: string, run: (s: Scenario) => Promise<void>): Promise<void> {
  const s = await startScenario({ superuserSchema, schema, tables: [`public.${table}`] });
  try {
    // The setup reaches the function: it ran when the table's owner wrote the row.
    assert.ok(ranAs(s).includes(`${code} ran as app_owner`), `${code} did not run in the setup, so this case would prove nothing`);
    await run(s);
  } finally {
    await s.stop();
  }
}

const updateRefused = (t: TestContext, table: string, names: RegExp) => (s: Scenario) => tryUnseenUpdate(t, s, { table, sequence: 'public.witness', names });

test("PG-L2-06: a table whose CHECK calls satisfies_hash_partition on a table with a user's hash class is unsupported, and the class's function does not run as the writer", async (t) => {
  await withScenario(PARTITION_CLASS, PARTITION_TABLES, 'hashed', 'low_hash', updateRefused(t, 'hashed', /hashed_rule|low_ops|low_hash/));
});

test('PG-L2-07: an insert that leaves out a column whose default makes that call is refused, and the function does not run as the writer', async (t) => {
  await withScenario(PARTITION_CLASS, PARTITION_TABLES, 'hash_default', 'low_hash', async (s) => {
    const logged = ranAs(s).length;
    const start = await witnessValue(s, 'public.witness');
    const { isError, text } = await s.agent.raw('propose', { table: 'public.hash_default', reason: 'Add.', operations: [{ insert: { id: '2', note: 'n' } }] });
    const end = await witnessValue(s, 'public.witness');
    t.diagnostic(`witness ${start} -> ${end}; ran: ${ranAs(s).slice(logged).join(', ') || 'nothing'}; propose ${isError ? 'refused' : 'accepted'}: ${text.slice(0, 400)}`);
    assert.equal(end, start, `low_hash ran in the preview, which answered: ${text.slice(0, 200)}`);
    assert.ok(isError, text);
    assert.match(text, /column "fits"|low_ops|low_hash/);
  });
});

test("PG-L3-05: a table whose CHECK compares json through the default class of a type json is cast to without a function is unsupported, and the class's function does not run as the writer", async (t) => {
  await withScenario(COERCIBLE_CLASS, COERCIBLE_TABLE, 'coerced', 'jj_eq', updateRefused(t, 'coerced', /coerced_rule|jj_ops|jj_eq/));
});

test("PG-L3-06: a table whose CHECK hashes json through a default hash class added for json is unsupported, and the class's function does not run as the writer", async (t) => {
  await withScenario(HASH_CLASS, HASH_TABLE, 'summed', 'json_hash', updateRefused(t, 'summed', /summed_rule|json_hash_ops|json_hash/));
});
