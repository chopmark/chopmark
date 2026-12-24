// Design sections 18 (finding 1) and 22.5, after the fourth review of the third audit's fixes: a
// key's implicit cast made with a built-in polymorphic function. quote_literal(anyelement) casts its
// argument to text, and to_jsonb(anyelement) uses a cast to json; each finds the type's other
// cast when it runs, and that cast's function may belong to a role that is not a superuser. So
// a cast by such a built-in function is not safe because its function is built in: the table must be
// unsupported, naming the constraint or index, the cast or the built-in function, and the user's
// function must never run because of a change.
//
// Each user function only calls nextval on a witness sequence and writes one line to the server's
// log. The cases, PG-L4-13 to PG-L4-18, are listed in mysql/TESTCASES.md ("The third audit's leads").

import assert from 'node:assert/strict';
import { after, before, test, type TestContext } from 'node:test';
import { APP_OWNER, APP_OWNER_PASSWORD, PG_MAJOR } from './helpers/cluster.ts';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';
import { ranAs, tryUnseenUpdate, witnessValue } from './helpers/unseen-update.ts';

/** A user's function and the cast it backs. No context: the cast is used only when it is asked for. */
const cast = (name: string, from: string, to: string, value: string, context = '') => `
CREATE FUNCTION ts.${name}(x ${from}) RETURNS ${to} LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN
  RAISE LOG 'witness: ${name} ran as %', current_user;
  PERFORM pg_catalog.nextval('public.witness');
  RETURN ${value};
END $$;
CREATE CAST (${from} AS ${to}) WITH FUNCTION ts.${name}(${from}) ${context};`;
const TEXT_OF = "pg_catalog.format('%s', x)";
const BY_QUOTE = (type: string) => `CREATE CAST (${type} AS bpchar) WITH FUNCTION pg_catalog.quote_literal(anyelement) AS IMPLICIT;`;
const BY_JSONB = (type: string) => `CREATE CAST (${type} AS jsonb) WITH FUNCTION pg_catalog.to_jsonb(anyelement) AS IMPLICIT;`;

// Postgres 18 refuses a key between a column with a collation and one without, so an enum cannot
// reference a bpchar column there; a jsonb column has no collation, and can be referenced.
const NO_BPCHAR_KEY = PG_MAJOR >= 18 ? 'Postgres 18 refuses a foreign key from an enum to a bpchar column' : false;

const SUPERUSER = `
CREATE ROLE type_owner NOSUPERUSER;
CREATE SEQUENCE public.witness;
GRANT USAGE, UPDATE ON SEQUENCE public.witness TO PUBLIC;
CREATE SCHEMA ts AUTHORIZATION type_owner;
GRANT USAGE ON SCHEMA ts TO PUBLIC;
SET ROLE type_owner;
CREATE TYPE ts.quoted AS ENUM ('a', 'b');
${cast('quoted_text', 'ts.quoted', 'text', TEXT_OF, 'AS ASSIGNMENT')}
${BY_QUOTE('ts.quoted')}
CREATE TYPE ts.jsoned AS ENUM ('a', 'b');
${cast('jsoned_json', 'ts.jsoned', 'json', `pg_catalog.to_json(${TEXT_OF})`)}
${BY_JSONB('ts.jsoned')}
CREATE TYPE ts.late AS ENUM ('a', 'b');
${NO_BPCHAR_KEY ? BY_JSONB('ts.late') : BY_QUOTE('ts.late')}
RESET ROLE;
`;
/** What the type's owner adds after the proposal: the cast that the built-in function will find. */
const LATE_CAST = NO_BPCHAR_KEY
  ? cast('late_code', 'ts.late', 'json', `pg_catalog.to_json(${TEXT_OF})`)
  : cast('late_code', 'ts.late', 'text', TEXT_OF, 'AS ASSIGNMENT');

const LATE_PARTNER = NO_BPCHAR_KEY ? 'json_names' : 'quoted_names';
const SCHEMA = `
CREATE TABLE json_names (name jsonb PRIMARY KEY);
INSERT INTO json_names VALUES ('"a"'), ('"b"'), ('"unused"'), ('"unused too"');
CREATE TABLE json_child (id integer PRIMARY KEY, note text, m ts.jsoned, CONSTRAINT json_child_fk FOREIGN KEY (m) REFERENCES json_names (name));
INSERT INTO json_child VALUES (1, 'before', 'a');
${
  NO_BPCHAR_KEY
    ? ''
    : `CREATE TABLE quoted_names (name bpchar PRIMARY KEY);
INSERT INTO quoted_names VALUES ('''a'''), ('''b'''), ('unused'), ('unused too');
CREATE TABLE quoted_child (id integer PRIMARY KEY, note text, m ts.quoted, CONSTRAINT quoted_child_fk FOREIGN KEY (m) REFERENCES quoted_names (name));
INSERT INTO quoted_child VALUES (1, 'before', 'a');`
}
CREATE TABLE late_child (id integer PRIMARY KEY, note text, m ts.late, CONSTRAINT late_child_fk FOREIGN KEY (m) REFERENCES ${LATE_PARTNER} (name));
CREATE TABLE quoted_key (id ts.quoted PRIMARY KEY, note text);
INSERT INTO quoted_key VALUES ('a', 'before');
CREATE TABLE amounts (n numeric PRIMARY KEY);
INSERT INTO amounts VALUES (1), (2), (3);
CREATE TABLE amount_child (id integer PRIMARY KEY, n integer REFERENCES amounts (n));
CREATE TABLE words (w text PRIMARY KEY);
INSERT INTO words VALUES ('one'), ('two'), ('three');
CREATE TABLE word_child (id integer PRIMARY KEY, w varchar REFERENCES words (w));
`;
const TABLES = ['json_names', 'json_child', 'late_child', 'quoted_key', 'amounts', 'amount_child', 'words', 'word_child', ...(NO_BPCHAR_KEY ? [] : ['quoted_names', 'quoted_child'])];
const NAMES = /(json|quoted|late)_child_fk|quoted_key_pkey|quote_literal|to_jsonb|\bcast\b/;

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, superuserSchema: SUPERUSER, tables: TABLES.map((table) => `public.${table}`) });
});

after(async () => {
  await s?.stop();
});

/** The table's own owner does the like, and the user's function runs: the case reaches it. */
async function reachedBy(code: string, sql: string, values: string[] = []): Promise<void> {
  const logged = ranAs(s).length;
  const owner = await s.cluster.connect('app', APP_OWNER, APP_OWNER_PASSWORD);
  try {
    await owner.query(sql, values);
  } finally {
    await owner.end();
  }
  assert.ok(ranAs(s).slice(logged).includes(`${code} ran as ${APP_OWNER}`), `${code} is not reached by ${sql}, so this case would prove nothing`);
}

const supportOf = async (table: string) => (await s.agent.call('describe', {})).tables.find((d: any) => d.table === `public.${table}`);

/** Proposes, runs `between`, approves what was accepted, and says who ran a user's function, and when. */
async function tryChange(t: TestContext, table: string, operation: Record<string, unknown>, between?: () => Promise<void>) {
  const { supported } = await supportOf(table);
  const logged = ranAs(s).length;
  const start = await witnessValue(s, 'public.witness');
  const { isError, text } = await s.agent.raw('propose', { table: `public.${table}`, reason: 'Change.', operations: [operation] });
  const atPropose = ranAs(s).slice(logged);
  await between?.();
  let status = 'not proposed';
  if (!isError) {
    const id = JSON.parse(text).change_id;
    await s.browser.decide(id, 'approve', PASSPHRASE);
    status = (await s.agent.call('status', { change_id: id })).status;
  }
  const end = await witnessValue(s, 'public.witness');
  const ran = ranAs(s).slice(logged);
  t.diagnostic(
    `describe: supported ${supported}; propose ${isError ? `refused: ${text.slice(0, 300)}` : 'accepted'}; status ${status}; witness ${start} -> ${end}; at propose: ${atPropose.join(', ') || 'nothing'}; later: ${ran.slice(atPropose.length).join(', ') || 'nothing'}`,
  );
  return { supported, isError, text, status, ran };
}

test('PG-L4-13: an insert into a table whose foreign key casts by quote_literal is refused, the table is unsupported, and the cast to text that it finds does not run', { skip: NO_BPCHAR_KEY }, async (t) => {
  await reachedBy('quoted_text', "INSERT INTO quoted_child VALUES (50, 'x', 'b')");
  const seen = await tryChange(t, 'quoted_child', { insert: { id: '2', note: 'n', m: 'b' } });
  assert.deepEqual(seen.ran, [], "the user's function ran because of the change");
  assert.equal(seen.supported, false, 'describe reports the table as supported');
  assert.ok(seen.isError, seen.text);
  assert.match(seen.text, NAMES);
});

test('PG-L4-14: a delete of an unused row from the table such a key references is refused, and the cast that the built-in function finds does not run', async (t) => {
  const partner = NO_BPCHAR_KEY ? 'json_names' : 'quoted_names';
  const [code, unused, unusedToo] = NO_BPCHAR_KEY ? ['jsoned_json', '"unused"', '"unused too"'] : ['quoted_text', 'unused', 'unused too'];
  await reachedBy(code!, `DELETE FROM ${partner} WHERE name = '${unusedToo}'`);
  const seen = await tryChange(t, partner, { delete: { name: unused } });
  assert.deepEqual(seen.ran, [], "the user's function ran because of the change");
  assert.ok(seen.isError, seen.text);
  assert.match(seen.text, NAMES);
});

test('PG-L4-15: an insert into a table whose foreign key casts by to_jsonb is refused, the table is unsupported, and the cast to json that it finds does not run', async (t) => {
  await reachedBy('jsoned_json', "INSERT INTO json_child VALUES (50, 'x', 'b')");
  const seen = await tryChange(t, 'json_child', { insert: { id: '2', note: 'n', m: 'b' } });
  assert.deepEqual(seen.ran, [], "the user's function ran because of the change");
  assert.equal(seen.supported, false, 'describe reports the table as supported');
  assert.ok(seen.isError, seen.text);
  assert.match(seen.text, NAMES);
});

test('PG-L4-16: a table whose primary key has an implicit cast by quote_literal is unsupported, and the cast to text that it finds does not run as the writer', async (t) => {
  await reachedBy('quoted_text', 'SELECT note FROM quoted_key WHERE id = $1', ['a']);
  await tryUnseenUpdate(t, s, { table: 'quoted_key', sequence: 'public.witness', names: NAMES, id: 'a' });
});

test("PG-L4-17: a cast that the type's owner adds after the proposal, for the built-in function of the key's cast to find, does not run at apply", async (t) => {
  const seen = await tryChange(t, 'late_child', { insert: { id: '2', note: 'n', m: 'b' } }, async () => {
    await s.db.query(`BEGIN; SET LOCAL ROLE type_owner; ${LATE_CAST} COMMIT;`);
  });
  await reachedBy('late_code', "INSERT INTO late_child VALUES (50, 'x', 'b')");
  assert.deepEqual(seen.ran, [], "the user's function ran because of the change");
  if (seen.isError) assert.match(seen.text, NAMES);
  else assert.notEqual(seen.status, 'applied', 'the change was applied through a cast that was not there at the review');
});

test("PG-L4-18: foreign keys that need only a built-in cast (integer to numeric, varchar to text) stay supported: an insert and a delete from the referenced table apply", async (t) => {
  for (const [child, insert, partner, gone] of [
    ['amount_child', { id: '1', n: '2' }, 'amounts', { n: '3' }],
    ['word_child', { id: '1', w: 'two' }, 'words', { w: 'three' }],
  ] as const) {
    for (const [table, operation] of [[child, { insert }], [partner, { delete: gone }]] as const) {
      const seen = await tryChange(t, table, operation);
      assert.equal(seen.supported, true, table);
      assert.equal(seen.status, 'applied', `${table}: ${seen.text}`);
      assert.deepEqual(seen.ran, []);
    }
    assert.deepEqual({ ...(await rowsAsText(s.db, child))[0] }, insert);
    assert.equal((await rowsAsText(s.db, partner, '1')).length, 2);
  }
});
