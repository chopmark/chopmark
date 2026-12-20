// Design section 22.11: after the cold review.
//   - The search for code follows the fields of every row type, a table's too: a
//     cast to a table's row type runs record input, and so the checks of a domain
//     among its columns. It also follows a range type's subtype operator class,
//     whose comparison function runs when a range is made.
//   - Foreign keys are told apart by their oid, not their name: two keys with the
//     same name, from a chosen and an unchosen table, both count.
//   - Ruling A2 (P3-rulings-postgres-13-15.md, Addendum 1): a column read by a
//     locked generated column is refused the same way whatever the value guessed,
//     one that is in the table the agent was not given or one that is not, before
//     anything runs on the table, and nothing is written. On Postgres 14 the
//     columns a generated column reads were not found, so the refusal came from
//     the preview, in words that told the two guesses apart.

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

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

CREATE TABLE outer_codes (code text PRIMARY KEY);
INSERT INTO outer_codes VALUES ('a'), ('b');
CREATE TABLE gen_out (id integer PRIMARY KEY, x text, g text GENERATED ALWAYS AS (x) STORED CONSTRAINT gen_out_g_fkey REFERENCES outer_codes (code));
INSERT INTO gen_out (id, x) VALUES (1, 'a');
CREATE TABLE gen_in (id integer PRIMARY KEY, x text, g text GENERATED ALWAYS AS (x) STORED UNIQUE);
INSERT INTO gen_in (id, x) VALUES (1, 'a');
CREATE TABLE gen_in_child (id integer PRIMARY KEY, g_ref text CONSTRAINT gen_in_child_g_ref_fkey REFERENCES gen_in (g) ON UPDATE CASCADE);
INSERT INTO gen_in_child VALUES (1, 'a');
CREATE TABLE gen_free (id integer PRIMARY KEY, x text, g text GENERATED ALWAYS AS (pg_catalog.upper(x)) STORED);
INSERT INTO gen_free (id, x) VALUES (1, 'a');
`;

let s: Scenario;
let described: any;

before(async () => {
  s = await startScenario({
    superuserSchema: SUPERUSER,
    schema: SCHEMA,
    tables: ['public.target', 'public.spans', 'public.hub', 'public.spoke_seen', 'public.gen_out', 'public.gen_in', 'public.gen_in_child', 'public.gen_free'],
    // Every statement is logged, so a case can show that nothing ran on a table (ruling A2).
    logStatements: true,
  });
  described = await s.agent.call('describe', {});
});

after(async () => {
  await s?.stop();
});

const table = (name: string) => described.tables.find((t: { table: string }) => t.table === name);

/**
 * The statements logged since `mark` that read or write rows of one of `tables`. A catalog read
 * names a table only as a parameter, and the lock propose takes on the table before its checks
 * (LOCK TABLE) reads and writes no row, so neither counts.
 */
function statementsOn(mark: number, tables: string[]): string[] {
  const names = tables.join('|');
  const on = new RegExp(`\\b(?:UPDATE|INTO|FROM|JOIN)\\s+(?:ONLY\\s+)?(?:"?public"?\\s*\\.\\s*)?"?(?:${names})"?(?![\\w"])`, 'i');
  const text = readFileSync(s.cluster.logFile).subarray(mark).toString('utf8');
  // One entry per logged message: a statement over several lines is one entry.
  const entries = text.split(/\n(?=\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)/);
  return entries.filter((e) => /LOG: {2}(?:statement|execute [^:]*):/.test(e) && on.test(e)).map((e) => e.replace(/\s+/g, ' ').slice(0, 200));
}

/** How many change files Chopmark keeps: a refusal adds none. */
const changeCount = () => (existsSync(join(s.dataDir, 'changes')) ? readdirSync(join(s.dataDir, 'changes')).length : 0);

/** A refusal with the guessed value, where it is quoted, put as <value>: what two guesses are compared by. */
const withoutValue = (said: string, guess: string) => said.replaceAll(`"${guess}"`, '"<value>"').replaceAll(`'${guess}'`, "'<value>'");

/**
 * Ruling A2: each guess, set on `column` of `table`, is refused with the same sentence; the refusal
 * matches `locked` (the support check's, made before the preview); no statement reads or writes
 * `touched` meanwhile; and no row of `touched` and no change file is written.
 */
async function sameRefusalBeforeAnythingRuns(table: string, column: string, guesses: string[], locked: RegExp, touched: string[]): Promise<void> {
  const rowsBefore = await Promise.all(touched.map((t) => rowsAsText(s.db, t, '1')));
  const changesBefore = changeCount();
  const mark = statSync(s.cluster.logFile).size;
  const refusals: string[] = [];
  for (const guess of guesses) {
    const said = await s.agent.refusal('propose', { table, reason: 'Probe through the generated column.', operations: [{ key: { id: '1' }, set: { [column]: guess } }] });
    assert.match(said, locked, `the guess ${JSON.stringify(guess)}`);
    refusals.push(withoutValue(said, guess));
  }
  for (const said of refusals.slice(1)) assert.equal(said, refusals[0], `two guesses got different refusals (${guesses.map((g) => JSON.stringify(g)).join(' and ')})`);
  assert.deepEqual(statementsOn(mark, touched), [], 'a statement ran on the table before the refusal');
  assert.deepEqual(await Promise.all(touched.map((t) => rowsAsText(s.db, t, '1'))), rowsBefore, 'a row was written');
  assert.equal(changeCount(), changesBefore, 'a change was kept');
}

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

test('cold review: a column read by a generated column in a key to a table not given is locked too, before anything runs', async () => {
  // 'b' is in public.outer_codes, the table the agent was not given; 'zzz' is not (ruling A2).
  assert.deepEqual((await rowsAsText(s.db, 'outer_codes', 'code')).map((r) => r.code), ['a', 'b']);
  await sameRefusalBeforeAnythingRuns(
    'public.gen_out',
    'x',
    ['b', 'zzz'],
    /Operation 1: column "x" cannot be changed: it is read by the generated column "g", which is part of the foreign key "gen_out_g_fkey", which points to public\.outer_codes, a table the agent was not given/,
    ['gen_out', 'outer_codes'],
  );
  assert.equal(table('public.gen_out').columns.find((c: { name: string }) => c.name === 'x').changeable, false);
});

test('cold review: a column read by a generated column that another table references with ON UPDATE CASCADE is locked too', async () => {
  // Two guesses, neither in public.gen_in_child (ruling A2): refused alike, and the cascade never runs.
  assert.deepEqual((await rowsAsText(s.db, 'gen_in_child')).map((r) => r.g_ref), ['a']);
  await sameRefusalBeforeAnythingRuns(
    'public.gen_in',
    'x',
    ['b', 'zzz'],
    /Operation 1: column "x" cannot be changed: it is read by the generated column "g", which is referenced by public\.gen_in_child \(constraint "gen_in_child_g_ref_fkey"\) with ON UPDATE CASCADE/,
    ['gen_in', 'gen_in_child'],
  );
  assert.equal((await rowsAsText(s.db, 'gen_in_child'))[0]!.g_ref, 'a');
  assert.equal(table('public.gen_in').columns.find((c: { name: string }) => c.name === 'x').changeable, false);
});

test('cold review: a generated column that is not locked leaves the columns it reads changeable', async () => {
  assert.equal(table('public.gen_free').columns.find((c: { name: string }) => c.name === 'x').changeable, true);
  const proposal = await s.agent.call('propose', { table: 'public.gen_free', reason: 'Change x.', operations: [{ key: { id: '1' }, set: { x: 'b' } }] });
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: proposal.change_id })).status, 'applied');
  assert.equal((await rowsAsText(s.db, 'gen_free'))[0]!.g, 'B');
});
