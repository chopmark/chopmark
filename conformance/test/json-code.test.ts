// Design sections 18 (finding 1) and 23.17 (T1), after the third audit: code that a CHECK reaches
// through a SQL/JSON expression. JSON_OBJECT and JSON_ARRAY look up a user's cast to json when they
// run (Postgres 16 and later); JSON_VALUE and JSON_QUERY make a value of the RETURNING type, so a
// user domain's CHECK runs (Postgres 17 and later). A table with such a CHECK must be unsupported,
// naming the constraint or the function, and the function must never run as the writer.
//
// The functions only call nextval on a witness sequence and write one line to the server's log.
// The cases, PG-L2-01 to PG-L2-05, are listed in mysql/TESTCASES.md ("The third audit's leads").

import { after, before, test } from 'node:test';
import { PG_MAJOR, skipBefore } from './helpers/cluster.ts';
import { startScenario, type Scenario } from './helpers/scenario.ts';
import { tryUnseenUpdate } from './helpers/unseen-update.ts';

const FORMS = [
  { id: 'PG-L2-01', table: 'built_object', since: 16, what: 'JSON_OBJECT over an enum with a cast to json', check: "JSON_OBJECT('a': m) IS NOT NULL", code: 'mood_json' },
  { id: 'PG-L2-02', table: 'built_array', since: 16, what: 'JSON_ARRAY over an enum with a cast to json', check: 'JSON_ARRAY(m) IS NOT NULL', code: 'mood_json' },
  { id: 'PG-L2-03', table: 'read_value', since: 17, what: 'JSON_VALUE returning a domain with a CHECK', check: "JSON_VALUE(j, '$.a' RETURNING checked_text ERROR ON EMPTY ERROR ON ERROR) IS NOT NULL", code: 'text_ok' },
  { id: 'PG-L2-04', table: 'read_query', since: 17, what: 'JSON_QUERY returning a domain with a CHECK', check: "JSON_QUERY(j, '$.a' RETURNING checked_text ERROR ON EMPTY ERROR ON ERROR) IS NOT NULL", code: 'text_ok' },
];
const CONTROL = { id: 'PG-L2-05', table: 'plain_call', since: 0, what: 'to_json over the same enum', check: 'to_json(m) IS NOT NULL', code: 'to_json' };
const PRESENT = [...FORMS, CONTROL].filter((form) => PG_MAJOR >= form.since);

const SCHEMA = `
CREATE SEQUENCE witness;
GRANT USAGE, UPDATE ON SEQUENCE witness TO PUBLIC;
CREATE TYPE mood AS ENUM ('a', 'b');
CREATE FUNCTION mood_json(m mood) RETURNS json LANGUAGE plpgsql AS $$ BEGIN
  RAISE LOG 'witness: mood_json ran as %', current_user;
  PERFORM pg_catalog.nextval('public.witness');
  RETURN '1'::pg_catalog.json;
END $$;
CREATE CAST (mood AS json) WITH FUNCTION mood_json(mood);
CREATE FUNCTION text_ok(v text) RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN
  RAISE LOG 'witness: text_ok ran as %', current_user;
  PERFORM pg_catalog.nextval('public.witness');
  RETURN true;
END $$;
CREATE DOMAIN checked_text AS text CONSTRAINT checked_text_ok CHECK (text_ok(VALUE));
${PRESENT.map(
  ({ table, check }) => `
CREATE TABLE ${table} (id integer PRIMARY KEY, m mood, j jsonb, note text, CONSTRAINT ${table}_rule CHECK (${check}));
INSERT INTO ${table} VALUES (1, 'a', '{"a": "x"}', 'before');`,
).join('')}
`;

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: PRESENT.map(({ table }) => `public.${table}`) });
});

after(async () => {
  await s?.stop();
});

for (const { id, table, since, what, check, code } of [...FORMS, CONTROL]) {
  test(`${id}${since === 0 ? ' (control)' : ''}: a table whose CHECK uses ${what} is unsupported, and the user's function does not run as the writer`, { skip: skipBefore(since, `${check.split('(')[0]} expression`) }, async (t) => {
    const stored = await s.db.query(
      `SELECT coalesce(string_agg(DISTINCT d.refclassid::regclass::text || ' ' || pg_describe_object(d.refclassid, d.refobjid, d.refobjsubid), '; '), 'none') AS deps
         FROM pg_constraint c JOIN pg_depend d ON d.classid = 'pg_constraint'::regclass AND d.objid = c.oid
        WHERE c.conname = $1`,
      [`${table}_rule`],
    );
    t.diagnostic(`the constraint's pg_depend rows: ${stored.rows[0].deps}`);
    await tryUnseenUpdate(t, s, { table, sequence: 'public.witness', names: new RegExp(`${table}_rule|${code}`) });
  });
}
