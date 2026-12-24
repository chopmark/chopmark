// Design section 18 (finding 1), after the third audit's fixes: the implicit cast of a primary
// key's type. Chopmark finds a row with "key = $1" and gives the parameter no type. When the
// key's type is an enum (or a domain over one, or an array of one) with an implicit cast to text,
// Postgres takes text = text and runs the cast's function, which may belong to a role that is not
// a superuser. Such a table must be unsupported, naming the key's index, the cast or the function,
// and the function must never run as the writer. Keys that reach no such cast stay supported.
//
// Each function only calls nextval on a witness sequence and writes one line to the server's log.
// The cases, PG-L4-08 to PG-L4-12, are listed in mysql/TESTCASES.md ("The third audit's leads").

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { APP_OWNER, APP_OWNER_PASSWORD } from './helpers/cluster.ts';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';
import { ranAs, tryUnseenUpdate } from './helpers/unseen-update.ts';

/** A function and the cast it backs, made by the role that owns the types. */
const cast = (name: string, from: string, to: string, value: string, context: string) => `
CREATE FUNCTION ts.${name}(x ${from}) RETURNS ${to} LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN
  RAISE LOG 'witness: ${name} ran as %', current_user;
  PERFORM pg_catalog.nextval('public.witness');
  RETURN ${value};
END $$;
CREATE CAST (${from} AS ${to}) WITH FUNCTION ts.${name}(${from}) AS ${context};`;

const SUPERUSER = `
CREATE ROLE type_owner NOSUPERUSER;
CREATE SEQUENCE public.witness;
GRANT USAGE, UPDATE ON SEQUENCE public.witness TO PUBLIC;
CREATE SCHEMA ts AUTHORIZATION type_owner;
GRANT USAGE ON SCHEMA ts TO PUBLIC;
SET ROLE type_owner;
CREATE TYPE ts.mood AS ENUM ('1', '2');
CREATE TYPE ts.listed AS ENUM ('1', '2');
CREATE TYPE ts.target AS ENUM ('1', '2');
CREATE TYPE ts.plain AS ENUM ('1', '2');
CREATE TYPE ts.assigned AS ENUM ('1', '2');
${cast('mood_text', 'ts.mood', 'text', "pg_catalog.format('%s', x)", 'IMPLICIT')}
${cast('list_text', 'ts.listed[]', 'text', "pg_catalog.format('%s', x)", 'IMPLICIT')}
${cast('int_target', 'int4', 'ts.target', "'1'", 'IMPLICIT')}
${cast('assigned_text', 'ts.assigned', 'text', "pg_catalog.format('%s', x)", 'ASSIGNMENT')}
RESET ROLE;
`;

const REFUSED = [
  { id: 'PG-L4-08', table: 'enum_key', type: 'ts.mood', key: '1', what: "an enum with a user's implicit cast to text", code: 'mood_text' },
  { id: 'PG-L4-09', table: 'domain_key', type: 'mood_domain', key: '1', what: 'a domain over that enum', code: 'mood_text' },
  { id: 'PG-L4-10', table: 'array_key', type: 'ts.listed[]', key: '{1}', what: "an array of an enum, which has a user's implicit cast to text", code: 'list_text' },
];
const SUPPORTED = [
  { id: 'PG-L4-11', table: 'integer_key', type: 'integer', what: "an integer, where a user's implicit cast from integer to an enum exists" },
  { id: 'PG-L4-12', table: 'plain_key', type: 'ts.plain', what: 'an enum with no cast' },
  { id: 'PG-L4-12', table: 'assigned_key', type: 'ts.assigned', what: 'an enum whose cast to text is for assignment only' },
];

const SCHEMA = `
CREATE DOMAIN mood_domain AS ts.mood;
${[...REFUSED, ...SUPPORTED.map((k) => ({ ...k, key: '1' }))]
  .map(({ table, type, key }) => `CREATE TABLE ${table} (id ${type} PRIMARY KEY, note text);\nINSERT INTO ${table} VALUES ('${key}', 'before');`)
  .join('\n')}
`;

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, superuserSchema: SUPERUSER, tables: [...REFUSED, ...SUPPORTED].map(({ table }) => `public.${table}`) });
});

after(async () => {
  await s?.stop();
});

for (const { id, table, key, what, code } of REFUSED) {
  test(`${id}: a table whose primary key is ${what} is unsupported, and the cast's function does not run as the writer`, async (t) => {
    // The table's owner looks a row up as Chopmark did, with a parameter of no type: the function runs.
    const logged = ranAs(s).length;
    const owner = await s.cluster.connect('app', APP_OWNER, APP_OWNER_PASSWORD);
    try {
      await owner.query(`SELECT note FROM ${table} WHERE id = $1`, [key]);
    } finally {
      await owner.end();
    }
    assert.ok(ranAs(s).slice(logged).includes(`${code} ran as ${APP_OWNER}`), `${code} is not reached by a lookup in ${table}, so this case would prove nothing`);
    await tryUnseenUpdate(t, s, { table, sequence: 'public.witness', names: new RegExp(`${table}_pkey|${code}|\\bcast\\b`), id: key });
  });
}

for (const { id, table, what } of SUPPORTED) {
  test(`${id}: a table whose primary key is ${what} stays supported, an update applies, and no cast's function runs`, async (t) => {
    const described = (await s.agent.call('describe', {})).tables.find((d: any) => d.table === `public.${table}`);
    assert.equal(described.supported, true, JSON.stringify(described.reasons));
    const logged = ranAs(s).length;
    const { change_id: change } = await s.agent.call('propose', { table: `public.${table}`, reason: 'Change the note.', operations: [{ key: { id: '1' }, set: { note: 'after' } }] });
    assert.equal((await s.browser.decide(change, 'approve', PASSPHRASE)).status, 303);
    const { status } = await s.agent.call('status', { change_id: change });
    const ran = ranAs(s).slice(logged);
    t.diagnostic(`supported ${described.supported}; ${status}; ran: ${ran.join(', ') || 'nothing'}`);
    assert.equal(status, 'applied');
    assert.deepEqual(ran, [], "a user's function ran");
    assert.deepEqual({ ...(await rowsAsText(s.db, table))[0] }, { id: '1', note: 'after' });
  });
}
