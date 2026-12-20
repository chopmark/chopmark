// Design section 19 (slice 7), the three decisions carried from slice 6:
//   - extension code: a function of an extension, written in C or internal and
//     owned by a superuser, is treated as built in, so a table with a pg_trgm
//     index is supported; init and describe list
//     the extensions whose code runs on the table; such a function changed after
//     the preview still makes the change stale. A function of an extension in any
//     other language (PL/pgSQL added with ALTER EXTENSION ... ADD) is not built in.
//   - range constructors: the functions Postgres makes with a user range type
//     are not user code; a user subtype_diff function still is.
//   - an unlogged chosen table is unsupported; since design section 21.1 nothing
//     allows it (the option that did is refused by name); a table made unlogged
//     after the preview makes the change stale.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { runCli } from './helpers/chopmark.ts';
import { skipBefore } from './helpers/cluster.ts';
import { PASSPHRASE, reportOf, rowsAsText, startScenario, type Scenario, unwrapped } from './helpers/scenario.ts';

// Multirange types came with Postgres 14: before 14 the table "multi" is not made, and its case is skipped.
const NO_MULTIRANGE = skipBefore(14, 'multirange types');
const MULTI = `
CREATE TABLE multi (id integer PRIMARY KEY, lo numeric, hi numeric, v text, CONSTRAINT multi_ok CHECK (NOT pg_catalog.isempty(numspan_multirange(numspan(lo, hi)))));
INSERT INTO multi VALUES (1, 1, 2, 'a');
`;

const SUPERUSER = `
CREATE EXTENSION pg_trgm;
CREATE FUNCTION public.ext_check(t text) RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN RETURN t IS NOT NULL; END $$;
ALTER EXTENSION pg_trgm ADD FUNCTION public.ext_check(text);
`;

const SCHEMA = `
CREATE TABLE docs (id integer PRIMARY KEY, v text);
CREATE INDEX docs_trgm ON docs USING gin (v public.gin_trgm_ops);
INSERT INTO docs VALUES (1, 'a');
CREATE TABLE docs_later (id integer PRIMARY KEY, v text);
CREATE INDEX docs_later_trgm ON docs_later USING gin (v public.gin_trgm_ops);
INSERT INTO docs_later VALUES (1, 'a');
CREATE TABLE ext_plpgsql (id integer PRIMARY KEY, v text, CONSTRAINT ext_plpgsql_check CHECK (public.ext_check(v)));
INSERT INTO ext_plpgsql VALUES (1, 'a');

CREATE TYPE numspan AS RANGE (subtype = numeric);
CREATE TABLE slots (id integer PRIMARY KEY, lo numeric, hi numeric, v text, EXCLUDE USING gist (numspan(lo, hi) WITH &&));
INSERT INTO slots VALUES (1, 1, 2, 'a');
CREATE TABLE spans (id integer PRIMARY KEY, lo numeric, hi numeric, v text, CONSTRAINT spans_ok CHECK (NOT pg_catalog.isempty(numspan(lo, hi, '[]'))));
INSERT INTO spans VALUES (1, 1, 2, 'a');
${NO_MULTIRANGE ? '' : MULTI}
CREATE FUNCTION num_diff(a numeric, b numeric) RETURNS float8 LANGUAGE sql IMMUTABLE STRICT AS 'SELECT (a - b)::float8';
CREATE TYPE diffspan AS RANGE (subtype = numeric, subtype_diff = num_diff);
CREATE TABLE dslots (id integer PRIMARY KEY, lo numeric, hi numeric, v text, EXCLUDE USING gist (diffspan(lo, hi) WITH &&));
INSERT INTO dslots VALUES (1, 1, 2, 'a');

CREATE UNLOGGED TABLE scratch (id integer PRIMARY KEY, v text);
INSERT INTO scratch VALUES (1, 'a');
CREATE UNLOGGED TABLE scratch_ok (id integer PRIMARY KEY, v text);
INSERT INTO scratch_ok VALUES (1, 'a');
CREATE TABLE later_unlogged (id integer PRIMARY KEY, v text);
INSERT INTO later_unlogged VALUES (1, 'a');
`;

const TABLES = ['docs', 'docs_later', 'ext_plpgsql', 'slots', 'spans', ...(NO_MULTIRANGE ? [] : ['multi']), 'dslots', 'scratch', 'scratch_ok', 'later_unlogged'].map((t) => `public.${t}`);

let s: Scenario;
let described: any;

before(async () => {
  s = await startScenario({ superuserSchema: SUPERUSER, schema: SCHEMA, tables: TABLES });
  described = await s.agent.call('describe', {});
});

after(async () => {
  await s?.stop();
});

function describedTable(name: string): any {
  return described.tables.find((t: { table: string }) => t.table === name);
}

function initSection(name: string): { status: string; text: string } {
  return reportOf(s.initOutput, name);
}

function propose(table: string): Promise<{ isError: boolean; text: string }> {
  return s.agent.raw('propose', { table, reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'b' } }] });
}

/** Proposes, approves, and expects it applied. */
async function expectApplied(table: string): Promise<any> {
  const result = await propose(table);
  assert.ok(!result.isError, `${table} was refused: ${result.text}`);
  const proposal = JSON.parse(result.text);
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(status.status, 'applied', status.status_reason);
  assert.equal((await rowsAsText(s.db, table.slice('public.'.length)))[0]!.v, 'b');
  return proposal;
}

async function expectRefused(table: string, said: RegExp): Promise<void> {
  const result = await propose(table);
  assert.ok(result.isError, `${table} was proposed: ${result.text.slice(0, 300)}`);
  assert.match(result.text, new RegExp(`Table ${table.replace('.', '\\.')} is not supported`));
  assert.match(result.text, said);
  const t = describedTable(table);
  assert.equal(t.supported, false);
  assert.ok(t.reasons.some((r: string) => said.test(r)), JSON.stringify(t.reasons));
  assert.doesNotMatch(initSection(table).status, /update/, 'init does not list update among what the agent can propose');
  assert.match(initSection(table).text, said);
}

test('extension code: a table with a pg_trgm index is supported; init and describe list pg_trgm for it', async () => {
  const t = describedTable('public.docs');
  assert.equal(t.supported, true, JSON.stringify(t.reasons));
  assert.deepEqual(t.extensions, ['pg_trgm (index docs_trgm)']);
  assert.deepEqual(initSection('public.docs'), { status: 'update, insert, delete', text: 'Extensions whose code runs when a row is updated: pg_trgm (index docs_trgm)' });
  await expectApplied('public.docs');
});

test('extension code: a PL/pgSQL function added to an extension, called by a CHECK constraint, still makes the table unsupported', async () => {
  await expectRefused('public.ext_plpgsql', /check constraint ext_plpgsql_check runs public\.ext_check\(text\), which is not built into Postgres/);
});

test('extension code: a function of the extension changed after the preview makes the change stale', async () => {
  const result = await propose('public.docs_later');
  assert.ok(!result.isError, result.text);
  const proposal = JSON.parse(result.text);
  await s.db.query('ALTER FUNCTION public.gin_extract_value_trgm(text, internal) SET search_path = public');
  try {
    assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  } finally {
    await s.db.query('ALTER FUNCTION public.gin_extract_value_trgm(text, internal) RESET search_path');
  }
  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(status.status, 'stale', status.status_reason);
  assert.match(status.status_reason, /the function public\.gin_extract_value_trgm\(text, internal\) of the extension pg_trgm that index docs_later_trgm runs was changed since the review/);
  assert.equal((await rowsAsText(s.db, 'docs_later'))[0]!.v, 'a');
});

for (const [table, what, skip] of [
  ['public.slots', 'an exclusion constraint on the constructor of a user range type', false],
  ['public.spans', 'a CHECK constraint that calls the constructor of a user range type', false],
  ['public.multi', 'a CHECK constraint that calls the constructors of a user range type and its multirange type', NO_MULTIRANGE],
] as const) {
  test(`range constructors: a table with ${what} is supported`, { skip }, async () => {
    const t = describedTable(table);
    assert.equal(t.supported, true, JSON.stringify(t.reasons));
    assert.deepEqual(initSection(table), { status: 'update, insert, delete', text: '' });
    await expectApplied(table);
  });
}

test('range constructors: a user subtype_diff function of the range type still counts', async () => {
  await expectRefused('public.dslots', /runs public\.num_diff\(numeric, numeric\), which is not built into Postgres/);
});

const UNLOGGED = /it is unlogged: Postgres empties an unlogged table after a crash, so a change Chopmark reported applied can vanish; changing an unlogged table is not supported in this release/;

test('unlogged: a chosen unlogged table is unsupported, with the reason, at describe, init and propose; init prints no option that allows it', async () => {
  await expectRefused('public.scratch', UNLOGGED);
  await expectRefused('public.scratch_ok', UNLOGGED);
  assert.doesNotMatch(s.initOutput, /--accept-unseen-effects|To allow changes anyway/);
});

test('unlogged: the option that allowed an unlogged table is refused by name, before init connects; nothing is changed', async () => {
  const result = await runCli(['init', '--dir', `${s.projectDir}/other`, '--role-prefix', 'refused', '--tables', 'public.scratch_ok', '--accept-unseen-effects', 'public.scratch_ok', '--apply'], {
    cwd: s.projectDir,
    env: { CHOPMARK_DATABASE_URL: s.appUrl, CHOPMARK_PASSPHRASE: PASSPHRASE },
  });
  assert.equal(result.code, 2, result.stdout + result.stderr);
  assert.match(unwrapped(result.stderr), /^chopmark: The option --accept-unseen-effects was removed: changing a table where code Chopmark cannot show runs on update is not supported in this release\. Run "[^"]+ help" for usage\.\n$/);
  assert.equal(result.stdout, '');
});

test('unlogged: a table made unlogged after the preview makes the change stale; nothing is written', async () => {
  const result = await propose('public.later_unlogged');
  assert.ok(!result.isError, result.text);
  const proposal = JSON.parse(result.text);
  await s.db.query('ALTER TABLE later_unlogged SET UNLOGGED');
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(status.status, 'stale', status.status_reason);
  assert.match(status.status_reason, /the table was made unlogged/);
  assert.equal((await rowsAsText(s.db, 'later_unlogged'))[0]!.v, 'a');
});
