// Design sections 18 (finding 1) and 23.17 (T1), after the third audit: code that a CHECK reaches
// through a SQL/JSON expression. JSON_OBJECT and JSON_ARRAY look up a user's cast to json when they
// run (Postgres 16 and later); JSON_VALUE and JSON_QUERY make a value of the RETURNING type, so a
// user domain's CHECK runs (Postgres 17 and later). A table with such a CHECK must be unsupported,
// naming the constraint or the function, and the function must never run as the writer.
//
// The predicate IS JSON runs no user code, so a CHECK that uses it over plain columns is supported
// (the owner's decision after the audit). Its argument is judged as any other expression.
//
// The functions only call nextval on a witness sequence and write one line to the server's log.
// The cases, PG-L2-01 to PG-L2-05, PG-L2-08 to PG-L2-14, PG-L2-16 and PG-L2-17, are listed in mysql/TESTCASES.md ("The third audit's leads").

import assert from 'node:assert/strict';
import { after, before, test, type TestContext } from 'node:test';
import { APP_OWNER, APP_OWNER_PASSWORD, PG_MAJOR, skipBefore } from './helpers/cluster.ts';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';
import { ranAs, tryUnseenUpdate } from './helpers/unseen-update.ts';

const FORMS = [
  { id: 'PG-L2-01', table: 'built_object', since: 16, what: 'JSON_OBJECT over an enum with a cast to json', check: "JSON_OBJECT('a': m) IS NOT NULL", code: 'mood_json' },
  { id: 'PG-L2-02', table: 'built_array', since: 16, what: 'JSON_ARRAY over an enum with a cast to json', check: 'JSON_ARRAY(m) IS NOT NULL', code: 'mood_json' },
  { id: 'PG-L2-03', table: 'read_value', since: 17, what: 'JSON_VALUE returning a domain with a CHECK', check: "JSON_VALUE(j, '$.a' RETURNING checked_text ERROR ON EMPTY ERROR ON ERROR) IS NOT NULL", code: 'text_ok' },
  { id: 'PG-L2-04', table: 'read_query', since: 17, what: 'JSON_QUERY returning a domain with a CHECK', check: "JSON_QUERY(j, '$.a' RETURNING checked_text ERROR ON EMPTY ERROR ON ERROR) IS NOT NULL", code: 'text_ok' },
];
const CONTROL = { id: 'PG-L2-05', table: 'plain_call', since: 0, what: 'to_json over the same enum', check: 'to_json(m) IS NOT NULL', code: 'to_json' };
const PRESENT = [...FORMS, CONTROL].filter((form) => PG_MAJOR >= form.since);

const NO_IS_JSON = skipBefore(16, 'IS JSON predicate');

/** CHECKs that use only the predicate IS JSON, over a column doc of the type given. */
const PREDICATES = [
  { id: 'PG-L2-08', table: 'doc_json', type: 'text', check: 'doc IS JSON', doc: '{"a": 1}' },
  { id: 'PG-L2-09', table: 'doc_object', type: 'text', check: 'doc IS JSON OBJECT', doc: '{"a": 1}' },
  { id: 'PG-L2-09', table: 'doc_array', type: 'text', check: 'doc IS JSON ARRAY', doc: '[1, 2]' },
  { id: 'PG-L2-09', table: 'doc_scalar', type: 'text', check: 'doc IS JSON SCALAR', doc: '7' },
  { id: 'PG-L2-09', table: 'doc_not', type: 'text', check: 'doc IS NOT JSON', doc: 'plain words' },
  { id: 'PG-L2-09', table: 'doc_unique', type: 'text', check: 'doc IS JSON WITH UNIQUE KEYS', doc: '{"a": 1, "b": 2}' },
  { id: 'PG-L2-10', table: 'doc_in_json', type: 'json', check: 'doc IS JSON OBJECT', doc: '{"a": 1}' },
  { id: 'PG-L2-10', table: 'doc_in_jsonb', type: 'jsonb', check: 'doc IS JSON OBJECT', doc: '{"a": 1}' },
];

/** CHECKs with the predicate that also reach a user's function; `names` is what the refusal must name. */
const REACHING = [
  { id: 'PG-L2-11', table: 'over_call', what: "IS JSON over a call of another role's function", rules: ['made_text(doc) IS JSON'], code: 'made_text', names: /over_call_rule1|made_text/ },
  { id: 'PG-L2-12', table: 'over_domain', what: 'IS JSON over a cast to a domain with a CHECK', rules: ['(doc::checked_text) IS JSON'], code: 'text_ok', names: /over_domain_rule1|text_ok/ },
  { id: 'PG-L2-13', table: 'over_object', what: 'IS JSON over JSON_OBJECT of an enum with a cast to json', rules: ["JSON_OBJECT('a': m) IS JSON"], code: 'mood_json', names: /over_object_rule1|mood_json/ },
  { id: 'PG-L2-14', table: 'two_rules', what: 'IS JSON in one constraint and JSON_OBJECT of that enum in a second', rules: ['doc IS JSON', "JSON_OBJECT('a': m) IS NOT NULL"], code: 'mood_json', names: /two_rules_rule2|mood_json/ },
];

const SUPERUSER = `
CREATE ROLE fn_owner;
CREATE FUNCTION public.made_text(v text) RETURNS text LANGUAGE plpgsql AS $$ BEGIN
  RAISE LOG 'witness: made_text ran as %', current_user;
  PERFORM pg_catalog.nextval('public.witness');
  RETURN v;
END $$;
ALTER FUNCTION public.made_text(text) OWNER TO fn_owner;
`;

const PREDICATE_TABLES = NO_IS_JSON
  ? ''
  : [
      ...PREDICATES.map(
        ({ table, type, check, doc }) => `
CREATE TABLE ${table} (id integer PRIMARY KEY, doc ${type}, note text, CONSTRAINT ${table}_rule CHECK (${check}));
INSERT INTO ${table} VALUES (1, '${doc}', 'before');`,
      ),
      ...REACHING.map(
        ({ table, rules }) => `
CREATE TABLE ${table} (id integer PRIMARY KEY, m mood, doc text, note text, ${rules.map((rule, i) => `CONSTRAINT ${table}_rule${i + 1} CHECK (${rule})`).join(', ')});
INSERT INTO ${table} VALUES (1, 'a', '{"a": 1}', 'before');`,
      ),
      `
CREATE TABLE doc_bytes (id integer PRIMARY KEY, doc bytea, note text, CONSTRAINT doc_bytes_rule CHECK (doc IS JSON));
INSERT INTO doc_bytes VALUES (1, '{"a": 1}', 'before');
CREATE TABLE doc_default (id integer PRIMARY KEY, note text, fits boolean DEFAULT ('{"a": 1}' IS JSON));`,
    ].join('');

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
${PREDICATE_TABLES}
`;

let s: Scenario;

before(async () => {
  s = await startScenario({
    schema: SCHEMA,
    superuserSchema: SUPERUSER,
    tables: [...PRESENT, ...(NO_IS_JSON ? [] : [...PREDICATES, ...REACHING, { table: 'doc_bytes' }, { table: 'doc_default' }])].map(({ table }) => `public.${table}`),
  });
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

/** The table is supported with no reason, and an update of its note is applied as reviewed. */
async function changesAsReviewed(t: TestContext, { table, check, doc }: (typeof PREDICATES)[number]): Promise<void> {
  const name = `public.${table}`;
  const described = (await s.agent.call('describe', {})).tables.find((d: any) => d.table === name);
  t.diagnostic(`${check}: supported ${described?.supported}; reasons ${JSON.stringify(described?.reasons ?? [])}`);
  assert.equal(described?.supported, true, `${check}: describe reports ${name} as not supported: ${JSON.stringify(described?.reasons)}`);
  assert.deepEqual(described.reasons ?? [], []);
  const proposal = await s.agent.call('propose', { table: name, reason: 'Change the note.', operations: [{ key: { id: '1' }, set: { note: 'after' } }] });
  const cell = proposal.rows[0].cells.find((c: any) => c.column === 'note');
  assert.deepEqual([cell.before, cell.after], ['before', 'after']);
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: proposal.change_id })).status, 'applied');
  assert.deepEqual({ ...(await rowsAsText(s.db, table))[0] }, { id: '1', doc, note: 'after' }, 'the reviewed change is what is stored');
}

for (const { id, what } of [
  { id: 'PG-L2-08', what: 'IS JSON on a text column' },
  { id: 'PG-L2-09', what: 'IS JSON OBJECT, ARRAY, SCALAR, WITH UNIQUE KEYS or IS NOT JSON on a text column' },
  { id: 'PG-L2-10', what: 'IS JSON OBJECT on a json or a jsonb column' },
]) {
  test(`${id}: a table whose CHECK is ${what} is supported, and an update is applied as reviewed`, { skip: NO_IS_JSON }, async (t) => {
    for (const form of PREDICATES.filter((p) => p.id === id)) await t.test(form.check + ` (${form.type})`, (u) => changesAsReviewed(u as TestContext, form));
  });
}

for (const { id, table, what, code, names } of REACHING) {
  test(`${id}: a table whose CHECK uses ${what} is unsupported, and the user's function does not run as the writer`, { skip: NO_IS_JSON }, async (t) => {
    // The CHECK reaches the function: it runs when the table's owner writes the row.
    const logged = ranAs(s).length;
    const owner = await s.cluster.connect('app', APP_OWNER, APP_OWNER_PASSWORD);
    try {
      await owner.query(`UPDATE ${table} SET note = note`);
    } finally {
      await owner.end();
    }
    const ran = ranAs(s).slice(logged);
    t.diagnostic(`the owner's own update: ${ran.join(', ') || 'ran nothing'}`);
    assert.ok(ran.includes(`${code} ran as ${APP_OWNER}`), `${code} is not reached by this CHECK, so this case would prove nothing`);
    await tryUnseenUpdate(t, s, { table, sequence: 'public.witness', names });
  });
}

test('PG-L2-16: a table whose CHECK is IS JSON on a bytea column stays unsupported', { skip: NO_IS_JSON }, async (t) => {
  await tryUnseenUpdate(t, s, { table: 'doc_bytes', sequence: 'public.witness', names: /doc_bytes_rule/ });
});

test('PG-L2-17: an insert that leaves out a column whose default is IS JSON over a constant is previewed and applied', { skip: NO_IS_JSON }, async (t) => {
  const { isError, text } = await s.agent.raw('propose', { table: 'public.doc_default', reason: 'Add.', operations: [{ insert: { id: '1', note: 'n' } }] });
  t.diagnostic(`propose ${isError ? 'refused' : 'accepted'}: ${text.slice(0, 500)}`);
  assert.ok(!isError, `the insert was refused: ${text}`);
  const { change_id: id } = JSON.parse(text);
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: id })).status, 'applied');
  assert.deepEqual({ ...(await rowsAsText(s.db, 'doc_default'))[0] }, { id: '1', note: 'n', fits: 't' });
});
