// Design section 23.17 (T1), after the review of the third audit's fixes: operator classes that
// a stored expression reaches without naming them or their type.
//   - satisfies_hash_partition(<table>, ...) runs the hash functions of that table's partition
//     key, whose operator class need not be a default one.
//   - Postgres's type cache finds a default class of another type when json can be cast to that
//     type without a function (binary coercible).
//   - hash_array runs the hash function of a default hash class.
//   - A row comparison, and IN over a long list in a virtual generated column, use any class that
//     holds the operator, not only a default one.
//   - A function over a built-in row type compares each column with its type's default class.
// A table whose CHECK reaches such a function must be unsupported, an insert whose default does
// must be refused, and the function must never run as the writer.
//
// Each function belongs to another role, and only calls nextval on a witness sequence and writes
// one line to the server's log. The cases, PG-L2-06, PG-L2-07, PG-L2-15 and PG-L3-05 to PG-L3-10, are
// listed in mysql/TESTCASES.md ("The third audit's leads").

import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { APP_OWNER, APP_OWNER_PASSWORD, skipBefore } from './helpers/cluster.ts';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';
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

async function withScenario(superuserSchema: string, schema: string, table: string | string[], code: string, run: (s: Scenario) => Promise<void>): Promise<void> {
  const s = await startScenario({ superuserSchema, schema, tables: [table].flat().map((name) => `public.${name}`) });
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

// lseg has no default btree or hash class. These two are not default either; their operators are
// Postgres's own, and only the support function is a user's.
const ROW_CLASS = `${WITNESS}
CREATE FUNCTION public.seg_cmp(x lseg, y lseg) RETURNS int4 ${body('seg_cmp', '-1')};
CREATE OPERATOR CLASS public.seg_ops FOR TYPE lseg USING btree AS
  OPERATOR 1 pg_catalog.< (lseg, lseg), OPERATOR 3 pg_catalog.= (lseg, lseg), FUNCTION 1 public.seg_cmp(lseg, lseg);
ALTER FUNCTION public.seg_cmp(lseg, lseg) OWNER TO fn_owner;
`;
const ROW_TABLES = `
CREATE TABLE row_seg (id integer PRIMARY KEY, note text, d text, CONSTRAINT row_seg_rule CHECK (ROW(d::lseg, id) < ROW('[(0,0),(9,9)]'::lseg, 5)));
INSERT INTO row_seg VALUES (1, 'before', '[(0,0),(1,1)]');
CREATE TABLE row_int (id integer PRIMARY KEY, note text, k integer, CONSTRAINT row_int_rule CHECK (ROW(k, id) < ROW(100, 5)));
INSERT INTO row_int VALUES (1, 'before', 3);
`;

const LIST_CLASS = `${WITNESS}
CREATE FUNCTION public.seg_hash(x lseg) RETURNS int4 ${body('seg_hash', '1')};
CREATE OPERATOR CLASS public.seg_hash_ops FOR TYPE lseg USING hash AS
  OPERATOR 1 pg_catalog.= (lseg, lseg), FUNCTION 1 public.seg_hash(lseg);
ALTER FUNCTION public.seg_hash(lseg) OWNER TO fn_owner;
`;
// Postgres hashes the list of an IN from nine constants on.
const TEN_SEGMENTS = Array.from({ length: 10 }, (_, i) => `'[(0,0),(${i + 1},0)]'::lseg`).join(', ');
const LIST_TABLE = `
CREATE TABLE listed (id integer PRIMARY KEY, note text, d text, g boolean GENERATED ALWAYS AS (d::lseg IN (${TEN_SEGMENTS})) VIRTUAL);
INSERT INTO listed (id, note, d) VALUES (1, 'before', '[(0,0),(1,0)]');
SELECT g FROM listed;
`;

const COLUMN_CLASS = `${WITNESS}
CREATE FUNCTION public.acl_cmp(x aclitem, y aclitem) RETURNS int4 ${body('acl_cmp', '0')};
CREATE OPERATOR CLASS public.acl_ops DEFAULT FOR TYPE aclitem USING btree AS
  OPERATOR 3 pg_catalog.= (aclitem, aclitem), FUNCTION 1 public.acl_cmp(aclitem, aclitem);
ALTER FUNCTION public.acl_cmp(aclitem, aclitem) OWNER TO fn_owner;
`;
const NAMESPACE_ROW = `'(1,a,10,"{=U/${APP_OWNER}}")'::pg_catalog.pg_namespace`;
const COLUMN_TABLE = `
CREATE TABLE row_default (id integer PRIMARY KEY, note text, n integer DEFAULT btrecordcmp(${NAMESPACE_ROW}, ${NAMESPACE_ROW}));
INSERT INTO row_default (id, note) VALUES (1, 'before');
`;

/** Every other way to reach satisfies_hash_partition; each table has a column k, on which the call depends. */
const HASH_CALLS = ['call_variadic', 'call_run_time', 'call_domain', 'call_generated', 'call_index'];
const HASH_CALL_TABLES = `
CREATE TABLE parted (k integer) PARTITION BY HASH (k public.low_ops);
CREATE TABLE call_variadic (id integer PRIMARY KEY, note text, k integer, CHECK (satisfies_hash_partition('public.parted'::regclass, 1, 0, VARIADIC ARRAY[k])));
CREATE TABLE call_run_time (id integer PRIMARY KEY, note text, k integer, o text DEFAULT 'public.parted'::regclass::oid::text, CHECK (satisfies_hash_partition(o::oid, 1, 0, k)));
CREATE DOMAIN hashed_int AS integer CHECK (satisfies_hash_partition('public.parted'::regclass, 1, 0, VALUE::int4));
CREATE TABLE call_domain (id integer PRIMARY KEY, note text, k hashed_int);
CREATE TABLE call_generated (id integer PRIMARY KEY, note text, k integer, g boolean GENERATED ALWAYS AS (satisfies_hash_partition('public.parted'::regclass, 1, 0, k)) STORED);
CREATE TABLE call_index (id integer PRIMARY KEY, note text, k integer);
CREATE INDEX call_index_part ON call_index (k) WHERE satisfies_hash_partition('public.parted'::regclass, 1, 0, k);
${HASH_CALLS.map((table) => `INSERT INTO ${table} (id, note, k) VALUES (1, 'before', 5);`).join('\n')}
`;

test("PG-L3-07: a table whose CHECK compares rows through a user's class that is not a default one is unsupported, and the class's function does not run as the writer", async (t) => {
  await withScenario(ROW_CLASS, ROW_TABLES, 'row_seg', 'seg_cmp', updateRefused(t, 'row_seg', /row_seg_rule|seg_ops|seg_cmp/));
});

test("PG-L3-08: a table with a virtual generated column that looks a value up in a long list, through a user's hash class that is not a default one, is unsupported, and the class's function does not run as the writer", { skip: skipBefore(18, 'virtual generated columns') }, async (t) => {
  await withScenario(LIST_CLASS, LIST_TABLE, 'listed', 'seg_hash', updateRefused(t, 'listed', /column "?g\b|seg_hash_ops|seg_hash/));
});

test("PG-L3-09: an insert that leaves out a column whose default compares rows of a built-in row type, one column of which has a user's default class, is refused, and the class's function does not run as the writer", async (t) => {
  await withScenario(COLUMN_CLASS, COLUMN_TABLE, 'row_default', 'acl_cmp', async (s) => {
    const logged = ranAs(s).length;
    const start = await witnessValue(s, 'public.witness');
    const { isError, text } = await s.agent.raw('propose', { table: 'public.row_default', reason: 'Add.', operations: [{ insert: { id: '2', note: 'n' } }] });
    const end = await witnessValue(s, 'public.witness');
    t.diagnostic(`witness ${start} -> ${end}; ran: ${ranAs(s).slice(logged).join(', ') || 'nothing'}; propose ${isError ? 'refused' : 'accepted'}: ${text.slice(0, 400)}`);
    assert.equal(end, start, `acl_cmp ran in the preview, which answered: ${text.slice(0, 200)}`);
    assert.ok(isError, text);
    assert.match(text, /column "?n\b|acl_ops|acl_cmp/);
  });
});

test('PG-L3-10: a table whose CHECK compares rows of integers stays supported, and an update is applied', async (t) => {
  await withScenario(ROW_CLASS, ROW_TABLES, ['row_seg', 'row_int'], 'seg_cmp', async (s) => {
    const described = (await s.agent.call('describe', {})).tables.find((d: any) => d.table === 'public.row_int');
    t.diagnostic(`describe: supported ${described.supported}; reasons ${JSON.stringify(described.reasons ?? [])}`);
    assert.equal(described.supported, true, JSON.stringify(described.reasons));
    const { change_id: id } = await s.agent.call('propose', { table: 'public.row_int', reason: 'Change the note.', operations: [{ key: { id: '1' }, set: { note: 'after' } }] });
    assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
    assert.equal((await s.agent.call('status', { change_id: id })).status, 'applied');
    assert.deepEqual({ ...(await rowsAsText(s.db, 'row_int'))[0] }, { id: '1', note: 'after', k: '3' });
  });
});

test("PG-L2-15: a table that calls satisfies_hash_partition with VARIADIC, on a table named at run time, in a domain's CHECK, in a stored generated column or in an index predicate is unsupported, and the class's function does not run as the writer", async (t) => {
  await withScenario(PARTITION_CLASS, HASH_CALL_TABLES, HASH_CALLS, 'low_hash', async (s) => {
    for (const table of HASH_CALLS) {
      await t.test(table, async (u) => {
        // This table reaches the function: it runs when the table's owner changes k.
        const logged = ranAs(s).length;
        const owner = await s.cluster.connect('app', APP_OWNER, APP_OWNER_PASSWORD);
        try {
          await owner.query(`UPDATE ${table} SET k = k + 1`);
        } finally {
          await owner.end();
        }
        assert.ok(ranAs(s).slice(logged).includes(`low_hash ran as ${APP_OWNER}`), `${table} does not reach low_hash, so this case would prove nothing`);
        await tryUnseenUpdate(u as TestContext, s, { table, sequence: 'public.witness', names: /satisfies_hash_partition|low_ops|low_hash/ });
      });
    }
  });
});
