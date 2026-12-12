// Design section 22.11: after the cold review.
//   - The search for code follows the fields of every row type, a table's too: a
//     cast to a table's row type runs record input, and so the checks of a domain
//     among its columns. It also follows a range type's subtype operator class,
//     whose comparison function runs when a range is made.
//   - Foreign keys are told apart by their oid, not their name: two keys with the
//     same name, from a chosen and an unchosen table, both count.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startScenario, type Scenario } from './helpers/scenario.ts';

const SUPERUSER = `
CREATE FUNCTION public.my_cmp(a integer, b integer) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT CASE WHEN a < b THEN -1 WHEN a > b THEN 1 ELSE 0 END';
CREATE OPERATOR CLASS public.my_int_ops FOR TYPE integer USING btree AS
  OPERATOR 1 <, OPERATOR 2 <=, OPERATOR 3 =, OPERATOR 4 >=, OPERATOR 5 >, FUNCTION 1 public.my_cmp(integer, integer);
`;

const SCHEMA = `
CREATE FUNCTION pos(i integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT i > 0';
CREATE DOMAIN d AS integer CONSTRAINT d_check CHECK (public.pos(VALUE));
CREATE TABLE carrier (x public.d);
CREATE TABLE target (id integer PRIMARY KEY, payload text, v text,
  CONSTRAINT target_check CHECK ((payload::public.carrier) IS NOT NULL));
INSERT INTO target VALUES (1, '(1)', 'a');

CREATE TYPE myrange AS RANGE (subtype = integer, subtype_opclass = public.my_int_ops);
CREATE TABLE spans (id integer PRIMARY KEY, lo integer, hi integer, v text,
  CONSTRAINT spans_check CHECK (NOT pg_catalog.isempty(public.myrange(lo, hi))));
INSERT INTO spans VALUES (1, 1, 2, 'a');

CREATE TABLE hub (id integer PRIMARY KEY, code text UNIQUE, v text);
INSERT INTO hub VALUES (1, 'k', 'a');
CREATE TABLE spoke_seen (id integer PRIMARY KEY, code text CONSTRAINT same_name REFERENCES hub (code));
CREATE TABLE spoke_hidden (id integer PRIMARY KEY, code text CONSTRAINT same_name REFERENCES hub (code));
INSERT INTO spoke_hidden VALUES (1, 'k');
`;

let s: Scenario;
let described: any;

before(async () => {
  s = await startScenario({ superuserSchema: SUPERUSER, schema: SCHEMA, tables: ['public.target', 'public.spans', 'public.hub', 'public.spoke_seen'] });
  described = await s.agent.call('describe', {});
});

after(async () => {
  await s?.stop();
});

const table = (name: string) => described.tables.find((t: { table: string }) => t.table === name);

test('cold review: a cast to a table\'s row type is followed to the checks of a domain among its columns', async () => {
  const t = table('public.target');
  assert.equal(t.supported, false, 'the table was supported although a domain check calls a user function');
  assert.ok(t.reasons.some((r: string) => /check constraint target_check \(.*domain public\.d, check constraint d_check\) runs public\.pos\(integer\), which is not built into Postgres/.test(r)), JSON.stringify(t.reasons));
  const said = await s.agent.refusal('propose', { table: 'public.target', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'b' } }] });
  assert.match(said, /runs public\.pos\(integer\)/);
});

test('cold review: a range type\'s subtype operator class is followed to its comparison function', async () => {
  const t = table('public.spans');
  assert.equal(t.supported, false, 'the table was supported although making a range runs a user comparison function');
  assert.ok(t.reasons.some((r: string) => /runs public\.my_cmp\(integer, integer\), which is not built into Postgres/.test(r)), JSON.stringify(t.reasons));
});

test('cold review: two foreign keys with the same name, from a chosen and an unchosen table, both lock the column', async () => {
  const code = table('public.hub').columns.find((c: { name: string }) => c.name === 'code');
  assert.equal(code.changeable, false, JSON.stringify(code));
  assert.match(code.note, /which points at it from public\.spoke_hidden, a table the agent was not given/);
  const said = await s.agent.refusal('propose', { table: 'public.hub', reason: 'Probe.', operations: [{ key: { id: '1' }, set: { code: 'q' } }] });
  assert.match(said, /column "code" cannot be changed/);
});
